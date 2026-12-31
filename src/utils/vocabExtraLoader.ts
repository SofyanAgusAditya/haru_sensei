import type { JlptLevel, VocabExtraItem } from '../types/learning';

export const VOCAB_EXTRA_COUNT = 6290;

export const VOCAB_EXTRA_LEVEL_COUNTS: Record<JlptLevel, number> = {
  N5: 102,
  N4: 184,
  N3: 1380,
  N2: 1619,
  N1: 3005,
};

let vocabExtraCache: VocabExtraItem[] | null = null;
let vocabExtraMapCache: Map<string, VocabExtraItem> | null = null;
let vocabExtraPromise: Promise<VocabExtraItem[]> | null = null;

export function isVocabExtraId(id: string): boolean {
  return id.startsWith('vx-');
}

/**
 * Mengambil cache data kosakata JLPT tambahan bila sudah dimuat.
 */
export function getCachedVocabExtra(): VocabExtraItem[] | null {
  return vocabExtraCache;
}

/**
 * Mencari satu item kosakata JLPT tambahan dari cache secara O(1).
 */
export function getCachedVocabExtraById(
  id: string,
): VocabExtraItem | undefined {
  return vocabExtraMapCache?.get(id);
}

/**
 * Memuat `vocabExtra.json` secara on-demand dan mereset promise bila gagal
 * agar pemanggilan ulang dapat mencoba memuat ulang saat koneksi pulih.
 */
export function loadVocabExtra(): Promise<VocabExtraItem[]> {
  if (vocabExtraCache) {
    return Promise.resolve(vocabExtraCache);
  }
  if (!vocabExtraPromise) {
    vocabExtraPromise = import('../data/vocabExtra.json')
      .then((mod) => {
        const items = mod.default as VocabExtraItem[];
        vocabExtraCache = items;
        vocabExtraMapCache = new Map(items.map((item) => [item.id, item]));
        return vocabExtraCache;
      })
      .catch((err) => {
        vocabExtraPromise = null;
        throw err;
      });
  }
  return vocabExtraPromise;
}
