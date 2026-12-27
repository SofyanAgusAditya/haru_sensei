import type { KanjiLevel } from '../types/learning';

export const KANJI_LEVELS: readonly KanjiLevel[] = [
  'N5',
  'N4',
  'N3',
  'N2',
  'N1',
] as const;

export function isKanjiLevel(value: unknown): value is KanjiLevel {
  return (
    value === 'N5' ||
    value === 'N4' ||
    value === 'N3' ||
    value === 'N2' ||
    value === 'N1'
  );
}

/**
 * Warna badge/chip level Kanji yang serasi untuk Light Mode dan Dark Mode.
 */
export const KANJI_LEVEL_BADGE_CLASSES: Record<KanjiLevel, string> = {
  N5: 'bg-emerald-100 dark:bg-emerald-950/70 text-emerald-700 dark:text-emerald-300',
  N4: 'bg-sky-100 dark:bg-sky-950/70 text-sky-700 dark:text-sky-300',
  N3: 'bg-amber-100 dark:bg-amber-950/70 text-amber-800 dark:text-amber-300',
  N2: 'bg-violet-100 dark:bg-violet-950/70 text-violet-700 dark:text-violet-300',
  N1: 'bg-rose-100 dark:bg-rose-950/70 text-rose-700 dark:text-rose-300',
};

/**
 * Warna tombol filter level Kanji ketika aktif (Light Mode & Dark Mode).
 */
export const KANJI_LEVEL_FILTER_ACTIVE_CLASSES: Record<
  'ALL' | KanjiLevel,
  string
> = {
  ALL: 'bg-linear-to-r from-[#00BFA6] to-[#00897B] text-white border-transparent shadow-xs',
  N5: 'bg-emerald-100 dark:bg-emerald-950/70 border-emerald-400 dark:border-emerald-600 text-emerald-800 dark:text-emerald-200 shadow-2xs',
  N4: 'bg-sky-100 dark:bg-sky-950/70 border-sky-400 dark:border-sky-600 text-sky-800 dark:text-sky-200 shadow-2xs',
  N3: 'bg-amber-100 dark:bg-amber-950/70 border-amber-400 dark:border-amber-600 text-amber-800 dark:text-amber-200 shadow-2xs',
  N2: 'bg-violet-100 dark:bg-violet-950/70 border-violet-400 dark:border-violet-600 text-violet-800 dark:text-violet-200 shadow-2xs',
  N1: 'bg-rose-100 dark:bg-rose-950/70 border-rose-400 dark:border-rose-600 text-rose-800 dark:text-rose-200 shadow-2xs',
};
