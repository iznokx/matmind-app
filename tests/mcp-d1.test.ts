/**
 * The Claude connector (/api/mcp, SPEC §6) on a real D1: its key, the MCP
 * handshake, and what its tools read and write.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import app from '../src/worker/index';
import { pullChanges, readChangeSeq } from '../src/worker/db';
import { startLocalD1, type LocalD1 } from './helpers/localD1';

const KEY = 'a-test-key';
let d1: LocalD1;

beforeAll(async () => {
  d1 = await startLocalD1('mcp');
}, 60_000);
afterAll(async () => {
  await d1.dispose();
});

function send(
  body: unknown,
  {
    key = KEY,
    secret = KEY,
    method = 'POST',
  }: { key?: string; secret?: string; method?: string } = {},
) {
  return app.request(
    '/api/mcp',
    {
      method,
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
    },
    { DB: d1.db, MCP_KEY: secret } as unknown as Env,
  );
}

async function rpc(method: string, params?: object): Promise<Record<string, unknown>> {
  const response = await send({ jsonrpc: '2.0', id: 1, method, params });
  expect(response.status).toBe(200);
  return (await response.json()) as Record<string, unknown>;
}

async function call(name: string, args: object = {}): Promise<{ text: string; failed: boolean }> {
  const { result } = (await rpc('tools/call', { name, arguments: args })) as {
    result: { content: { text: string }[]; isError?: boolean };
  };
  return { text: result.content[0]?.text ?? '', failed: result.isError === true };
}

const technique = (id: string) =>
  d1.db.prepare('SELECT * FROM techniques WHERE id = ?').bind(id).first<Record<string, unknown>>();
const count = async (sql: string): Promise<number> =>
  (await d1.db.prepare(sql).first<{ n: number }>())?.n ?? -1;

describe('the key', () => {
  it('no secret: no route; a wrong or missing key: 401', async () => {
    const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
    expect((await send(ping, { secret: '' })).status).toBe(404);
    expect((await send(ping, { key: 'wrong' })).status).toBe(401);
    expect((await send(ping, { key: '' })).status).toBe(401);
    expect((await send(ping)).status).toBe(200);
  });

  it('opens nothing else: the data routes still want a session', async () => {
    const response = await app.request(
      '/api/sync/bootstrap',
      { headers: { Authorization: `Bearer ${KEY}` } },
      { DB: d1.db, MCP_KEY: KEY } as unknown as Env,
    );
    expect(response.status).toBe(401);
  });
});

describe('the protocol', () => {
  it('initialize answers a version it knows, notifications get 202, GET 405', async () => {
    const known = await rpc('initialize', { protocolVersion: '2025-06-18' });
    expect(known.result).toMatchObject({
      protocolVersion: '2025-06-18',
      capabilities: { tools: {} },
    });
    const unknown = await rpc('initialize', { protocolVersion: '1999-01-01' });
    expect(unknown.result).toMatchObject({ protocolVersion: '2025-11-25' });
    const note = await send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(note.status).toBe(202);
    expect(await note.text()).toBe('');
    expect((await send(null, { method: 'GET' })).status).toBe(405);
    expect((await send([1])).status).toBe(400);
  });

  it('lists its tools with object schemas, and none that deletes', async () => {
    const { result } = (await rpc('tools/list')) as {
      result: { tools: { name: string; inputSchema: { type: string } }[] };
    };
    expect(result.tools.map((t) => t.name)).toEqual([
      'get_deck',
      'read_cards',
      'list_inbox',
      'create_position',
      'update_position',
      'create_technique',
      'update_technique',
      'finish_inbox_note',
    ]);
    for (const t of result.tools) expect(t.inputSchema.type, t.name).toBe('object');
    expect(await rpc('tools/call', { name: 'toString' })).toMatchObject({
      error: { code: -32602 },
    });
    expect(await rpc('nope')).toMatchObject({ error: { code: -32601 } });
  });
});

describe('the deck', () => {
  it('creates positions and a technique the devices then pull', async () => {
    const cursor = await readChangeSeq(d1.db);
    expect((await call('create_position', { name: 'Test Guard', type: 'guard' })).failed).toBe(
      false,
    );
    expect((await call('create_position', { name: 'Test Mount', type: 'top' })).failed).toBe(false);
    const made = await call('create_technique', {
      positionId: 'test_guard',
      name: 'Test Sweep',
      notesMd: '- Grip the sleeve',
      type: 'sweep',
      leadsTo: 'Test Mount',
      trigger: 'They stand up',
    });
    expect(made).toEqual({
      text: 'Added "Test Sweep" (id test_sweep) under Test Guard.',
      failed: false,
    });
    expect(await technique('test_sweep')).toMatchObject({
      position_id: 'test_guard',
      leads_to: 'test_mount',
      trigger: 'They stand up',
      in_gameplan: 1,
      gi_only: 0,
    });
    const changes = await pullChanges(d1.db, cursor);
    expect(changes.positions?.map((row) => row.id)).toEqual(
      expect.arrayContaining(['test_guard', 'test_mount']),
    );
    expect(changes.techniques?.map((row) => row.id)).toContain('test_sweep');
    // Reviewable at once.
    expect(changes.srs_state?.map((row) => row.technique_id)).toContain('test_sweep');
    expect((await call('get_deck')).text).toContain('test_sweep — Test Sweep · sweep');
  });

  it('refuses a twin, an unknown position, concept or field, and writes nothing', async () => {
    const before = await count('SELECT COUNT(*) AS n FROM techniques');
    const base = { positionId: 'test_guard', name: 'Other', notesMd: '' };
    for (const [args, message] of [
      [{ ...base, name: 'test sweep' }, 'already exists (id test_sweep)'],
      [{ ...base, positionId: 'nowhere' }, 'No position has the id "nowhere"'],
      [{ ...base, leadsTo: 'nowhere' }, 'is no position of the deck'],
      [{ ...base, conceptIds: ['nowhere'] }, 'Unknown concept ids: nowhere'],
      [{ ...base, deleted_at: 'x' }, 'Invalid input'],
    ] as const) {
      const answer = await call('create_technique', args);
      expect(answer.failed, message).toBe(true);
      expect(answer.text).toContain(message);
    }
    expect(await count('SELECT COUNT(*) AS n FROM techniques')).toBe(before);
  });

  it('completes a card: only what is sent changes, the old version is kept', async () => {
    const answer = await call('update_technique', { id: 'test_sweep', appendNotes: '- Kick up' });
    expect(answer.failed).toBe(false);
    expect(await technique('test_sweep')).toMatchObject({
      notes_md: '- Grip the sleeve\n\n- Kick up',
      trigger: 'They stand up',
      type: 'sweep',
    });
    const kept = await d1.db
      .prepare("SELECT content_json FROM revisions WHERE entity_id = 'test_sweep'")
      .first<{ content_json: string }>();
    expect(JSON.parse(kept?.content_json ?? '{}')).toMatchObject({ notes_md: '- Grip the sleeve' });
    await call('update_technique', { id: 'test_sweep', trigger: '', notesMd: '- New' });
    expect(await technique('test_sweep')).toMatchObject({ notes_md: '- New', trigger: null });
    const both = await call('update_technique', {
      id: 'test_sweep',
      notesMd: 'a',
      appendNotes: 'b',
    });
    expect(both.failed).toBe(true);
  });

  it('wins over a card stamped by a fast clock', async () => {
    const ahead = new Date(Date.now() + 60_000).toISOString();
    await d1.db
      .prepare("UPDATE techniques SET updated_at = ? WHERE id = 'test_sweep'")
      .bind(ahead)
      .run();
    await call('update_technique', { id: 'test_sweep', cue: 'Hips first' });
    expect(await technique('test_sweep')).toMatchObject({ cue: 'Hips first' });
  });

  it('tags concepts once', async () => {
    await d1.db
      .prepare(
        "INSERT INTO concepts (id, name, layer, universal, description, updated_at, updated_seq) VALUES ('kuzushi', 'Kuzushi', 1, 0, 'Off-balance', '2026-01-01T00:00:00.000Z', 1)",
      )
      .run();
    for (let i = 0; i < 2; i += 1) {
      const answer = await call('update_technique', { id: 'test_sweep', conceptIds: ['kuzushi'] });
      expect(answer.failed).toBe(false);
    }
    const n = await count(
      "SELECT COUNT(*) AS n FROM technique_concepts WHERE technique_id = 'test_sweep'",
    );
    expect(n).toBe(1);
  });

  it('reads the Inbox, then marks a note as filed with its text kept', async () => {
    await d1.db
      .prepare(
        "INSERT INTO inbox_items (id, raw_text, created_at, updated_at, updated_seq) VALUES ('n1', 'body lock', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 1)",
      )
      .run();
    expect((await call('list_inbox')).text).toContain('body lock');
    expect((await call('finish_inbox_note', { id: 'n1' })).failed).toBe(false);
    expect((await call('list_inbox')).text).toBe('The Inbox is empty.');
    expect(await d1.db.prepare("SELECT * FROM inbox_items WHERE id = 'n1'").first()).toMatchObject({
      status: 'merged',
      raw_text: 'body lock',
      deleted_at: null,
    });
  });

  it('lets the lease go after a write and after a refusal', async () => {
    await call('update_technique', { id: 'nowhere', cue: 'x' });
    const lease = await d1.db.prepare("SELECT value FROM meta WHERE key = 'sync_lease'").first();
    expect(lease).toEqual({ value: '0' });
  });
});
