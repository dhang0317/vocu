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
  words: WordItem[];
  logs: PracticeLog[];
  quizBank: QuizItem[];
  settings: UserSettings;
  questionCount?: number;
  onlyWrongWords?: boolean;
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

  const setWords = setId === 'all' ? words : words.filter((w) => w.setId === setId);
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
      (setId === 'all' || q.setId === setId) &&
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
  words: WordItem[];
  logs: PracticeLog[];
  quizBank: QuizItem[];
  settings: UserSettings;
  onlyWrongWords?: boolean;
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
      (setId === 'all' || q.setId === setId) &&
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
  words: WordItem[];
  logs: PracticeLog[];
  quizBank: QuizItem[];
  settings: UserSettings;
  questionCount?: number;
  onlyWrongWords?: boolean;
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

  const setWords = setId === 'all' ? words : words.filter((w) => w.setId === setId);
  const wordById = new Map(words.map((w) => [w.id, w]));
  const wordByTerm = new Map(words.map((w) => [String(w.term || '').trim().toLowerCase(), w]));
  const LABELS: Array<'A' | 'B' | 'C' | 'D'> = ['A', 'B', 'C', 'D'];
  const shuffleArr = <T,>(arr: T[]) => [...arr].sort(() => Math.random() - 0.5);

  const buildDynamicOptions = (q: MultipleChoiceClozeQuiz): MultipleChoiceClozeQuiz | null => {
    const answerTerm = String(q.targetTerm || '').trim();
    if (!answerTerm) return null;
    const answerKey = answerTerm.toLowerCase();
    const targetWord =
      (q.wordId ? wordById.get(q.wordId) : undefined) ||
      setWords.find((w) => String(w.term || '').trim().toLowerCase() === answerKey) ||
      wordByTerm.get(answerKey);

    const isSingleWordAnswer = !/\s/.test(answerTerm);
    const hasDictPlaceholder = (s: string) =>
      /\b(?:sb|sth|sb's|one's|someone|something)\b/i.test(s) ||
      /[~/()\[\]…=]/.test(s) ||
      /\.{2,}/.test(s);
    const isValidClozeDistractor = (rawTerm: string) => {
      const t = rawTerm.trim();
      if (!t || t.toLowerCase() === answerKey) return false;
      if (hasDictPlaceholder(t)) return false;
      if (isSingleWordAnswer && /\s/.test(t)) return false;
      return true;
    };

    const normalizePosTags = (rawPos?: string): Set<string> => {
      const tags = new Set<string>();
      if (!rawPos) return tags;
      const parts = rawPos.toLowerCase().split(/[,/;、\s]+/).map((p) => p.replace(/\.+$/g, '').trim()).filter(Boolean);
      for (const p of parts) {
        if (p === 'n' || p === 'noun' || p === 'cn' || p === 'un') tags.add('n');
        else if (p === 'v' || p === 'vt' || p === 'vi' || p === 'verb' || p === 'aux') tags.add('v');
        else if (p === 'a' || p === 'adj' || p === 'adjective') tags.add('adj');
        else if (p === 'adv' || p === 'ad' || p === 'adverb') tags.add('adv');
        else if (p === 'prep' || p === 'preposition') tags.add('prep');
        else if (p === 'conj' || p === 'conjunction') tags.add('conj');
        else if (p === 'pron' || p === 'pronoun') tags.add('pron');
        else if (p === 'phr' || p === 'phrase' || p === 'idiom') tags.add('phr');
        else tags.add(p);
      }
      return tags;
    };
    const targetPosTags = normalizePosTags(targetWord?.pos);
    const hasMatchingPos = (rawPos?: string) => {
      if (targetPosTags.size === 0) return false;
      const candidateTags = normalizePosTags(rawPos);
      for (const tag of candidateTags) {
        if (targetPosTags.has(tag)) return true;
      }
      return false;
    };

    const sameSetPool = words.filter(
      (w) => w.setId === q.setId && isValidClozeDistractor(String(w.term || ''))
    );
    const fallbackPool = words.filter((w) =>
      isValidClozeDistractor(String(w.term || ''))
    );
    const sameSetSamePosPool = targetPosTags.size > 0
      ? sameSetPool.filter((w) => hasMatchingPos(w.pos))
      : [];
    const globalSamePosPool = targetPosTags.size > 0
      ? fallbackPool.filter((w) => w.setId !== q.setId && hasMatchingPos(w.pos))
      : [];

    const ordered = [
      ...shuffleArr(sameSetSamePosPool),
      ...shuffleArr(globalSamePosPool),
      ...shuffleArr(sameSetPool),
      ...shuffleArr(fallbackPool),
    ];
    const seen = new Set<string>([answerKey]);
    const distractors: string[] = [];
    for (const w of ordered) {
      const t = String(w.term || '').trim();
      const k = t.toLowerCase();
      if (!t || seen.has(k)) continue;
      seen.add(k);
      distractors.push(t);
      if (distractors.length === 3) break;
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
      (setId === 'all' || q.setId === setId) &&
      !retiredHashes.has(q.questionHash) &&
      isCleanSingleSentence(q.sentence) &&
      matchesComplexity(q, complexity)
  );

  const shuffled = shuffleArr(candidates)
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
