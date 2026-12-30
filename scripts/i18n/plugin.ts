/**
 * French at build time (SPEC §8 "Language"). For each text that
 * src/i18n/fr/<source path>.json translates, the built module holds both:
 * `__fr ? 'Réviser' : 'Review'`. The sources stay in English, only words
 * written in the code can change (never a learner's card), and the unit tests
 * read the sources as they are.
 *
 * In a French template `{0}` is the English one's first value, and `{=n > 1 ? 's' : ''}`
 * is code of the same scope, for agreements.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { Plugin } from 'vite';
import { findTexts, type Text } from './texts';

/** English → French; null: looked at, not a text anyone reads. */
export type Dictionary = Record<string, string | null>;

const ENTITIES: Record<string, string> = {
  '&nbsp;': '\u00a0',
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
};
const plain = (text: string): string => text.replace(/&[a-z]+;/gu, (e) => ENTITIES[e] ?? e);

const escapeTemplate = (text: string): string =>
  text.replace(/\\/gu, '\\\\').replace(/`/gu, '\\`').replace(/\$\{/gu, '\\${');

export function translate(code: string, file: string, dictionary: Dictionary): string | null {
  const texts = findTexts(code, file).filter((text) => dictionary[text.key]);
  if (texts.length === 0) return null;

  /** The code from `start` to `end`, its outermost translated texts swapped. */
  const emit = (start: number, end: number, outer?: Text): string => {
    let out = '';
    let at = start;
    for (const text of texts) {
      if (text === outer || text.start < at || text.end > end) continue;
      out += code.slice(at, text.start) + swap(text);
      at = text.end;
    }
    return out + code.slice(at, end);
  };

  const swap = (text: Text): string => {
    const french = dictionary[text.key] ?? '';
    if (text.kind === 'template') {
      const values = text.values.map((value) => emit(value.start, value.end, text));
      const fill = (words: string): string =>
        `\`${words
          .split(/(\{\d+\}|\{=[^}]*\})/gu)
          .map((part) => {
            const index = /^\{(\d+)\}$/u.exec(part)?.[1];
            if (index !== undefined) {
              const value = values[Number(index)];
              if (value === undefined)
                throw new Error(`${file}: no value ${part} in "${text.key}"`);
              return `\${${value}}`;
            }
            return part.startsWith('{=') ? `\${${part.slice(2, -1)}}` : escapeTemplate(part);
          })
          .join('')}\``;
      return `(__fr ? ${fill(french)} : ${fill(text.key)})`;
    }
    const both = `__fr ? ${JSON.stringify(plain(french))} : ${JSON.stringify(plain(text.key))}`;
    return text.kind === 'string' ? `(${both})` : `{${both}}`;
  };

  return `import { FR as __fr } from '/src/i18n/lang.ts';${emit(0, code.length)}`;
}

export function dictionaryPath(root: string, file: string): string {
  return path.join(root, 'src/i18n/fr', `${path.relative(path.join(root, 'src'), file)}.json`);
}

export function french(): Plugin {
  let root = process.cwd();
  return {
    name: 'matmind-french',
    enforce: 'pre',
    configResolved(config) {
      root = config.root;
    },
    transform(code, id) {
      const file = id.split('?')[0] ?? id;
      if (!/\/src\/(app|shared)\/.*\.tsx?$/u.test(file)) return null;
      const from = dictionaryPath(root, file);
      if (!existsSync(from)) return null;
      this.addWatchFile(from);
      const dictionary = JSON.parse(readFileSync(from, 'utf8')) as Dictionary;
      const out = translate(code, file, dictionary);
      return out === null ? null : { code: out, map: null };
    },
  };
}
