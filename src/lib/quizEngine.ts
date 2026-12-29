import {
  WordItem,
  PracticeLog,
  QuizItem,
  LetterHintClozeQuiz,
  WordBankClozeQuiz,
  MultipleChoiceClozeQuiz,
  WordWeightStatus,
  UserSettings,
  SentenceComplexity,
} from '@/types/vocu';

export interface WordPriorityAnalysis {
  word: WordItem;
  status: WordWeightStatus;
  priorityTier: 1 | 2 | 3 | 4;
  statusLabel: string;
  reasonText: string;
}

function inScope(p: { setId: string; setIds?: Set<string> }, id: string): boolean {
  if (p.setId === 'all') return true;
  return p.setIds ? p.setIds.has(id) : id === p.setId;
}

/** 依答案單字分組後輪流穿插（round-robin），避免相同答案的題目連續出現。 */
function spreadByTargetTerm<T extends { targetTerm?: string }>(items: T[]): T[] {
  if (items.length <= 2) return items;
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = String(item.targetTerm || '').trim().toLowerCase() || `__${Math.random()}`;
    const list = groups.get(key);
    if (list) list.push(item);
    else groups.set(key, [item]);
  }
  const buckets = Array.from(groups.values());
  // 每組內部先洗牌，再依數量由多到少（同數量隨機）輪流抽題
  for (const b of buckets) b.sort(() => Math.random() - 0.5);
  buckets.sort((a, b) => b.length - a.length || Math.random() - 0.5);

  const result: T[] = [];
  const maxLen = buckets[0]?.length || 0;
  for (let round = 0; round < maxLen; round++) {
    const layer: T[] = [];
    for (const b of buckets) {
      if (round < b.length) layer.push(b[round]);
    }
    layer.sort(() => Math.random() - 0.5);
    result.push(...layer);
  }
  return result;
}

export function analyzeWordPriority(
  word: WordItem,
  _logs?: PracticeLog[],
  _cooldownThreshold?: number
): WordPriorityAnalysis {
  return {
    word,
    status: 'untested',
    priorityTier: 1,
    statusLabel: '尚未測驗',
    reasonText: '',
  };
}

export function formatRelativeTime(isoString: string): string {
  const diffMs = Date.now() - new Date(isoString).getTime();
  const diffMins = Math.max(1, Math.floor(diffMs / (1000 * 60)));
  if (diffMins < 60) return `${diffMins} 分鐘前`;
  const diffHours = Math.floor(diffMins / 60);
  if (diffHours < 24) return `${diffHours} 小時前`;
  const diffDays = Math.floor(diffHours / 24);
  return `${diffDays} 天前`;
}

/**
 * 取得單句題的句子複雜度：優先使用題目上的 complexity 標記；
 * 舊題目沒有標記時，依去除 {{BLANK}} 後的英文字數推估（<= 14 字為 simple，否則 complex）。
 * 後端 MCP 儲存題目時也使用此函式補上標記。
 */
export function getSentenceComplexity(q: {
  complexity?: SentenceComplexity;
  sentence?: string;
}): SentenceComplexity {
  if (q.complexity === 'simple' || q.complexity === 'complex') return q.complexity;
  const words = String(q.sentence || '')
    .replace(/\{\{BLANK\}\}/g, 'x')
    .split(/\s+/)
    .filter(Boolean);
  return words.length <= 14 ? 'simple' : 'complex';
}

function matchesComplexity(
  q: { complexity?: SentenceComplexity; sentence?: string },
  filter: 'all' | SentenceComplexity
): boolean {
  return filter === 'all' || getSentenceComplexity(q) === filter;
}

function isCleanSingleSentence(s: string | undefined): boolean {
  const str = String(s || '');
  if (!str.trim()) return false;
  if (/\[文意選填/.test(str)) return false;
  if (/banked\s+cloze/i.test(str)) return false;
  if (/__\d+__/.test(str)) return false;
  if (/\(1\)\s*______/.test(str)) return false;
  return true;
}

/**
 * 全隨機組出「文意字彙 (Letter Hint Cloze)」測驗場次（僅排除已答對封存的題目）
 */
export function buildLetterHintQuizSession(params: {
  setId: string;
  setIds?: Set<string>;
  words: WordItem[];
  logs: PracticeLog[];
  quizBank: QuizItem[];
  settings: UserSettings;
  questionCount?: number;
  complexity?: 'all' | SentenceComplexity;
}): {
  questions: LetterHintClozeQuiz[];
  selectionSummary: {
    weaknessCount: number;
    newCount: number;
    reviewCount: number;
    skippedCooldownCount: number;
    excludedDuplicateHashes: number;
  };
} {
  const { setId, words, quizBank, settings, questionCount = 9999, complexity = 'all' } = params;
  const retiredHashes = new Set(
    Object.entries(settings.questionRatings || {})
      .filter(([, score]) => score >= 4)
      .map(([hash]) => hash)
  );

  const setWords = setId === 'all' ? words : words.filter((w) => inScope(params, w.setId));
  const setWordIds = new Set(setWords.map((w) => w.id));
  const setWordTerms = new Set(setWords.map((w) => String(w.term || '').trim().toLowerCase()));

  const isSingleWordTerm = (term?: string, pos?: string) => {
    const t = String(term || '').trim();
    if (!t) return false;
    if (/\s/.test(t) || /[\/()]/.test(t)) return false;
    if (String(pos || '').toLowerCase().includes('phr')) return false;
    return true;
  };

  const candidates = quizBank.filter(
    (q): q is LetterHintClozeQuiz =>
      q.type === 'letter_hint_cloze' &&
      inScope(params, q.setId) &&
      !retiredHashes.has(q.questionHash) &&
      isCleanSingleSentence(q.sentence) &&
      matchesComplexity(q, complexity) &&
      isSingleWordTerm(q.targetTerm, q.pos)
  );

  const shuffled = [...candidates].sort(() => Math.random() - 0.5).slice(0, questionCount);

  return {
    questions: shuffled,
    selectionSummary: {
      weaknessCount: 0,
      newCount: shuffled.length,
      reviewCount: 0,
      skippedCooldownCount: 0,
      excludedDuplicateHashes: retiredHashes.size,
    },
  };
}

/**
 * 全隨機組出「文意選填 (Word Bank Cloze - 10 格短文)」測驗場次
 */
export function buildWordBankQuizSession(params: {
  setId: string;
  setIds?: Set<string>;
  words: WordItem[];
  logs: PracticeLog[];
  quizBank: QuizItem[];
  settings: UserSettings;
}): {
  quiz: WordBankClozeQuiz | null;
  unavailableReason?: string;
  selectionSummary: {
    weaknessCount: number;
    newCount: number;
    reviewCount: number;
    skippedCooldownCount: number;
    isFreshPassage: boolean;
  };
} {
  const { setId, logs, quizBank, settings } = params;
  const retiredHashes = Object.entries(settings.questionRatings || {})
    .filter(([, score]) => score >= 4)
    .map(([hash]) => hash);
  const answeredHashes = new Set([...logs.map((l) => l.questionHash), ...retiredHashes]);

  const availablePassages = quizBank.filter(
    (q): q is WordBankClozeQuiz =>
      q.type === 'word_bank_cloze' &&
      inScope(params, q.setId) &&
      !answeredHashes.has(q.questionHash)
  );

  if (availablePassages.length > 0) {
    const picked = availablePassages[Math.floor(Math.random() * availablePassages.length)];
    const letters = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'];
    const answerByWordId = new Map(picked.answers.map((a) => [a.wordId, a.blankNumber]));
    const shuffledRawOptions = [...picked.options].sort(() => Math.random() - 0.5);
    const shuffledOptions = shuffledRawOptions.map((opt, idx) => ({
      ...opt,
      letter: letters[idx],
      correctBlankIndex: opt.correctBlankIndex ?? answerByWordId.get(opt.wordId),
    }));

    const newLetterByWordId = new Map(shuffledOptions.map((o) => [o.wordId, o.letter]));
    const newLetterByTerm = new Map(
      shuffledOptions.map((o) => [String(o.term || '').trim().toLowerCase(), o.letter])
    );

    const updatedAnswers = picked.answers.map((ans) => ({
      ...ans,
      optionLetter:
        newLetterByWordId.get(ans.wordId) ||
        newLetterByTerm.get(String(ans.term || '').trim().toLowerCase()) ||
        ans.optionLetter,
    }));

    return {
      quiz: {
        ...picked,
        options: shuffledOptions,
        answers: updatedAnswers,
      },
      selectionSummary: {
        weaknessCount: 0,
        newCount: 10,
        reviewCount: 0,
        skippedCooldownCount: 0,
        isFreshPassage: true,
      },
    };
  }

  return {
    quiz: null,
    unavailableReason:
      '此單字集目前沒有尚未作答的專屬 10 格「文意選填」短文。請先請 AI 助理透過 MCP 生成專屬短文，或切換為「文意字彙／單句克漏字」測驗！',
    selectionSummary: {
      weaknessCount: 0,
      newCount: 0,
      reviewCount: 0,
      skippedCooldownCount: 0,
      isFreshPassage: false,
    },
  };
}

/**
 * 全隨機組出「單句克漏字 (四選一 Multiple Choice Cloze)」測驗場次（僅排除已答對封存的題目）
 */
export function buildMultipleChoiceQuizSession(params: {
  setId: string;
  setIds?: Set<string>;
  words: WordItem[];
  logs: PracticeLog[];
  quizBank: QuizItem[];
  settings: UserSettings;
  questionCount?: number;
  complexity?: 'all' | SentenceComplexity;
}): {
  questions: MultipleChoiceClozeQuiz[];
  selectionSummary: {
    weaknessCount: number;
    newCount: number;
    reviewCount: number;
    skippedCooldownCount: number;
    excludedDuplicateHashes: number;
  };
} {
  const { setId, words, quizBank, settings, questionCount = 9999, complexity = 'all' } = params;
  const retiredHashes = new Set(
    Object.entries(settings.questionRatings || {})
      .filter(([, score]) => score >= 4)
      .map(([hash]) => hash)
  );

  const setWords = setId === 'all' ? words : words.filter((w) => inScope(params, w.setId));
  const wordById = new Map(words.map((w) => [w.id, w]));
  const wordByTerm = new Map(words.map((w) => [String(w.term || '').trim().toLowerCase(), w]));
  const LABELS: Array<'A' | 'B' | 'C' | 'D'> = ['A', 'B', 'C', 'D'];
  const shuffleArr = <T,>(arr: T[]) => {
    const copy = [...arr];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  };

  const hasDictPlaceholder = (s: string) =>
    /\b(?:sb|sth|sb's|one's|someone|something)\b/i.test(s) ||
    /[~/()\[\]…=]/.test(s) ||
    /\.{2,}/.test(s);

  const normalizePosTags = (rawPos?: string): string[] => {
    if (!rawPos) return [];
    const seenTags = new Set<string>();
    const parts = rawPos
      .toLowerCase()
      .split(/[,/;、\s]+/)
      .map((p) => p.replace(/\.+$/g, '').trim())
      .filter(Boolean);
    for (const p of parts) {
      if (p === 'n' || p === 'noun' || p === 'cn' || p === 'un') seenTags.add('n');
      else if (p === 'v' || p === 'vt' || p === 'vi' || p === 'verb' || p === 'aux') seenTags.add('v');
      else if (p === 'a' || p === 'adj' || p === 'adjective') seenTags.add('adj');
      else if (p === 'adv' || p === 'ad' || p === 'adverb') seenTags.add('adv');
      else if (p === 'prep' || p === 'preposition') seenTags.add('prep');
      else if (p === 'conj' || p === 'conjunction') seenTags.add('conj');
      else if (p === 'pron' || p === 'pronoun') seenTags.add('pron');
      else if (p === 'phr' || p === 'phrase' || p === 'idiom') seenTags.add('phr');
      else seenTags.add(p);
    }
    return Array.from(seenTags);
  };

  // Pre-index valid distractor candidates once instead of rescanning & sorting for every question
  interface DistractorEntry {
    term: string;
    key: string;
    setId: string;
    isSingle: boolean;
    posTags: string[];
  }
  const allSingle: DistractorEntry[] = [];
  const allAny: DistractorEntry[] = [];
  const singleBySet = new Map<string, DistractorEntry[]>();
  const anyBySet = new Map<string, DistractorEntry[]>();
  const singleByPos = new Map<string, DistractorEntry[]>();
  const anyByPos = new Map<string, DistractorEntry[]>();
  const singleBySetPos = new Map<string, DistractorEntry[]>();
  const anyBySetPos = new Map<string, DistractorEntry[]>();

  const pushToMap = (map: Map<string, DistractorEntry[]>, key: string, entry: DistractorEntry) => {
    let arr = map.get(key);
    if (!arr) {
      arr = [];
      map.set(key, arr);
    }
    arr.push(entry);
  };

  for (const w of words) {
    const term = String(w.term || '').trim();
    if (
      !term ||
      hasDictPlaceholder(term) ||
      /[\u4e00-\u9fff+=<>→]|\bp\.p\./i.test(term)
    ) {
      continue;
    }
    const isSingle = !/\s/.test(term);
    const posTags = normalizePosTags(w.pos);
    const entry: DistractorEntry = { term, key: term.toLowerCase(), setId: w.setId, isSingle, posTags };
    allAny.push(entry);
    pushToMap(anyBySet, entry.setId, entry);
    if (isSingle) {
      allSingle.push(entry);
      pushToMap(singleBySet, entry.setId, entry);
    }
    for (const tag of posTags) {
      pushToMap(anyByPos, tag, entry);
      pushToMap(anyBySetPos, `${entry.setId}|${tag}`, entry);
      if (isSingle) {
        pushToMap(singleByPos, tag, entry);
        pushToMap(singleBySetPos, `${entry.setId}|${tag}`, entry);
      }
    }
  }

  const pickFromPool = (pool: DistractorEntry[] | undefined, seen: Set<string>, out: string[]) => {
    if (!pool || pool.length === 0 || out.length >= 3) return;
    const len = pool.length;
    if (len <= 12) {
      const start = Math.floor(Math.random() * len);
      for (let i = 0; i < len && out.length < 3; i++) {
        const entry = pool[(start + i) % len];
        if (!seen.has(entry.key)) {
          seen.add(entry.key);
          out.push(entry.term);
        }
      }
      return;
    }
    // Fast random probing for larger pools
    const maxTries = 24;
    for (let i = 0; i < maxTries && out.length < 3; i++) {
      const entry = pool[Math.floor(Math.random() * len)];
      if (!seen.has(entry.key)) {
        seen.add(entry.key);
        out.push(entry.term);
      }
    }
    if (out.length < 3) {
      const start = Math.floor(Math.random() * len);
      for (let i = 0; i < len && out.length < 3; i++) {
        const entry = pool[(start + i) % len];
        if (!seen.has(entry.key)) {
          seen.add(entry.key);
          out.push(entry.term);
        }
      }
    }
  };

  const buildDynamicOptions = (q: MultipleChoiceClozeQuiz): MultipleChoiceClozeQuiz | null => {
    const answerTerm = String(q.targetTerm || '').trim();
    if (!answerTerm) return null;
    const answerKey = answerTerm.toLowerCase();
    const targetWord =
      (q.wordId ? wordById.get(q.wordId) : undefined) ||
      wordByTerm.get(answerKey);

    const isSingle = !/\s/.test(answerTerm);
    const targetTags = normalizePosTags(targetWord?.pos);
    const seen = new Set<string>([answerKey]);
    const distractors: string[] = [];

    const bySetPosMap = isSingle ? singleBySetPos : anyBySetPos;
    const byPosMap = isSingle ? singleByPos : anyByPos;
    const bySetMap = isSingle ? singleBySet : anyBySet;
    const fallbackAll = isSingle ? allSingle : allAny;

    // 1. Same set + same POS
    for (const tag of targetTags) {
      pickFromPool(bySetPosMap.get(`${q.setId}|${tag}`), seen, distractors);
      if (distractors.length >= 3) break;
    }
    // 2. Global + same POS
    if (distractors.length < 3) {
      for (const tag of targetTags) {
        pickFromPool(byPosMap.get(tag), seen, distractors);
        if (distractors.length >= 3) break;
      }
    }
    // 3. Same set fallback
    if (distractors.length < 3) {
      pickFromPool(bySetMap.get(q.setId), seen, distractors);
    }
    // 4. Global fallback
    if (distractors.length < 3) {
      pickFromPool(fallbackAll, seen, distractors);
    }

    if (distractors.length < 3) {
      const hasStored =
        Array.isArray(q.options) &&
        q.options.length === 4 &&
        q.options.every((o) => o && typeof o.term === 'string' && o.term.trim() !== '' && o.term.trim() !== '.');
      return hasStored ? q : null;
    }

    const mixed = shuffleArr([answerTerm, ...distractors]);
    const options = mixed.map((term, idx) => ({ label: LABELS[idx], term }));
    const correctIdx = mixed.findIndex((t) => t.toLowerCase() === answerKey);
    const correctLabel = LABELS[correctIdx >= 0 ? correctIdx : 0];

    return {
      ...q,
      options,
      correctLabel,
    };
  };

  const candidates = quizBank.filter(
    (q): q is MultipleChoiceClozeQuiz =>
      q.type === 'multiple_choice_cloze' &&
      Boolean(q.targetTerm && String(q.targetTerm).trim()) &&
      inScope(params, q.setId) &&
      !retiredHashes.has(q.questionHash) &&
      isCleanSingleSentence(q.sentence) &&
      matchesComplexity(q, complexity)
  );

  const shuffled = spreadByTargetTerm(candidates)
    .map(buildDynamicOptions)
    .filter((q): q is MultipleChoiceClozeQuiz => q !== null)
    .slice(0, questionCount);

  return {
    questions: shuffled,
    selectionSummary: {
      weaknessCount: 0,
      newCount: shuffled.length,
      reviewCount: 0,
      skippedCooldownCount: 0,
      excludedDuplicateHashes: retiredHashes.size,
    },
  };
}
