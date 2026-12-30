/**
 * Count copy: "1 card due", "2 cards due", "0 cards due". The English
 * rule — the
 * singular for exactly 1, the plural for every other count (0 included).
 * Every count string on Today, Review and Rehearse goes through here, so a
 * "1 cards" can never be rendered (tests/copy-lint.test.ts renders each
 * copy function with 1 and with 2). Pure, IO-free.
 */

let isSingular = (n: number): boolean => n === 1;

/** Another language's rule (src/i18n/lang.ts sets the French one). */
export function setSingularRule(rule: (n: number) => boolean): void {
  isSingular = rule;
}

/**
 * The noun for `n`: `singular` when n === 1 (in English), else `plural` (default: singular + "s").
 * A translated noun may carry its own plural: "étape longue|étapes longues".
 */
export function pluralNoun(n: number, singular: string, plural?: string): string {
  const [one = singular, many = `${one}s`] = singular.split('|');
  return isSingular(n) ? one : (plural ?? many);
}

/** "<n> <noun>" — the count and its noun, agreed ("1 card", "3 cards"). */
export function countNoun(n: number, singular: string, plural?: string): string {
  return `${n} ${pluralNoun(n, singular, plural)}`;
}
