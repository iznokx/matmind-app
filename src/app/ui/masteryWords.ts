/** How well a card is known, in words (SPEC §8): the status itself in English. */
import type { SrsStatus } from '../../shared/types';

export const MASTERY_WORDS: Readonly<Record<SrsStatus, string>> = {
  due: 'due',
  new: 'new',
  learning: 'learning',
  reviewing: 'reviewing',
  mastered: 'mastered',
};
