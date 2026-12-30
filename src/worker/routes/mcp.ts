/**
 * POST /api/mcp — the owner's own Claude, as a custom connector (SPEC §6 "The
 * Claude connector"): a stateless MCP server over streamable HTTP, answering
 * plain JSON. It reads the deck and the Inbox, and creates or completes
 * positions and techniques. Nothing here deletes.
 *
 * Its key is the MCP_KEY secret, sent as a bearer: neither the password nor a
 * session. Unset, the route does not exist (404); removing or replacing the
 * secret cuts Claude off.
 *
 * Every write goes through `applyMutations` under the sync lease, like a
 * device's push, so the devices pull it on their next sync. It claims no base
 * version, so the row it replaces is always archived in `revisions` first.
 */
import { Hono } from 'hono';
import { z } from 'zod';
import { nameKey, resolveLeadsTo } from '../../shared/dedup';
import { deriveContentId } from '../../shared/ids';
import type { ConceptRow, InboxItemRow, PositionRow, TechniqueRow } from '../../shared/types';
import { formatCaptureIndex, NOTES_CONVENTIONS } from '../ai/prompts';
import { constantTimeEqual, parseBearer, sha256Hex } from '../auth';
import {
  acquireSyncLease,
  applyMutations,
  readChangeSeq,
  releaseSyncLease,
  SyncLeaseLostError,
} from '../db';

const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const;
const NOTES_MAX = 50_000;
const READ_MAX = 20;
const INBOX_MAX = 50;

const INSTRUCTIONS = `MatMind is the user's own Brazilian Jiu-Jitsu study app: a map of
positions (stations) and the techniques that start from them (lines), each a card.

Turning training notes into cards:
1. Call get_deck first. Reuse the positions and techniques it lists: one card per move
   per position. Before creating one, look for the same move under a synonym or an
   abbreviation (knee cut = knee slice = knee slide; SLX = Single Leg X).
2. To add to an existing card, call read_cards, then update_technique with appendNotes.
   Use notesMd only to correct or reformat a card: it replaces the whole text, so send
   all of it back.
3. Show the user what you will write and wait for their yes before any create or update.
4. After filing a note that came from list_inbox, call finish_inbox_note.
Never invent a step, a trigger or a detail the user did not give; ask instead.
Keep the user's own words and their language.

To quiz the user, describe the situation (the trigger), wait for their answer, then compare
it with read_cards. Their grade is entered in MatMind's Review, not here.

${NOTES_CONVENTIONS}
A card's notes never include the "## Technique name" heading itself.`;

/** A problem Claude can act on: it reads the message and tries again or asks. */
class ToolError extends Error {}

const id = z.string().trim().min(1).max(300);
const name = z.string().trim().min(1).max(200);
const line = z.string().trim().max(500);
const notes = z.string().max(NOTES_MAX);
/** The categories a technique is drawn in (the rest are position kinds). */
const type = z.enum(['sweep', 'pass', 'submission', 'transition', 'escape', 'takedown', 'other']);

const techniqueFields = {
  type: type.optional(),
  leadsTo: line.optional().describe('Position id it ends in. Empty string clears it.'),
  trigger: line
    .optional()
    .describe('The situation that calls for it, as the review card asks it. Empty clears it.'),
  priority: z.number().int().min(1).max(2).optional().describe('1 = A-game, 2 = the rest'),
  cue: line.optional().describe('One short reminder. Empty clears it.'),
  giOnly: z.boolean().optional(),
  conceptIds: z
    .array(id)
    .max(6)
    .optional()
    .describe('Concept ids from get_deck to tag it with, added to those it has'),
};

interface Tool {
  title: string;
  description: string;
  readOnly: boolean;
  input: z.ZodObject;
  run: (db: D1Database, args: unknown) => Promise<string>;
}

function tool<S extends z.ZodObject>(def: {
  title: string;
  description: string;
  readOnly: boolean;
  input: S;
  run: (db: D1Database, args: z.infer<S>) => Promise<string>;
}): Tool {
  return { ...def, run: (db, args) => def.run(db, args as z.infer<S>) };
}

// ─── Reads and the one writer ────────────────────────────────────────────────

/** Tombstones included: they still own their ids. */
async function allRows<T>(db: D1Database, table: 'positions' | 'techniques'): Promise<T[]> {
  const { results } = await db
    .prepare(`SELECT * FROM ${table} ORDER BY sort_order, name`)
    .all<T & Record<string, unknown>>();
  return results;
}

async function liveConcepts(db: D1Database): Promise<ConceptRow[]> {
  const { results } = await db
    .prepare('SELECT * FROM concepts WHERE deleted_at IS NULL ORDER BY layer, name')
    .all<ConceptRow & Record<string, unknown>>();
  return results;
}

const live = <T extends { deleted_at: string | null }>(rows: readonly T[]): T[] =>
  rows.filter((row) => row.deleted_at === null);

interface Write {
  table: 'positions' | 'techniques' | 'technique_concepts' | 'inbox_items';
  pk: string | [string, string];
  row: object;
}

/** The instant of a write over `row`: now, and always after what is stored. */
function stampAfter(row?: { updated_at: string }): string {
  const now = Date.now();
  const stored = row === undefined ? Number.NaN : Date.parse(row.updated_at);
  return new Date(Number.isFinite(stored) ? Math.max(now, stored + 1) : now).toISOString();
}

/** Reads and writes under ONE sync lease, so nothing changes between them. */
async function withLease<T>(
  db: D1Database,
  work: (write: (writes: Write[]) => Promise<void>) => Promise<T>,
): Promise<T> {
  const busy = 'MatMind is syncing with a device. Nothing more was written; try again.';
  const lease = await acquireSyncLease(db);
  if (lease === null) throw new ToolError(busy);
  try {
    return await work(async (writes) => {
      const mutations = writes.map((write) => ({
        ...write,
        opId: `mcp-${crypto.randomUUID()}`,
        baseUpdatedAt: null,
      }));
      const cursor = await readChangeSeq(db);
      const { results } = await applyMutations(db, cursor, mutations, undefined, lease);
      const refused = results.find((result) => result.status !== 'applied');
      if (refused !== undefined) throw new ToolError(`Not saved: ${refused.reason ?? 'refused'}`);
      if (results.length < mutations.length) {
        throw new ToolError('Only part of it was saved. Read the card, then send the rest.');
      }
    });
  } catch (error) {
    if (error instanceof SyncLeaseLostError) throw new ToolError(busy);
    throw error;
  } finally {
    await releaseSyncLease(db, lease);
  }
}

function findLive<T extends { id: string; deleted_at: string | null }>(
  rows: readonly T[],
  wanted: string,
  what: string,
): T {
  const row = rows.find((candidate) => candidate.id === wanted && candidate.deleted_at === null);
  if (row === undefined) throw new ToolError(`No ${what} has the id "${wanted}". See get_deck.`);
  return row;
}

/** '' clears; undefined keeps `before`; anything else must name a position. */
function leadsToId(
  value: string | undefined,
  before: string | null,
  positions: readonly PositionRow[],
): string | null {
  if (value === undefined) return before;
  if (value === '') return null;
  const found = resolveLeadsTo(value, positions);
  if (found === null) {
    throw new ToolError(`leadsTo "${value}" is no position of the deck. Create it first.`);
  }
  return found;
}

const textOr = (value: string | undefined, before: string | null): string | null =>
  value === undefined ? before : value === '' ? null : value;

function refuseTwin(
  rows: readonly { id: string; name: string; deleted_at: string | null }[],
  wanted: string,
  self?: string,
): void {
  const key = nameKey(wanted);
  const twin = live(rows).find((row) => row.id !== self && nameKey(row.name) === key);
  if (twin !== undefined) {
    throw new ToolError(`"${twin.name}" already exists (id ${twin.id}). Update that one instead.`);
  }
}

const nextOrder = (rows: readonly { sort_order: number }[]): number =>
  rows.reduce((max, row) => Math.max(max, row.sort_order), -1) + 1;

async function conceptWrites(
  db: D1Database,
  techniqueId: string,
  conceptIds: readonly string[] | undefined,
): Promise<Write[]> {
  if (conceptIds === undefined || conceptIds.length === 0) return [];
  const known = new Set((await liveConcepts(db)).map((concept) => concept.id));
  const unknown = conceptIds.filter((conceptId) => !known.has(conceptId));
  if (unknown.length > 0) throw new ToolError(`Unknown concept ids: ${unknown.join(', ')}.`);
  const { results } = await db
    .prepare(
      'SELECT concept_id, updated_at, deleted_at FROM technique_concepts WHERE technique_id = ?',
    )
    .bind(techniqueId)
    .all<{ concept_id: string; updated_at: string; deleted_at: string | null }>();
  const stored = new Map(results.map((row) => [row.concept_id, row] as const));
  return [...new Set(conceptIds)]
    .filter((conceptId) => stored.get(conceptId)?.deleted_at !== null)
    .map((conceptId) => ({
      table: 'technique_concepts',
      pk: [techniqueId, conceptId],
      row: {
        technique_id: techniqueId,
        concept_id: conceptId,
        updated_at: stampAfter(stored.get(conceptId)),
        deleted_at: null,
      },
    }));
}

// ─── The tools ───────────────────────────────────────────────────────────────

const TOOLS: Readonly<Record<string, Tool>> = {
  get_deck: tool({
    title: 'Read the map',
    description:
      'Every position with its techniques (id, name, type, trigger, where it leads) and the concepts. Call it before creating or updating anything.',
    readOnly: true,
    input: z.strictObject({}),
    run: async (db) => {
      const positions = live(await allRows<PositionRow>(db, 'positions'));
      const techniques = live(await allRows<TechniqueRow>(db, 'techniques'));
      const concepts = await liveConcepts(db);
      const index = formatCaptureIndex(positions, techniques);
      const list = concepts.map((c) => `${c.id} — ${c.name}: ${c.description}`).join('\n');
      return [
        'Positions and their techniques:',
        index === '' ? '(empty: no position yet)' : index,
        '',
        'Concepts:',
        list === '' ? '(none)' : list,
      ].join('\n');
    },
  }),

  read_cards: tool({
    title: 'Read cards',
    description: 'The full content of positions or techniques, by id, notes included.',
    readOnly: true,
    input: z.strictObject({ ids: z.array(id).min(1).max(READ_MAX) }),
    run: async (db, { ids }) => {
      const marks = ids.map(() => '?').join(', ');
      const read = async (table: 'positions' | 'techniques') =>
        (
          await db
            .prepare(`SELECT * FROM ${table} WHERE deleted_at IS NULL AND id IN (${marks})`)
            .bind(...ids)
            .all<Record<string, unknown>>()
        ).results;
      const positions = await read('positions');
      const techniques = await read('techniques');
      const found = new Set([...positions, ...techniques].map((row) => row.id));
      return JSON.stringify(
        { positions, techniques, notFound: ids.filter((wanted) => !found.has(wanted)) },
        null,
        1,
      );
    },
  }),

  list_inbox: tool({
    title: 'Read the Inbox',
    description: 'The raw training notes captured in MatMind and not filed yet, oldest first.',
    readOnly: true,
    input: z.strictObject({}),
    run: async (db) => {
      const { results } = await db
        .prepare(
          `SELECT id, raw_text, created_at FROM inbox_items
           WHERE deleted_at IS NULL AND status IN ('pending', 'proposed')
           ORDER BY created_at LIMIT ${INBOX_MAX}`,
        )
        .all<{ id: string; raw_text: string; created_at: string }>();
      return results.length === 0 ? 'The Inbox is empty.' : JSON.stringify(results, null, 1);
    },
  }),

  create_position: tool({
    title: 'Add a position',
    description: 'Add a position (a station of the map) that get_deck does not list.',
    readOnly: false,
    input: z.strictObject({
      name,
      type: z.enum(['guard', 'top', 'bottom']).optional(),
      thematic: z.boolean().optional().describe('true for a page of notes that is not a position'),
      notesMd: notes.optional(),
    }),
    run: (db, args) =>
      withLease(db, async (write) => {
        const positions = await allRows<PositionRow>(db, 'positions');
        const techniques = await allRows<TechniqueRow>(db, 'techniques');
        refuseTwin(positions, args.name);
        const taken = new Set([...positions, ...techniques].map((row) => row.id));
        const newId = deriveContentId(args.name, taken);
        const at = stampAfter();
        await write([
          {
            table: 'positions',
            pk: newId,
            row: {
              id: newId,
              name: args.name,
              kind: args.thematic === true ? 'thematic' : 'position',
              type: args.type ?? null,
              notes_md: args.notesMd ?? '',
              sort_order: nextOrder(live(positions)),
              created_at: at,
              updated_at: at,
              deleted_at: null,
            },
          },
        ]);
        return `Added the position "${args.name}" (id ${newId}).`;
      }),
  }),

  update_position: tool({
    title: 'Complete a position',
    description:
      'Rename a position or change its notes. appendNotes adds at the end; notesMd replaces everything.',
    readOnly: false,
    input: z.strictObject({
      id,
      name: name.optional(),
      appendNotes: notes.optional(),
      notesMd: notes.optional(),
    }),
    run: (db, args) =>
      withLease(db, async (write) => {
        const positions = await allRows<PositionRow>(db, 'positions');
        const before = findLive(positions, args.id, 'position');
        if (args.name !== undefined) refuseTwin(positions, args.name, before.id);
        const row = {
          ...before,
          name: args.name ?? before.name,
          notes_md: nextNotes(before.notes_md, args),
          updated_at: stampAfter(before),
        };
        await write([{ table: 'positions', pk: before.id, row }]);
        return `Updated the position "${row.name}" (id ${row.id}).`;
      }),
  }),

  create_technique: tool({
    title: 'Add a technique',
    description:
      'Add a technique card under the position it starts from. For a move the position already has, use update_technique.',
    readOnly: false,
    input: z.strictObject({ positionId: id, name, notesMd: notes, ...techniqueFields }),
    run: (db, args) =>
      withLease(db, async (write) => {
        const positions = await allRows<PositionRow>(db, 'positions');
        const techniques = await allRows<TechniqueRow>(db, 'techniques');
        const position = findLive(positions, args.positionId, 'position');
        const siblings = live(techniques).filter((row) => row.position_id === position.id);
        refuseTwin(siblings, args.name);
        const taken = new Set([...positions, ...techniques].map((row) => row.id));
        const newId = deriveContentId(args.name, taken);
        const at = stampAfter();
        const concepts = await conceptWrites(db, newId, args.conceptIds);
        await write([
          {
            table: 'techniques',
            pk: newId,
            row: {
              id: newId,
              position_id: position.id,
              name: args.name,
              type: args.type ?? null,
              leads_to: leadsToId(args.leadsTo, null, positions),
              trigger: textOr(args.trigger, null),
              priority: args.priority ?? null,
              cue: textOr(args.cue, null),
              gi_only: args.giOnly === true ? 1 : 0,
              in_gameplan: 1,
              notes_md: args.notesMd,
              sort_order: nextOrder(siblings),
              created_at: at,
              updated_at: at,
              deleted_at: null,
            },
          },
          ...concepts,
        ]);
        return `Added "${args.name}" (id ${newId}) under ${position.name}.`;
      }),
  }),

  update_technique: tool({
    title: 'Complete a technique',
    description:
      'Change a technique card. Only the fields sent change. appendNotes adds at the end; notesMd replaces all its notes (read_cards first).',
    readOnly: false,
    input: z.strictObject({
      id,
      name: name.optional(),
      appendNotes: notes.optional(),
      notesMd: notes.optional(),
      ...techniqueFields,
    }),
    run: (db, args) =>
      withLease(db, async (write) => {
        const positions = await allRows<PositionRow>(db, 'positions');
        const techniques = await allRows<TechniqueRow>(db, 'techniques');
        const before = findLive(techniques, args.id, 'technique');
        if (args.name !== undefined) {
          const siblings = techniques.filter((row) => row.position_id === before.position_id);
          refuseTwin(siblings, args.name, before.id);
        }
        const row = {
          ...before,
          name: args.name ?? before.name,
          type: args.type ?? before.type,
          leads_to: leadsToId(args.leadsTo, before.leads_to, positions),
          trigger: textOr(args.trigger, before.trigger),
          priority: args.priority ?? before.priority,
          cue: textOr(args.cue, before.cue),
          gi_only: args.giOnly === undefined ? before.gi_only : args.giOnly ? 1 : 0,
          notes_md: nextNotes(before.notes_md, args),
          updated_at: stampAfter(before),
        };
        const concepts = await conceptWrites(db, before.id, args.conceptIds);
        await write([{ table: 'techniques', pk: before.id, row }, ...concepts]);
        return `Updated "${row.name}" (id ${row.id}).`;
      }),
  }),

  finish_inbox_note: tool({
    title: 'Mark a note as filed',
    description: 'Mark an Inbox note as filed, once all of it is in cards. Its text is kept.',
    readOnly: false,
    input: z.strictObject({ id }),
    run: (db, args) =>
      withLease(db, async (write) => {
        const before = await db
          .prepare('SELECT * FROM inbox_items WHERE id = ? AND deleted_at IS NULL')
          .bind(args.id)
          .first<InboxItemRow & Record<string, unknown>>();
        if (before === null) throw new ToolError(`No Inbox note has the id "${args.id}".`);
        await write([
          {
            table: 'inbox_items',
            pk: before.id,
            row: { ...before, status: 'merged', updated_at: stampAfter(before) },
          },
        ]);
        return 'The note is marked as filed.';
      }),
  }),
};

function nextNotes(before: string, args: { appendNotes?: string; notesMd?: string }): string {
  if (args.appendNotes !== undefined && args.notesMd !== undefined) {
    throw new ToolError('Send appendNotes or notesMd, not both.');
  }
  if (args.notesMd !== undefined) return args.notesMd;
  const added = args.appendNotes?.trim() ?? '';
  if (added === '') return before;
  return before.trim() === '' ? added : `${before.trimEnd()}\n\n${added}`;
}

// ─── JSON-RPC over HTTP ──────────────────────────────────────────────────────

const rpcSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});

function toolList(): object[] {
  return Object.entries(TOOLS).map(([toolName, def]) => ({
    name: toolName,
    title: def.title,
    description: def.description,
    inputSchema: z.toJSONSchema(def.input),
    annotations: {
      title: def.title,
      readOnlyHint: def.readOnly,
      destructiveHint: false,
      openWorldHint: false,
    },
  }));
}

async function callTool(
  db: D1Database,
  def: Tool,
  args: unknown,
): Promise<{ content: { type: 'text'; text: string }[]; isError?: true }> {
  const failed = (text: string) => ({
    content: [{ type: 'text' as const, text }],
    isError: true as const,
  });
  const parsed = def.input.safeParse(args ?? {});
  if (!parsed.success) return failed(`Invalid input: ${z.prettifyError(parsed.error)}`);
  try {
    return { content: [{ type: 'text', text: await def.run(db, parsed.data) }] };
  } catch (error) {
    if (error instanceof ToolError) return failed(error.message);
    console.error('mcp tool failed', error);
    return failed('MatMind could not do it. Read the card again before retrying.');
  }
}

export const mcpRoutes = new Hono<{ Bindings: Env }>();

mcpRoutes.use('*', async (c, next) => {
  const key = c.env.MCP_KEY;
  if (!key) return c.json({ error: 'not found' }, 404);
  const bearer = parseBearer(c.req.header('Authorization'));
  // Hashed first: the comparison's length says nothing about the key's.
  if (bearer === null || !constantTimeEqual(await sha256Hex(bearer), await sha256Hex(key))) {
    return c.json({ error: 'unauthorized' }, 401);
  }
  await next();
});

mcpRoutes.post('/', async (c) => {
  const fail = (rpcId: string | number | null, code: number, message: string, status: 200 | 400) =>
    c.json({ jsonrpc: '2.0', id: rpcId, error: { code, message } }, status);
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return fail(null, -32700, 'Parse error', 400);
  }
  const parsed = rpcSchema.safeParse(body);
  if (!parsed.success) return fail(null, -32600, 'Invalid request', 400);
  const { id: rpcId, method, params } = parsed.data;
  if (rpcId === undefined) return c.body(null, 202); // a notification
  const reply = (result: object) => c.json({ jsonrpc: '2.0', id: rpcId, result });

  switch (method) {
    case 'initialize': {
      const asked = PROTOCOL_VERSIONS.find((version) => version === params?.protocolVersion);
      return reply({
        protocolVersion: asked ?? PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'matmind', title: 'MatMind', version: '0.1.0' },
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: toolList() });
    case 'tools/call': {
      const wanted = params?.name;
      const def =
        typeof wanted === 'string' && Object.hasOwn(TOOLS, wanted) ? TOOLS[wanted] : undefined;
      if (def === undefined) return fail(rpcId, -32602, 'Unknown tool', 200);
      return reply(await callTool(c.env.DB, def, params?.arguments));
    }
    default:
      return fail(rpcId, -32601, 'Method not found', 200);
  }
});

// No stream and no session to open or close (streamable HTTP).
mcpRoutes.all('/', (c) => c.json({ error: 'method not allowed' }, 405, { Allow: 'POST' }));
