/**
 * The French version (SPEC §8 "Language"): every visible text has its French,
 * and the build's swap keeps the code whole. The other tests read the English
 * sources, so nothing here is about their wording.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { sourceFiles } from '../scripts/i18n/files';
import { dictionaryPath, translate, type Dictionary } from '../scripts/i18n/plugin';
import { findTexts, looksShown } from '../scripts/i18n/texts';
import { walkFiles } from './helpers/walk';
import { countNoun, setSingularRule } from '../src/shared/plural';

const ROOT = path.resolve(import.meta.dirname, '..');
const files = sourceFiles(ROOT).map((file) => {
  const code = readFileSync(path.join(ROOT, file), 'utf8');
  const from = dictionaryPath(ROOT, path.join(ROOT, file));
  const dictionary = existsSync(from) ? (JSON.parse(readFileSync(from, 'utf8')) as Dictionary) : {};
  return { file, code, dictionary, texts: findTexts(code, file) };
});

describe('the French version', () => {
  it('has a French entry for every visible text (npm run i18n lists them)', () => {
    const missing = files.flatMap(({ file, dictionary, texts }) =>
      texts
        .filter((text) => looksShown(text) && !(text.key in dictionary))
        .map((text) => `${file}:${text.line} ${text.key}`),
    );
    expect(missing).toEqual([]);
  });

  it('keeps no entry the sources stopped using, nor a dictionary without its source', () => {
    const unused = files.flatMap(({ file, dictionary, texts }) => {
      const keys = new Set(texts.map((text) => text.key));
      return Object.keys(dictionary)
        .filter((key) => !keys.has(key))
        .map((key) => `${file}: ${key}`);
    });
    const sources = new Set(files.map(({ file }) => file.slice('src/'.length)));
    const folder = path.join(ROOT, 'src/i18n/fr');
    const orphans = walkFiles(folder)
      .map((name) => path.relative(folder, path.resolve(folder, name)).replaceAll('\\', '/'))
      .map((name) => name.slice(0, -'.json'.length))
      .filter((name) => !sources.has(name));
    expect([...unused, ...orphans]).toEqual([]);
  });

  it('builds every file into code that still parses', () => {
    for (const { file, code, dictionary } of files) {
      const out = translate(code, file, dictionary);
      if (out === null) continue;
      const { diagnostics } = ts.transpileModule(out, {
        fileName: file,
        reportDiagnostics: true,
        compilerOptions: { jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.Latest },
      });
      expect(
        diagnostics?.map((d) => d.messageText),
        file,
      ).toEqual([]);
    }
  }, 30_000);

  it('swaps the words and leaves the code, nested templates included', () => {
    const code = [
      'const s = (n: number) => `Go to ${n}${n > 1 ? `, ${n} due` : ""}`;',
      'const same = kind === "Go";',
      'const el = <p className="Go">Go</p>;',
    ].join('\n');
    const out = translate(code, 'x.tsx', {
      'Go to {0}{1}': 'Aller à {0}{1}{=n > 1 ? "s" : ""}',
      ', {0} due': ', {0} à réviser',
      Go: 'Aller',
    });
    expect(out).toContain('__fr ? `Aller à ${n}${n > 1 ? (__fr ? `, ${n} à réviser`');
    expect(out).toContain('${n > 1 ? "s" : ""}`');
    expect(out).toContain('kind === "Go"');
    expect(out).toContain('<p className="Go">{__fr ? "Aller" : "Go"}</p>');
  });

  it('counts the French way: 0 is singular, a noun may carry its plural', () => {
    setSingularRule((n) => Math.abs(n) < 2);
    try {
      expect(countNoun(0, 'fiche')).toBe('0 fiche');
      expect(countNoun(2, 'fiche')).toBe('2 fiches');
      expect(countNoun(2, 'étape longue|étapes longues')).toBe('2 étapes longues');
    } finally {
      setSingularRule((n) => n === 1);
    }
  });
});
