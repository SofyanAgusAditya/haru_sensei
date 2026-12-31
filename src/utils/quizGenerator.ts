import bunpoQuizJson from '../data/bunpoQuiz.json';
import { getWrongSrsItems, makeVocabPairKey } from '../services/srsService';
import type {
  BunpoItem,
  JlptLevel,
  KanjiItem,
  KanjiLevel,
  KotobaQuizSource,
  LearningDataPool,
  QuizCategory,
  QuizSourceMode,
  SrsItemType,
  SrsStoreMap,
  VerbEntry,
  VocabExtraItem,
  VocabItem,
} from '../types/learning';
import { VERBS_LIST, conjugateVerb } from './conjugation';
import { resolveSpeechText } from './speech';
import {
  getCachedVocabExtra,
  getCachedVocabExtraById,
  isVocabExtraId,
} from './vocabExtraLoader';

export const MIN_QUIZ_QUESTION_COUNT = 1;
export const MAX_QUIZ_QUESTION_COUNT = 100;

export function clampQuizQuestionCount(
  count: number,
  maxAvailable?: number,
): number {
  const normalized = Number.isFinite(count)
    ? Math.floor(count)
    : MIN_QUIZ_QUESTION_COUNT;
  const clamped = Math.min(
    MAX_QUIZ_QUESTION_COUNT,
    Math.max(MIN_QUIZ_QUESTION_COUNT, normalized),
  );
  if (maxAvailable === undefined) return clamped;
  if (maxAvailable <= 0) return 0;
  return Math.min(clamped, Math.floor(maxAvailable));
}

export interface BunpoQuizOptionSpec {
  text: string;
  furigana?: string;
}

export interface BunpoQuizEntry {
  id?: string;
  bunpoId: string;
  sentenceBefore: string;
  sentenceAfter: string;
  furiganaBefore?: string;
  furiganaAfter?: string;
  correct: BunpoQuizOptionSpec;
  distractors: [BunpoQuizOptionSpec, BunpoQuizOptionSpec, BunpoQuizOptionSpec];
  meaning: string;
  hint: string;
  explanation: string;
}

const BUNPO_QUIZ_VARIANTS_MAP = new Map<string, BunpoQuizEntry[]>();
for (const entry of bunpoQuizJson as BunpoQuizEntry[]) {
  const list = BUNPO_QUIZ_VARIANTS_MAP.get(entry.bunpoId);
  if (list) {
    list.push(entry);
  } else {
    BUNPO_QUIZ_VARIANTS_MAP.set(entry.bunpoId, [entry]);
  }
}

const VERB_BY_ID = new Map<string, VerbEntry>(
  VERBS_LIST.map((v) => [v.vocabId, v]),
);
const VERB_BY_PAIR = new Map<string, VerbEntry>(
  VERBS_LIST.map((v) => [makeVocabPairKey(v.japanese, v.furigana), v]),
);

export type QuizQuestionLayout =
  | 'bunpo_cloze'
  | 'vocab_jp_to_id'
  | 'vocab_id_to_jp'
  | 'kanji_to_id'
  | 'id_to_kanji';

export interface QuizOption {
  id: string;
  mainText: string;
  subText?: string;
}

export interface QuizQuestion {
  id: string;
  itemId: string;
  itemType: SrsItemType;
  layout: QuizQuestionLayout;
  chapter?: number;
  categoryLabel: string;
  promptTitle: string;
  promptMain: string;
  promptReading?: string;
  clozeBefore?: string;
  clozeAfter?: string;
  clozeFuriganaBefore?: string;
  clozeFuriganaAfter?: string;
  sentenceMeaning?: string;
  optionsAreJapanese: boolean;
  audioText?: string;
  options: QuizOption[];
  correctOptionId: string;
  hint: string;
  explanation: string;
  correctLabel: string;
  correctReading?: string;
  correctMeaning: string;
}

type VocabLexicalClass = 'verb' | 'affix' | 'phrase' | 'adj_i' | 'noun';

const LEXICAL_CLASS_LABEL: Record<VocabLexicalClass, string> = {
  verb: 'Kata kerja',
  affix: 'Akhiran / Pola imbuhan',
  phrase: 'Ungkapan / Kalimat',
  adj_i: 'Kata sifat-い',
  noun: 'Kata benda / Keterangan',
};

const AMBIGUOUS_SHORT_MEANINGS = new Set([
  'ada',
  'berada',
  'itu',
  'ini',
  'dia',
  'orang',
  'saya',
  'anda',
  'kamu',
  'belajar',
  'bekerja',
  'keluarga',
  'ayah',
  'ibu',
  'kakek',
  'nenek',
  'kakak',
  'adik',
  'kakak laki-laki',
  'kakak perempuan',
  'adik laki-laki',
  'adik perempuan',
  'pakai',
  'memakai',
  'tahun',
  '~ tahun',
  'hari',
  'bulan',
  'masuk',
  'keluar',
  'buka',
  'tutup',
  'mati',
  'hidup',
  'naik',
  'turun',
  'lama',
  'baru',
]);

const JP_CHAR_RE = /[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF]/;

function shuffleArray<T>(arr: T[]): T[] {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/**
 * Trim long Indonesian parenthetical notes and keep at most 1-2 short primary
 * meanings for clean flash/multiple-choice cards.
 */
export function shortenIndonesianMeaning(raw: string): string {
  const stripped = raw
    .replace(/\s*\([^)]*\)/g, '')
    .replace(/\s*（[^）]*）/g, '')
    .replace(/[?!？！.。]+$/g, '')
    .trim();

  if (!stripped) {
    return raw.replace(/[?!？！.。]+$/g, '').trim() || raw.trim();
  }

  let parts = stripped
    .split(/\s+\/\s+/)
    .map((p) => p.trim())
    .filter(Boolean);

  if (parts.length === 1 && stripped.includes(',')) {
    const commaParts = stripped
      .split(/\s*,\s*/)
      .map((p) => p.trim())
      .filter(Boolean);
    const isConversationalIntro =
      /^(maaf|permisi|tidak|ya|baik|baiklah|wah|aduh|oh|halo|kalau|jika|bapak\/ibu|~|〜)/i.test(
        commaParts[0] || '',
      );
    const looksLikeSynonymList =
      commaParts.length >= 2 &&
      !isConversationalIntro &&
      commaParts.every((p) => p.split(/\s+/).length <= 3 && p.length <= 24);
    if (looksLikeSynonymList) {
      parts = commaParts;
    }
  }

  let res = parts.slice(0, 2).join(' / ');
  if (res.length > 30 && parts.length > 1) {
    res = parts[0];
  }
  return res.replace(/[?!？！.。]+$/g, '').trim() || stripped;
}

/**
 * Format Indonesian prompt for ID -> JP / Typing questions: keeps meaning short,
 * appending a concise non-Japanese disambiguator only when the short meaning is ambiguous.
 */
export function formatPromptMeaning(raw: string): string {
  const short = shortenIndonesianMeaning(raw);
  const parenMatch = raw.match(/\(([^)]+)\)|（([^）]+)）/);
  const parenRaw = (parenMatch?.[1] ?? parenMatch?.[2] ?? '').trim();
  if (
    parenRaw &&
    parenRaw.length <= 24 &&
    !JP_CHAR_RE.test(parenRaw) &&
    !/[〜～~=]/.test(parenRaw) &&
    AMBIGUOUS_SHORT_MEANINGS.has(short.toLowerCase())
  ) {
    return `${short} (${parenRaw})`;
  }
  return short;
}

function getVocabLexicalClass(v: VocabItem): VocabLexicalClass {
  if (/[〜～~…]/.test(v.japanese)) return 'affix';
  if (v.japanese.endsWith('ます') || v.furigana.endsWith('ます')) return 'verb';
  if (
    /(ですか|ますか|ですね|ください|ました|ましょう|ございます|いらっしゃい)$/.test(
      v.japanese,
    ) ||
    v.japanese.length >= 9
  ) {
    return 'phrase';
  }
  if (
    v.furigana.endsWith('い') &&
    (v.notes?.toLowerCase().includes('kata sifat-い') ?? false)
  ) {
    return 'adj_i';
  }
  return 'noun';
}

function normalizeMeaningTokens(meaning: string): Set<string> {
  const rawShort = shortenIndonesianMeaning(meaning);
  const tokens = new Set<string>();
  for (const src of [meaning, rawShort]) {
    const normalized = src
      .replace(/[〜～~…?!？！.。]/g, ' ')
      .trim()
      .toLowerCase();
    if (!normalized) continue;
    for (const part of normalized.split(/[\/,]/)) {
      const cleaned = part.trim();
      if (cleaned.length > 0) tokens.add(cleaned);
    }
  }
  return tokens;
}

function hasMeaningOverlap(
  tokensA: Set<string>,
  tokensB: Set<string>,
): boolean {
  for (const token of tokensA) {
    if (tokensB.has(token)) return true;
  }
  return false;
}

function deduplicateVocabByPair(items: VocabItem[]): VocabItem[] {
  const seen = new Set<string>();
  const result: VocabItem[] = [];
  for (const item of items) {
    const pairKey = makeVocabPairKey(item.japanese, item.furigana);
    if (seen.has(pairKey)) continue;
    seen.add(pairKey);
    result.push(item);
  }
  return result;
}

interface VocabExtraMeta {
  jlpt: JlptLevel;
  pos?: string;
}

function adaptVocabExtraToVocabItem(vx: VocabExtraItem): VocabItem {
  return {
    id: vx.id,
    minnaLevel: 1,
    chapter: 0,
    category: 'main',
    japanese: vx.japanese,
    furigana: vx.furigana,
    meaning: vx.meaning,
    notes: vx.notes,
  };
}

interface VocabExtraDistractorIndex {
  adaptedAll: VocabItem[];
  byLevel: Map<JlptLevel, VocabItem[]>;
  byLevelAndPos: Map<string, VocabItem[]>;
  byLevelFilter: Map<'ALL' | JlptLevel, VocabExtraItem[]>;
}

interface KanjiIndex {
  byId: Map<string, KanjiItem>;
  byLevel: Map<KanjiLevel, KanjiItem[]>;
}

const vocabByIdCache = new WeakMap<VocabItem[], Map<string, VocabItem>>();
const vocabByLexClassCache = new WeakMap<
  VocabItem[],
  Map<VocabLexicalClass, VocabItem[]>
>();
const vocabExtraByIdCache = new WeakMap<
  VocabExtraItem[],
  Map<string, VocabExtraItem>
>();
const vocabExtraDistractorCache = new WeakMap<
  VocabExtraItem[],
  VocabExtraDistractorIndex
>();
const kanjiIndexCache = new WeakMap<KanjiItem[], KanjiIndex>();
const bunpoByIdCache = new WeakMap<BunpoItem[], Map<string, BunpoItem>>();

function getVocabByIdMap(vocab: VocabItem[]): Map<string, VocabItem> {
  let map = vocabByIdCache.get(vocab);
  if (!map) {
    map = new Map(vocab.map((v) => [v.id, v]));
    vocabByIdCache.set(vocab, map);
  }
  return map;
}

function getVocabByLexicalClassMap(
  vocab: VocabItem[],
): Map<VocabLexicalClass, VocabItem[]> {
  let map = vocabByLexClassCache.get(vocab);
  if (!map) {
    map = new Map<VocabLexicalClass, VocabItem[]>();
    for (const v of vocab) {
      const cls = getVocabLexicalClass(v);
      const list = map.get(cls);
      if (list) {
        list.push(v);
      } else {
        map.set(cls, [v]);
      }
    }
    vocabByLexClassCache.set(vocab, map);
  }
  return map;
}

function getVocabExtraByIdMap(
  vocabExtra: VocabExtraItem[],
): Map<string, VocabExtraItem> {
  let map = vocabExtraByIdCache.get(vocabExtra);
  if (!map) {
    map = new Map(vocabExtra.map((vx) => [vx.id, vx]));
    vocabExtraByIdCache.set(vocabExtra, map);
  }
  return map;
}

function lookupVocabExtraById(
  itemId: string,
  vocabExtra: VocabExtraItem[] | undefined,
): VocabExtraItem | undefined {
  const cachedHit = getCachedVocabExtraById(itemId);
  if (cachedHit) return cachedHit;
  if (!vocabExtra || vocabExtra.length === 0) return undefined;
  return getVocabExtraByIdMap(vocabExtra).get(itemId);
}

function getVocabExtraDistractorIndex(
  vocabExtra: VocabExtraItem[],
): VocabExtraDistractorIndex {
  let index = vocabExtraDistractorCache.get(vocabExtra);
  if (!index) {
    const adaptedAll: VocabItem[] = [];
    const byLevel = new Map<JlptLevel, VocabItem[]>();
    const byLevelAndPos = new Map<string, VocabItem[]>();
    const allUniqueExtra: VocabExtraItem[] = [];
    const byLevelExtra = new Map<JlptLevel, VocabExtraItem[]>();
    const seenPairs = new Set<string>();

    for (const vx of vocabExtra) {
      const pairKey = makeVocabPairKey(vx.japanese, vx.furigana);
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);

      allUniqueExtra.push(vx);
      const lvlRaw = byLevelExtra.get(vx.jlpt);
      if (lvlRaw) {
        lvlRaw.push(vx);
      } else {
        byLevelExtra.set(vx.jlpt, [vx]);
      }

      const adapted = adaptVocabExtraToVocabItem(vx);
      adaptedAll.push(adapted);

      const lvlList = byLevel.get(vx.jlpt);
      if (lvlList) {
        lvlList.push(adapted);
      } else {
        byLevel.set(vx.jlpt, [adapted]);
      }

      if (vx.pos) {
        const key = `${vx.jlpt}::${vx.pos}`;
        const posList = byLevelAndPos.get(key);
        if (posList) {
          posList.push(adapted);
        } else {
          byLevelAndPos.set(key, [adapted]);
        }
      }
    }

    const byLevelFilter = new Map<'ALL' | JlptLevel, VocabExtraItem[]>([
      ['ALL', allUniqueExtra],
    ]);
    for (const [lvl, list] of byLevelExtra) {
      byLevelFilter.set(lvl, list);
    }

    index = { adaptedAll, byLevel, byLevelAndPos, byLevelFilter };
    vocabExtraDistractorCache.set(vocabExtra, index);
  }
  return index;
}

function getKanjiIndex(kanji: KanjiItem[]): KanjiIndex {
  let index = kanjiIndexCache.get(kanji);
  if (!index) {
    const byId = new Map<string, KanjiItem>();
    const byLevel = new Map<KanjiLevel, KanjiItem[]>();
    for (const k of kanji) {
      byId.set(k.id, k);
      const list = byLevel.get(k.level);
      if (list) {
        list.push(k);
      } else {
        byLevel.set(k.level, [k]);
      }
    }
    index = { byId, byLevel };
    kanjiIndexCache.set(kanji, index);
  }
  return index;
}

function getBunpoByIdMap(bunpo: BunpoItem[]): Map<string, BunpoItem> {
  let map = bunpoByIdCache.get(bunpo);
  if (!map) {
    map = new Map(bunpo.map((b) => [b.id, b]));
    bunpoByIdCache.set(bunpo, map);
  }
  return map;
}

function resolveVocabEntryById(
  itemId: string,
  pool: LearningDataPool,
): { item: VocabItem; extraMeta?: VocabExtraMeta } | null {
  if (!isVocabExtraId(itemId)) {
    const minnaItem = getVocabByIdMap(pool.vocab).get(itemId);
    if (minnaItem) return { item: minnaItem };
  }

  const vx = lookupVocabExtraById(itemId, pool.vocabExtra);
  if (!vx) {
    if (isVocabExtraId(itemId)) {
      const customMinnaFallback = getVocabByIdMap(pool.vocab).get(itemId);
      if (customMinnaFallback) return { item: customMinnaFallback };
    }
    return null;
  }

  return {
    item: adaptVocabExtraToVocabItem(vx),
    extraMeta: { jlpt: vx.jlpt, pos: vx.pos },
  };
}

function filterUniqueWrongSrsItems(
  srsMap: SrsStoreMap,
  pool: LearningDataPool,
) {
  const vocabById = getVocabByIdMap(pool.vocab);
  const kanjiById = getKanjiIndex(pool.kanji).byId;
  const bunpoById = getBunpoByIdMap(pool.bunpo);
  const seenVocabPairs = new Set<string>();

  return getWrongSrsItems(srsMap).filter((item) => {
    if (item.itemType === 'vocab') {
      const vocab = isVocabExtraId(item.itemId)
        ? lookupVocabExtraById(item.itemId, pool.vocabExtra) ??
          vocabById.get(item.itemId)
        : vocabById.get(item.itemId) ??
          lookupVocabExtraById(item.itemId, pool.vocabExtra);
      if (!vocab) return false;
      const pairKey = makeVocabPairKey(vocab.japanese, vocab.furigana);
      if (seenVocabPairs.has(pairKey)) return false;
      seenVocabPairs.add(pairKey);
      return true;
    }
    if (item.itemType === 'kanji') return kanjiById.has(item.itemId);
    return bunpoById.has(item.itemId);
  });
}

function pickDistinctDistractors<T extends { id: string }>(
  target: T,
  pools: T[][],
  getMainText: (item: T) => string,
  getMeaning: (item: T) => string,
  count: number,
  extraReject?: (item: T) => boolean,
): T[] {
  const usedIds = new Set<string>([target.id]);
  const usedTexts = new Set<string>([getMainText(target).trim()]);
  const usedShortMeanings = new Set<string>([
    shortenIndonesianMeaning(getMeaning(target)).toLowerCase(),
  ]);
  const usedMeaningTokens = new Set<string>(
    normalizeMeaningTokens(getMeaning(target)),
  );
  const chosen: T[] = [];

  const tryAddCandidate = (candidate: T): boolean => {
    if (extraReject?.(candidate)) return false;
    const text = getMainText(candidate).trim();
    const shortMeaning = shortenIndonesianMeaning(
      getMeaning(candidate),
    ).toLowerCase();
    const candidateMeaningTokens = normalizeMeaningTokens(
      getMeaning(candidate),
    );
    if (
      usedIds.has(candidate.id) ||
      usedTexts.has(text) ||
      usedShortMeanings.has(shortMeaning) ||
      hasMeaningOverlap(usedMeaningTokens, candidateMeaningTokens)
    ) {
      return false;
    }
    usedIds.add(candidate.id);
    usedTexts.add(text);
    usedShortMeanings.add(shortMeaning);
    for (const token of candidateMeaningTokens) {
      usedMeaningTokens.add(token);
    }
    chosen.push(candidate);
    return true;
  };

  for (const candidatePool of pools) {
    if (chosen.length >= count) break;
    if (candidatePool.length > 64) {
      const maxProbes = Math.min(candidatePool.length, 48);
      for (let probe = 0; probe < maxProbes && chosen.length < count; probe++) {
        const idx = Math.floor(Math.random() * candidatePool.length);
        tryAddCandidate(candidatePool[idx]);
      }
      if (chosen.length >= count) break;
    }
    for (const candidate of shuffleArray(candidatePool)) {
      if (chosen.length >= count) break;
      tryAddCandidate(candidate);
    }
  }

  return chosen;
}

function buildSafeIndonesianVocabHint(
  target: VocabItem,
  shortMeaning: string,
  extraMeta?: VocabExtraMeta,
): string {
  const sourceTag = extraMeta
    ? `JLPT ${extraMeta.jlpt}`
    : `Bab ${target.chapter}`;
  const rawLexLabel =
    extraMeta?.pos ?? LEXICAL_CLASS_LABEL[getVocabLexicalClass(target)];
  const lexLabel =
    shortMeaning.length > 0 &&
    rawLexLabel.toLowerCase().includes(shortMeaning.toLowerCase())
      ? ''
      : rawLexLabel;
  const answerWords = shortMeaning
    .toLowerCase()
    .split(/[\s/,]+/)
    .filter((w) => w.length >= 3);
  const firstLetter = shortMeaning.replace(/^[~〜\s"]+/, '')[0];
  const letterClue =
    firstLetter && shortMeaning.length > 1
      ? `Diawali "${firstLetter}..."`
      : '';

  if (target.notes) {
    const cleanNote = target.notes
      .replace(/\([^)]*\)/g, '')
      .replace(/（[^）]*）/g, '')
      .split(/[.=]/)[0]
      .trim();
    const noteLower = cleanNote.toLowerCase();
    const leaksAnswer = answerWords.some((w) => noteLower.includes(w));
    if (
      cleanNote &&
      cleanNote.length >= 6 &&
      !JP_CHAR_RE.test(cleanNote) &&
      !leaksAnswer
    ) {
      return [sourceTag, cleanNote, letterClue]
        .filter(Boolean)
        .join(' • ');
    }
  }

  return [sourceTag, lexLabel, letterClue]
    .filter(Boolean)
    .join(' • ');
}

function buildSafeJapaneseVocabHint(
  target: VocabItem,
  extraMeta?: VocabExtraMeta,
): string {
  const baseReading = (target.furigana || target.japanese)
    .replace(/[〜～~…]/g, '')
    .replace(/（[^）]*）/g, '')
    .replace(/\([^)]*\)/g, '')
    .trim();
  const firstChar = baseReading[0] ?? target.japanese[0] ?? '';
  const lengthTip =
    baseReading.length > 1
      ? `Diawali "${firstChar}..." (${baseReading.length} huruf kana)`
      : baseReading.length === 1
        ? 'Terdiri dari 1 huruf kana'
        : '';
  const sourceTag = extraMeta
    ? `JLPT ${extraMeta.jlpt}`
    : `Bab ${target.chapter}`;
  const lexLabel =
    extraMeta?.pos ?? LEXICAL_CLASS_LABEL[getVocabLexicalClass(target)];
  return [lengthTip, lexLabel, sourceTag]
    .filter(Boolean)
    .join(' • ');
}

function buildVocabQuestion(
  target: VocabItem,
  chapterPool: VocabItem[],
  allVocab: VocabItem[],
  extraMeta?: VocabExtraMeta,
  preferredDistractorPools?: VocabItem[][],
): QuizQuestion {
  let distractorPools: VocabItem[][];
  if (preferredDistractorPools && preferredDistractorPools.length > 0) {
    distractorPools = [...preferredDistractorPools, chapterPool, allVocab];
  } else {
    const targetClass = getVocabLexicalClass(target);
    const sameClassAll =
      getVocabByLexicalClassMap(allVocab).get(targetClass) ?? [];
    if (chapterPool === allVocab) {
      distractorPools = [sameClassAll, allVocab];
    } else {
      const sameClassChapter = chapterPool.filter(
        (v) => getVocabLexicalClass(v) === targetClass,
      );
      distractorPools = [sameClassChapter, sameClassAll, chapterPool, allVocab];
    }
  }

  const distractors = pickDistinctDistractors(
    target,
    distractorPools,
    (v) => v.japanese,
    (v) => v.meaning,
    3,
  );

  const isJpToId = Math.random() < 0.55;
  const shortMeaning = shortenIndonesianMeaning(target.meaning);
  const promptMeaning = formatPromptMeaning(target.meaning);
  const subReading =
    target.furigana && target.furigana !== target.japanese
      ? target.furigana
      : undefined;

  const explanationParts = [
    `${target.japanese}${subReading ? ` (${subReading})` : ''} = ${target.meaning}.`,
    target.notes ?? '',
  ].filter(Boolean);

  const categoryLabel = extraMeta ? `Kotoba ${extraMeta.jlpt}` : 'Kotoba';
  const questionChapter = extraMeta ? undefined : target.chapter;

  if (isJpToId) {
    const options: QuizOption[] = shuffleArray([target, ...distractors]).map(
      (v) => ({
        id: v.id,
        mainText: shortenIndonesianMeaning(v.meaning),
      }),
    );

    return {
      id: `q-vocab-${target.id}-${Math.random().toString(36).slice(2, 7)}`,
      itemId: target.id,
      itemType: 'vocab',
      layout: 'vocab_jp_to_id',
      chapter: questionChapter,
      categoryLabel,
      promptTitle: 'Arti dari:',
      promptMain: target.japanese,
      promptReading: subReading,
      optionsAreJapanese: false,
      audioText: resolveSpeechText(target.furigana, target.japanese),
      options,
      correctOptionId: target.id,
      hint: buildSafeIndonesianVocabHint(target, shortMeaning, extraMeta),
      explanation: explanationParts.join(' '),
      correctLabel: shortMeaning,
      correctMeaning: target.meaning,
    };
  }

  const options: QuizOption[] = shuffleArray([target, ...distractors]).map(
    (v) => ({
      id: v.id,
      mainText: v.japanese,
      subText: v.furigana !== v.japanese ? v.furigana : undefined,
    }),
  );

  return {
    id: `q-vocab-${target.id}-${Math.random().toString(36).slice(2, 7)}`,
    itemId: target.id,
    itemType: 'vocab',
    layout: 'vocab_id_to_jp',
    chapter: questionChapter,
    categoryLabel,
    promptTitle: 'Pilih bahasa Jepang untuk:',
    promptMain: promptMeaning,
    optionsAreJapanese: true,
    audioText: resolveSpeechText(target.furigana, target.japanese),
    options,
    correctOptionId: target.id,
    hint: buildSafeJapaneseVocabHint(target, extraMeta),
    explanation: explanationParts.join(' '),
    correctLabel: target.japanese,
    correctReading: target.furigana,
    correctMeaning: target.meaning,
  };
}

function buildSafeKanjiHint(
  target: KanjiItem,
  hideMeaningTokens: boolean,
  hideCharacter: boolean,
): string {
  const shortMeaning = shortenIndonesianMeaning(target.meaning);
  const meaningWords = shortMeaning
    .toLowerCase()
    .split(/[\s/,]+/)
    .filter((w) => w.length >= 2);

  if (target.mnemonic) {
    let safeMnemonic = target.mnemonic;
    if (hideCharacter) {
      safeMnemonic = safeMnemonic.replaceAll(target.character, '□');
    }
    if (hideMeaningTokens) {
      for (const word of meaningWords) {
        const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        safeMnemonic = safeMnemonic.replace(
          new RegExp(`'[^']*${escaped}[^']*'|"[^"]*${escaped}[^"]*"`, 'gi'),
          '___',
        );
        safeMnemonic = safeMnemonic.replace(
          new RegExp(`(^|[^a-zA-Z0-9])${escaped}(?=$|[^a-zA-Z0-9])`, 'gi'),
          '$1___',
        );
      }
    }
    const lowerMnemonic = safeMnemonic.toLowerCase();
    const hasLeakedShortMeaning =
      shortMeaning.length > 0 &&
      lowerMnemonic.includes(shortMeaning.toLowerCase());
    const hasLeakedMeaningWord = meaningWords.some(
      (w) => w.length >= 3 && lowerMnemonic.includes(w),
    );
    if (
      !hideMeaningTokens ||
      (!hasLeakedShortMeaning && !hasLeakedMeaningWord)
    ) {
      if (!hideCharacter || !safeMnemonic.includes(target.character)) {
        return `Ingat: ${safeMnemonic}`;
      }
    }
  }

  const parts = [
    `Kanji ${target.level}`,
    target.chapter ? `Bab ${target.chapter}` : '',
    target.onyomi[0] ? `Onyomi: ${target.onyomi[0]}` : '',
  ].filter(Boolean);
  return parts.join(' • ');
}

function buildKanjiQuestion(
  target: KanjiItem,
  preferredPool: KanjiItem[],
  allKanji: KanjiItem[],
): QuizQuestion {
  const distractors = pickDistinctDistractors(
    target,
    [preferredPool, allKanji],
    (k) => k.character,
    (k) => k.meaning,
    3,
  );

  const isKanjiToId = Math.random() < 0.5;
  const firstEx = target.examples[0];
  const readingSummary = [
    target.kunyomi.length > 0 ? `Kun: ${target.kunyomi.join('・')}` : '',
    target.onyomi.length > 0 ? `On: ${target.onyomi.join('・')}` : '',
  ]
    .filter(Boolean)
    .join(' / ');

  const explanation = [
    `Kanji「${target.character}」= ${target.meaning}${
      readingSummary ? ` (${readingSummary})` : ''
    }.`,
    firstEx
      ? `Contoh: ${firstEx.word} (${firstEx.reading}) = ${firstEx.meaning}.`
      : '',
  ]
    .filter(Boolean)
    .join(' ');

  const audioText = firstEx
    ? resolveSpeechText(firstEx.reading, firstEx.word)
    : resolveSpeechText(
        target.kunyomi[0]?.replace(/[()（）]/g, '') ?? target.onyomi[0],
        target.character,
      );

  if (isKanjiToId) {
    const shortMeaning = shortenIndonesianMeaning(target.meaning);
    const options: QuizOption[] = shuffleArray([target, ...distractors]).map(
      (k) => ({
        id: k.id,
        mainText: shortenIndonesianMeaning(k.meaning),
      }),
    );

    return {
      id: `q-kanji-${target.id}-${Math.random().toString(36).slice(2, 7)}`,
      itemId: target.id,
      itemType: 'kanji',
      layout: 'kanji_to_id',
      chapter: target.chapter,
      categoryLabel: `Kanji ${target.level}`,
      promptTitle: 'Arti dari Kanji:',
      promptMain: target.character,
      promptReading: target.kunyomi[0] ?? target.onyomi[0],
      optionsAreJapanese: false,
      audioText,
      options,
      correctOptionId: target.id,
      hint: buildSafeKanjiHint(target, true, false),
      explanation,
      correctLabel: shortMeaning,
      correctMeaning: target.meaning,
    };
  }

  const options: QuizOption[] = shuffleArray([target, ...distractors]).map(
    (k) => ({
      id: k.id,
      mainText: k.character,
      subText: k.kunyomi[0] ?? k.onyomi[0],
    }),
  );

  return {
    id: `q-kanji-${target.id}-${Math.random().toString(36).slice(2, 7)}`,
    itemId: target.id,
    itemType: 'kanji',
    layout: 'id_to_kanji',
    chapter: target.chapter,
    categoryLabel: `Kanji ${target.level}`,
    promptTitle: 'Pilih Kanji untuk:',
    promptMain: shortenIndonesianMeaning(target.meaning),
    optionsAreJapanese: true,
    audioText,
    options,
    correctOptionId: target.id,
    hint: buildSafeKanjiHint(target, false, true),
    explanation,
    correctLabel: target.character,
    correctReading: target.kunyomi[0] ?? target.onyomi[0],
    correctMeaning: target.meaning,
  };
}

function sanitizeCustomBunpoPattern(pattern: string): string {
  return pattern
    .replace(/\([^)]*\)/g, '')
    .replace(/（[^）]*）/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

type BunpoQuestionCandidate =
  | { kind: 'curated'; target: BunpoItem; curated: BunpoQuizEntry }
  | { kind: 'custom'; target: BunpoItem };

/**
 * Expand chapter Bunpou patterns into every curated variant in bunpoQuiz.json,
 * falling back to 1 custom-item candidate when no curated entries exist.
 */
function collectBunpoQuestionCandidates(
  bunpoPool: BunpoItem[],
): BunpoQuestionCandidate[] {
  const candidates: BunpoQuestionCandidate[] = [];
  const seenBunpoIds = new Set<string>();

  for (const target of bunpoPool) {
    if (seenBunpoIds.has(target.id)) continue;
    seenBunpoIds.add(target.id);

    const variants = BUNPO_QUIZ_VARIANTS_MAP.get(target.id);
    if (variants && variants.length > 0) {
      for (const curated of variants) {
        candidates.push({ kind: 'curated', target, curated });
      }
    } else {
      candidates.push({ kind: 'custom', target });
    }
  }

  return candidates;
}

function buildCuratedBunpoQuestion(
  target: BunpoItem,
  curated: BunpoQuizEntry,
): QuizQuestion {
  const optPrefix = curated.id ?? target.id;
  const taggedOptions = [
    { id: `${optPrefix}-opt-0`, spec: curated.correct, isCorrect: true },
    ...curated.distractors.map((spec, idx) => ({
      id: `${optPrefix}-opt-${idx + 1}`,
      spec,
      isCorrect: false,
    })),
  ];
  const shuffled = shuffleArray(taggedOptions);
  const correctOpt = shuffled.find((o) => o.isCorrect)!;

  const fullSentenceNoSpace = `${curated.sentenceBefore}${curated.correct.text}${curated.sentenceAfter}`
    .replace(/\s+/g, '')
    .trim();
  const furiBefore = curated.furiganaBefore ?? curated.sentenceBefore;
  const furiAfter = curated.furiganaAfter ?? curated.sentenceAfter;
  const furiOpt = curated.correct.furigana ?? curated.correct.text;
  const fullFuriganaNoSpace = `${furiBefore}${furiOpt}${furiAfter}`
    .replace(/\s+/g, '')
    .trim();

  return {
    id: `q-bunpo-${optPrefix}-${Math.random().toString(36).slice(2, 7)}`,
    itemId: target.id,
    itemType: 'bunpo',
    layout: 'bunpo_cloze',
    chapter: target.chapter,
    categoryLabel: 'Bunpou',
    promptTitle: 'Pilih pola yang tepat:',
    promptMain: `${curated.sentenceBefore}(   )${curated.sentenceAfter}`,
    clozeBefore: curated.sentenceBefore,
    clozeAfter: curated.sentenceAfter,
    clozeFuriganaBefore: curated.furiganaBefore,
    clozeFuriganaAfter: curated.furiganaAfter,
    sentenceMeaning: curated.meaning,
    optionsAreJapanese: true,
    audioText: resolveSpeechText(fullFuriganaNoSpace, fullSentenceNoSpace),
    options: shuffled.map((o) => ({
      id: o.id,
      mainText: o.spec.text,
      subText:
        o.spec.furigana && o.spec.furigana !== o.spec.text
          ? o.spec.furigana
          : undefined,
    })),
    correctOptionId: correctOpt.id,
    hint: curated.hint,
    explanation: curated.explanation,
    correctLabel: curated.correct.text,
    correctReading: curated.correct.furigana,
    correctMeaning: curated.meaning,
  };
}

function buildCustomBunpoQuestion(
  target: BunpoItem,
  chapterPool: BunpoItem[],
  allBunpo: BunpoItem[],
): QuizQuestion {
  // Fallback for user-added custom Bunpo items not in bunpoQuiz.json
  const distractors = pickDistinctDistractors(
    target,
    [chapterPool, allBunpo],
    (b) => sanitizeCustomBunpoPattern(b.pattern),
    (b) => b.meaning,
    3,
  );
  const options: QuizOption[] = shuffleArray([target, ...distractors]).map(
    (b) => ({
      id: b.id,
      mainText: sanitizeCustomBunpoPattern(b.pattern),
      subText: b.examples[0]?.furigana,
    }),
  );
  const firstEx = target.examples[0];

  return {
    id: `q-bunpo-${target.id}-${Math.random().toString(36).slice(2, 7)}`,
    itemId: target.id,
    itemType: 'bunpo',
    layout: 'vocab_id_to_jp',
    chapter: target.chapter,
    categoryLabel: 'Bunpou',
    promptTitle: 'Pilih pola untuk:',
    promptMain: shortenIndonesianMeaning(target.meaning),
    optionsAreJapanese: true,
    audioText: firstEx
      ? resolveSpeechText(firstEx.furigana, firstEx.japanese)
      : undefined,
    options,
    correctOptionId: target.id,
    hint: `Bab ${target.chapter} • Pola tata bahasa`,
    explanation: target.explanation,
    correctLabel: sanitizeCustomBunpoPattern(target.pattern),
    correctReading: firstEx?.japanese,
    correctMeaning: target.meaning,
  };
}

function buildBunpoQuestionFromCandidate(
  candidate: BunpoQuestionCandidate,
  chapterPool: BunpoItem[],
  allBunpo: BunpoItem[],
): QuizQuestion {
  if (candidate.kind === 'curated') {
    return buildCuratedBunpoQuestion(candidate.target, candidate.curated);
  }
  return buildCustomBunpoQuestion(candidate.target, chapterPool, allBunpo);
}

function buildBunpoQuestion(
  target: BunpoItem,
  chapterPool: BunpoItem[],
  allBunpo: BunpoItem[],
): QuizQuestion {
  const variants = BUNPO_QUIZ_VARIANTS_MAP.get(target.id);
  const curated =
    variants && variants.length > 0
      ? variants[Math.floor(Math.random() * variants.length)]
      : undefined;
  if (curated) {
    return buildCuratedBunpoQuestion(target, curated);
  }
  return buildCustomBunpoQuestion(target, chapterPool, allBunpo);
}

export function buildQuestionForItem(
  itemId: string,
  itemType: SrsItemType,
  pool: LearningDataPool,
): QuizQuestion | null {
  if (itemType === 'vocab') {
    const resolved = resolveVocabEntryById(itemId, pool);
    if (!resolved) return null;
    if (resolved.extraMeta) {
      const extraSource = pool.vocabExtra ?? getCachedVocabExtra();
      if (extraSource && extraSource.length > 0) {
        const idx = getVocabExtraDistractorIndex(extraSource);
        const sameLevelPool =
          idx.byLevel.get(resolved.extraMeta.jlpt) ?? idx.adaptedAll;
        const samePosPool = resolved.extraMeta.pos
          ? idx.byLevelAndPos.get(
              `${resolved.extraMeta.jlpt}::${resolved.extraMeta.pos}`,
            )
          : undefined;
        const preferredPools: VocabItem[][] = [];
        if (samePosPool && samePosPool.length > 0) {
          preferredPools.push(samePosPool);
        }
        return buildVocabQuestion(
          resolved.item,
          sameLevelPool,
          pool.vocab,
          resolved.extraMeta,
          preferredPools.length > 0 ? preferredPools : undefined,
        );
      }
    }
    return buildVocabQuestion(
      resolved.item,
      pool.vocab,
      pool.vocab,
      resolved.extraMeta,
    );
  }
  if (itemType === 'kanji') {
    const kanjiIdx = getKanjiIndex(pool.kanji);
    const target = kanjiIdx.byId.get(itemId);
    if (!target) return null;
    const sameLevel = kanjiIdx.byLevel.get(target.level) ?? pool.kanji;
    return buildKanjiQuestion(target, sameLevel, pool.kanji);
  }
  const target = getBunpoByIdMap(pool.bunpo).get(itemId);
  if (!target) return null;
  return buildBunpoQuestion(target, pool.bunpo, pool.bunpo);
}

function filterVocabExtraByLevel(
  vocabExtra: VocabExtraItem[] | undefined,
  jlptFilter: 'ALL' | JlptLevel,
): VocabExtraItem[] {
  if (!vocabExtra || vocabExtra.length === 0) return [];
  return getVocabExtraDistractorIndex(vocabExtra).byLevelFilter.get(jlptFilter) ?? [];
}

export function getAvailableQuestionPoolSize(
  sourceMode: QuizSourceMode,
  chapters: number[],
  category: QuizCategory,
  srsMap: SrsStoreMap,
  pool: LearningDataPool,
  kanjiLevelFilter: 'ALL' | KanjiLevel = 'ALL',
  kotobaSource: KotobaQuizSource = 'minna',
  kotobaJlptFilter: 'ALL' | JlptLevel = 'ALL',
): number {
  if (sourceMode === 'wrong') {
    return filterUniqueWrongSrsItems(srsMap, pool).length;
  }

  if (category === 'kanji') {
    return pool.kanji.filter(
      (k) => kanjiLevelFilter === 'ALL' || k.level === kanjiLevelFilter,
    ).length;
  }

  if (category === 'kotoba' && kotobaSource === 'jlpt') {
    return filterVocabExtraByLevel(pool.vocabExtra, kotobaJlptFilter).length;
  }

  const chapterSet = new Set(chapters);
  const vocabInChapters = pool.vocab.filter((v) => chapterSet.has(v.chapter));
  const vocabUniqueCount = deduplicateVocabByPair(vocabInChapters).length;
  const kanjiCount = pool.kanji.filter(
    (k) => k.chapter !== undefined && chapterSet.has(k.chapter),
  ).length;
  const bunpoInChapters = pool.bunpo.filter((b) => chapterSet.has(b.chapter));
  const bunpoCount = collectBunpoQuestionCandidates(bunpoInChapters).length;

  switch (category) {
    case 'kotoba':
      return vocabUniqueCount;
    case 'bunpo':
      return bunpoCount;
    case 'mixed':
      return vocabUniqueCount + kanjiCount + bunpoCount;
  }
}

export function generateQuizQuestions(params: {
  sourceMode: QuizSourceMode;
  chapters: number[];
  category: QuizCategory;
  count: number;
  srsMap: SrsStoreMap;
  pool: LearningDataPool;
  kanjiLevelFilter?: 'ALL' | KanjiLevel;
  kotobaSource?: KotobaQuizSource;
  kotobaJlptFilter?: 'ALL' | JlptLevel;
}): QuizQuestion[] {
  const {
    sourceMode,
    chapters,
    category,
    count,
    srsMap,
    pool,
    kanjiLevelFilter = 'ALL',
    kotobaSource = 'minna',
    kotobaJlptFilter = 'ALL',
  } = params;

  const requested = Number.isFinite(count) ? Math.floor(count) : 0;
  if (requested <= 0) return [];
  const safeCount = Math.min(MAX_QUIZ_QUESTION_COUNT, requested);

  if (sourceMode === 'wrong') {
    const shuffledWrongItems = shuffleArray(
      filterUniqueWrongSrsItems(srsMap, pool),
    );
    const questions: QuizQuestion[] = [];
    for (const item of shuffledWrongItems) {
      if (questions.length >= safeCount) break;
      const q = buildQuestionForItem(item.itemId, item.itemType, pool);
      if (q) questions.push(q);
    }
    return questions;
  }

  if (category === 'kanji') {
    const filteredKanji =
      kanjiLevelFilter === 'ALL'
        ? pool.kanji
        : getKanjiIndex(pool.kanji).byLevel.get(kanjiLevelFilter) ?? [];
    return shuffleArray(filteredKanji)
      .slice(0, safeCount)
      .map((k) => buildKanjiQuestion(k, filteredKanji, pool.kanji));
  }

  if (category === 'kotoba' && kotobaSource === 'jlpt') {
    if (!pool.vocabExtra || pool.vocabExtra.length === 0) return [];
    const idx = getVocabExtraDistractorIndex(pool.vocabExtra);
    const filteredExtra = idx.byLevelFilter.get(kotobaJlptFilter) ?? [];
    if (filteredExtra.length === 0) return [];

    const fallbackLevelPool =
      kotobaJlptFilter === 'ALL'
        ? idx.adaptedAll
        : idx.byLevel.get(kotobaJlptFilter) ?? idx.adaptedAll;

    return shuffleArray(filteredExtra)
      .slice(0, safeCount)
      .map((vx) => {
        const sameLevelPool = idx.byLevel.get(vx.jlpt);
        const samePosPool = vx.pos
          ? idx.byLevelAndPos.get(`${vx.jlpt}::${vx.pos}`)
          : undefined;
        const preferredPools: VocabItem[][] = [];
        if (samePosPool && samePosPool.length > 0) {
          preferredPools.push(samePosPool);
        }
        if (sameLevelPool && sameLevelPool.length > 0) {
          preferredPools.push(sameLevelPool);
        }
        return buildVocabQuestion(
          adaptVocabExtraToVocabItem(vx),
          fallbackLevelPool,
          pool.vocab,
          { jlpt: vx.jlpt, pos: vx.pos },
          preferredPools.length > 0 ? preferredPools : undefined,
        );
      });
  }

  const chapterSet = new Set(chapters);
  const vocabPool = pool.vocab.filter((v) => chapterSet.has(v.chapter));
  const kanjiPool = pool.kanji.filter(
    (k) => k.chapter !== undefined && chapterSet.has(k.chapter),
  );
  const bunpoPool = pool.bunpo.filter((b) => chapterSet.has(b.chapter));
  const bunpoCandidates = collectBunpoQuestionCandidates(bunpoPool);

  if (category === 'kotoba') {
    const candidateVocab = deduplicateVocabByPair(shuffleArray(vocabPool));
    return candidateVocab
      .slice(0, safeCount)
      .map((v) => buildVocabQuestion(v, vocabPool, pool.vocab));
  }

  if (category === 'bunpo') {
    return shuffleArray(bunpoCandidates)
      .slice(0, safeCount)
      .map((candidate) =>
        buildBunpoQuestionFromCandidate(candidate, bunpoPool, pool.bunpo),
      );
  }

  // Stratified mixed mode: balance Vocab (~50%), Kanji (~25%), Bunpou (~25%)
  const dedupVocab = deduplicateVocabByPair(shuffleArray(vocabPool));
  const shuffledKanji = shuffleArray(kanjiPool);
  const shuffledBunpo = shuffleArray(bunpoCandidates);

  let bunpoTake =
    shuffledBunpo.length > 0 && safeCount >= 3
      ? Math.min(shuffledBunpo.length, Math.max(1, Math.round(safeCount * 0.25)))
      : 0;
  let kanjiTake =
    shuffledKanji.length > 0 && safeCount >= 2
      ? Math.min(shuffledKanji.length, Math.max(1, Math.round(safeCount * 0.25)))
      : 0;
  let vocabTake = Math.min(
    dedupVocab.length,
    Math.max(0, safeCount - bunpoTake - kanjiTake),
  );

  // Fill any remaining slots if a bucket was smaller than its quota
  let remaining = safeCount - (vocabTake + kanjiTake + bunpoTake);
  if (remaining > 0 && dedupVocab.length > vocabTake) {
    const add = Math.min(remaining, dedupVocab.length - vocabTake);
    vocabTake += add;
    remaining -= add;
  }
  if (remaining > 0 && shuffledBunpo.length > bunpoTake) {
    const add = Math.min(remaining, shuffledBunpo.length - bunpoTake);
    bunpoTake += add;
    remaining -= add;
  }
  if (remaining > 0 && shuffledKanji.length > kanjiTake) {
    const add = Math.min(remaining, shuffledKanji.length - kanjiTake);
    kanjiTake += add;
  }

  const generated: QuizQuestion[] = [
    ...dedupVocab
      .slice(0, vocabTake)
      .map((v) => buildVocabQuestion(v, vocabPool, pool.vocab)),
    ...shuffledKanji
      .slice(0, kanjiTake)
      .map((k) => buildKanjiQuestion(k, kanjiPool, pool.kanji)),
    ...shuffledBunpo
      .slice(0, bunpoTake)
      .map((candidate) =>
        buildBunpoQuestionFromCandidate(candidate, bunpoPool, pool.bunpo),
      ),
  ];

  return shuffleArray(generated).slice(0, safeCount);
}

export interface TypingQuizQuestion {
  id: string;
  mode: 'typing' | 'dictation';
  itemId: string;
  itemType: 'vocab';
  chapter?: number;
  categoryLabel: string;
  japanese: string;
  furigana: string;
  meaning: string;
  shortMeaning: string;
  notes?: string;
  audioText: string;
  hint: string;
  isVerb?: boolean;
  acceptedExtraAnswers?: string[];
}

function getVocabTypingHint(
  target: VocabItem,
  extraMeta?: VocabExtraMeta,
): string {
  const baseReading = (target.furigana || target.japanese)
    .replace(/[〜～~…]/g, '')
    .replace(/（[^）]*）/g, '')
    .replace(/\([^)]*\)/g, '')
    .trim();
  const firstChar = baseReading[0] ?? target.japanese[0] ?? '';
  const lengthTip =
    baseReading.length > 1
      ? `Diawali "${firstChar}..." (${baseReading.length} huruf kana)`
      : baseReading.length === 1
        ? 'Terdiri dari 1 huruf kana'
        : '';
  const lexLabel =
    extraMeta?.pos ?? LEXICAL_CLASS_LABEL[getVocabLexicalClass(target)];
  return [lengthTip, lexLabel].filter(Boolean).join(' • ');
}

function buildSafeDictationHint(target: VocabItem, shortMeaning: string): string {
  if (!target.notes) return `Arti: "${shortMeaning}"`;
  const leaksWord =
    target.notes.includes(target.japanese) ||
    (target.furigana && target.notes.includes(target.furigana));
  if (!leaksWord) {
    return `Arti: "${shortMeaning}" • ${target.notes}`;
  }
  const cleanNote = target.notes
    .replace(/\([^)]*\)/g, '')
    .replace(/（[^）]*）/g, '')
    .trim();
  const stillLeaks =
    cleanNote.includes(target.japanese) ||
    (target.furigana && cleanNote.includes(target.furigana));
  return !stillLeaks && cleanNote.length >= 4
    ? `Arti: "${shortMeaning}" • ${cleanNote}`
    : `Arti: "${shortMeaning}"`;
}

function buildTypingQuestion(
  target: VocabItem,
  mode: 'typing' | 'dictation',
  extraMeta?: VocabExtraMeta,
): TypingQuizQuestion {
  const audioText = resolveSpeechText(target.furigana, target.japanese);
  const shortMeaning = formatPromptMeaning(target.meaning);
  const hint =
    mode === 'typing'
      ? getVocabTypingHint(target, extraMeta)
      : buildSafeDictationHint(target, shortMeaning);

  const matchedVerb =
    VERB_BY_ID.get(target.id) ??
    VERB_BY_PAIR.get(makeVocabPairKey(target.japanese, target.furigana));

  let acceptedExtraAnswers: string[] | undefined;
  if (mode === 'typing' && matchedVerb) {
    const jisho = conjugateVerb(matchedVerb, 'jisho');
    acceptedExtraAnswers = Array.from(
      new Set([jisho.japanese, jisho.furigana]),
    );
  }

  return {
    id: `q-${mode}-${target.id}-${Math.random().toString(36).slice(2, 7)}`,
    mode,
    itemId: target.id,
    itemType: 'vocab',
    chapter: extraMeta ? undefined : target.chapter,
    categoryLabel: extraMeta ? `Kotoba ${extraMeta.jlpt}` : 'Kotoba',
    japanese: target.japanese,
    furigana: target.furigana,
    meaning: target.meaning,
    shortMeaning,
    notes: target.notes,
    audioText,
    hint,
    ...(matchedVerb ? { isVerb: true } : {}),
    ...(acceptedExtraAnswers ? { acceptedExtraAnswers } : {}),
  };
}

interface TypingCandidate {
  item: VocabItem;
  extraMeta?: VocabExtraMeta;
}

function filterTypingWrongVocab(
  srsMap: SrsStoreMap,
  pool: LearningDataPool,
): TypingCandidate[] {
  const seenPairs = new Set<string>();
  const result: TypingCandidate[] = [];

  for (const item of getWrongSrsItems(srsMap)) {
    if (item.itemType !== 'vocab') continue;
    const resolved = resolveVocabEntryById(item.itemId, pool);
    if (!resolved) continue;
    const pairKey = makeVocabPairKey(
      resolved.item.japanese,
      resolved.item.furigana,
    );
    if (seenPairs.has(pairKey)) continue;
    seenPairs.add(pairKey);
    result.push(resolved);
  }
  return result;
}

function filterChapterTypingVocab(
  chapters: number[],
  pool: LearningDataPool,
): VocabItem[] {
  const chapterSet = new Set(chapters);
  const filtered = pool.vocab.filter((v) => chapterSet.has(v.chapter));
  return deduplicateVocabByPair(filtered);
}

export function getAvailableTypingPoolSize(
  sourceMode: QuizSourceMode,
  chapters: number[],
  srsMap: SrsStoreMap,
  pool: LearningDataPool,
  kotobaSource: KotobaQuizSource = 'minna',
  kotobaJlptFilter: 'ALL' | JlptLevel = 'ALL',
): number {
  if (sourceMode === 'wrong') {
    return filterTypingWrongVocab(srsMap, pool).length;
  }
  if (kotobaSource === 'jlpt') {
    return filterVocabExtraByLevel(pool.vocabExtra, kotobaJlptFilter).length;
  }
  return filterChapterTypingVocab(chapters, pool).length;
}

export function buildTypingQuestionForItem(
  itemId: string,
  mode: 'typing' | 'dictation',
  pool: LearningDataPool,
): TypingQuizQuestion | null {
  const resolved = resolveVocabEntryById(itemId, pool);
  if (!resolved) return null;
  return buildTypingQuestion(resolved.item, mode, resolved.extraMeta);
}

export function generateTypingQuizQuestions(params: {
  mode: 'typing' | 'dictation';
  sourceMode: QuizSourceMode;
  chapters: number[];
  count: number;
  srsMap: SrsStoreMap;
  pool: LearningDataPool;
  kotobaSource?: KotobaQuizSource;
  kotobaJlptFilter?: 'ALL' | JlptLevel;
}): TypingQuizQuestion[] {
  const {
    mode,
    sourceMode,
    chapters,
    count,
    srsMap,
    pool,
    kotobaSource = 'minna',
    kotobaJlptFilter = 'ALL',
  } = params;

  const requested = Number.isFinite(count) ? Math.floor(count) : 0;
  if (requested <= 0) return [];
  const safeCount = Math.min(MAX_QUIZ_QUESTION_COUNT, requested);

  if (sourceMode === 'wrong') {
    return shuffleArray(filterTypingWrongVocab(srsMap, pool))
      .slice(0, safeCount)
      .map((cand) => buildTypingQuestion(cand.item, mode, cand.extraMeta));
  }

  if (kotobaSource === 'jlpt') {
    const candidates = filterVocabExtraByLevel(
      pool.vocabExtra,
      kotobaJlptFilter,
    );
    return shuffleArray(candidates)
      .slice(0, safeCount)
      .map((vx) =>
        buildTypingQuestion(adaptVocabExtraToVocabItem(vx), mode, {
          jlpt: vx.jlpt,
          pos: vx.pos,
        }),
      );
  }

  const candidates = filterChapterTypingVocab(chapters, pool);

  return shuffleArray(candidates)
    .slice(0, safeCount)
    .map((vocab) => buildTypingQuestion(vocab, mode));
}
