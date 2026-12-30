/**
 * The app's language (SPEC §8 "Language"), read once per page: the choice in
 * Settings, else the browser's. The built modules pick each text by `FR` as
 * they load (scripts/i18n/plugin.ts), so changing it reloads the page.
 */
import { setSingularRule } from '../shared/plural';

export type Lang = 'en' | 'fr';

/** Each language, named in itself. */
export const LANG_OPTIONS: readonly { value: Lang; label: string }[] = [
  { value: 'en', label: 'English' },
  { value: 'fr', label: 'Français' },
];

export const LANG_KEY = 'matmind.lang';

export function readLang(): Lang {
  try {
    const stored = localStorage.getItem(LANG_KEY);
    if (stored === 'en' || stored === 'fr') return stored;
  } catch {
    // No storage: the browser's language.
  }
  return typeof navigator !== 'undefined' && /^fr\b/iu.test(navigator.language ?? '') ? 'fr' : 'en';
}

export const FR = readLang() === 'fr';

// French counts 0 as one: "0 carte", "2 cartes".
if (FR) setSingularRule((n) => Math.abs(n) < 2);

/** Keeps the choice and shows the app in it. False: it could not be kept. */
export function chooseLang(lang: Lang): boolean {
  try {
    localStorage.setItem(LANG_KEY, lang);
  } catch {
    return false;
  }
  window.location.reload();
  return true;
}
