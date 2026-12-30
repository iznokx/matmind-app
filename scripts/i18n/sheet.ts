/**
 * `npm run i18n [-- path …]`: the texts with no French yet (exit 1 when there
 * are any), and the entries no source text uses any more.
 * `-- --sheet <file> path …` writes them as a numbered sheet, and
 * `-- --merge <sheet> <answers>` files the answers ("3<tab>Réviser", or
 * "3<tab>-" for a text nobody reads) in src/i18n/fr.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dictionaryPath, type Dictionary } from './plugin';
import { findTexts, looksShown } from './texts';
import { sourceFiles } from './files';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

interface Row {
  n: number;
  file: string;
  key: string;
}

const readDictionary = (file: string): Dictionary => {
  const from = dictionaryPath(ROOT, path.join(ROOT, file));
  return existsSync(from) ? (JSON.parse(readFileSync(from, 'utf8')) as Dictionary) : {};
};

/** The answer without the English one's spaces, a no-break space of its own kept. */
const bare = (answer: string, lead: string, tail: string): string =>
  answer
    .replace(lead === '' ? /^[ \n]+/u : /^\s+/u, '')
    .replace(tail === '' ? /[ \n]+$/u : /\s+$/u, '');

const args = process.argv.slice(2);
if (args[0] === '--merge') {
  const [, sheet, answers] = args;
  if (sheet === undefined || answers === undefined) throw new Error('--merge <sheet> <answers>');
  const rows = JSON.parse(readFileSync(`${sheet}.json`, 'utf8')) as Row[];
  const said = new Map<number, string>();
  for (const line of readFileSync(answers, 'utf8').split(/\r?\n/u)) {
    const match = /^(\d+)\t(.*)$/u.exec(line);
    if (match) said.set(Number(match[1]), (match[2] ?? '').replaceAll('\\n', '\n'));
  }
  const files = new Map<string, Dictionary>();
  const missing: number[] = [];
  for (const row of rows) {
    const answer = said.get(row.n);
    if (answer === undefined) {
      missing.push(row.n);
      continue;
    }
    const dictionary = files.get(row.file) ?? readDictionary(row.file);
    // The spaces at a text's ends join it to its neighbours: always the English ones.
    const lead = /^\s*/u.exec(row.key)?.[0] ?? '';
    const tail = /\s*$/u.exec(row.key)?.[0] ?? '';
    dictionary[row.key] = answer === '-' ? null : lead + bare(answer, lead, tail) + tail;
    files.set(row.file, dictionary);
  }
  for (const [file, dictionary] of files) {
    const to = dictionaryPath(ROOT, path.join(ROOT, file));
    mkdirSync(path.dirname(to), { recursive: true });
    writeFileSync(to, `${JSON.stringify(dictionary, null, 2)}\n`);
  }
  console.log(`${said.size} answers, ${missing.length} missing: ${missing.join(' ')}`);
} else {
  const sheet = args[0] === '--sheet' ? args[1] : undefined;
  const only = sheet === undefined ? args : args.slice(2);
  const rows: Row[] = [];
  const lines: string[] = [];
  let unused = 0;
  for (const file of sourceFiles(ROOT)) {
    if (only.length > 0 && !only.some((part) => file.startsWith(part))) continue;
    const code = readFileSync(path.join(ROOT, file), 'utf8');
    const dictionary = readDictionary(file);
    const texts = findTexts(code, file);
    const seen = new Set(texts.map((text) => text.key));
    for (const key of Object.keys(dictionary)) {
      if (seen.has(key)) continue;
      unused += 1;
      console.log(`unused  ${file}: ${JSON.stringify(key)}`);
    }
    const todo = new Set<string>();
    for (const text of texts) {
      if (!looksShown(text) || text.key in dictionary || todo.has(text.key)) continue;
      if (todo.size === 0) lines.push(`## ${file}`);
      todo.add(text.key);
      rows.push({ n: rows.length + 1, file, key: text.key });
      const values = text.values.map(({ start, end }) => code.slice(start, end));
      lines.push(
        `${rows.length}\t${text.key.replaceAll('\n', '\\n')}` +
          (values.length > 0 ? `\t⟨${values.join(' | ').replace(/\s+/gu, ' ')}⟩` : ''),
      );
    }
  }
  if (sheet === undefined) {
    if (lines.length > 0) console.log(lines.join('\n'));
    console.log(`${rows.length} texts without French, ${unused} entries unused`);
    if (rows.length + unused > 0) process.exitCode = 1;
  } else {
    writeFileSync(sheet, `${lines.join('\n')}\n`);
    writeFileSync(`${sheet}.json`, JSON.stringify(rows));
    console.log(`${rows.length} texts in ${sheet}`);
  }
}
