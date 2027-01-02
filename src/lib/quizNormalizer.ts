import { QuizItem } from '@/types/vocu';
import { computeQuestionHash } from './masking';

const MC_LABELS: Array<'A' | 'B' | 'C' | 'D'> = ['A', 'B', 'C', 'D'];
const WB_LETTERS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'];

export function normalizeLoadedQuizItem(q: QuizItem): QuizItem {
  const raw = q as unknown as Record<string, unknown>;
  const t = String(raw.type || '').toLowerCase();
  let sentence = String(raw.sentence || raw.question || raw.prompt || raw.text || '');
  if (sentence && !sentence.includes('{{BLANK}}') && /_{3,}/.test(sentence)) {
    sentence = sentence.replace(
      /[a-zA-Z]*_{3,}[a-zA-Z]*(?:\s+[a-zA-Z]*_{3,}[a-zA-Z]*)*/,
      '{{BLANK}}'
    );
  }
  const targetTerm = String(raw.targetTerm || raw.answer || raw.word || raw.term || '');
  const questionHash =
    String(raw.questionHash || '').trim() ||
    computeQuestionHash(String(raw.passage || sentence || raw.id || targetTerm));

  if (t === 'word_bank_cloze' || (raw.passage && Array.isArray(raw.answers))) {
    const rawOpts = Array.isArray(raw.options) ? raw.options : [];
    const normalizedWbOptions = rawOpts.slice(0, 10).map((opt, idx) => {
      if (typeof opt === 'string') {
        return {
          letter: WB_LETTERS[idx],
          wordId: `wb-${idx}`,
          term: opt.replace(/^(?:\([A-J]\)\s*|[A-J][\.\)\:]\s*|[A-J]\s+)/i, '').trim(),
          pos: '',
          definition: '',
        };
      }
      const obj = (opt || {}) as Record<string, unknown>;
      return {
        letter: String(obj.letter || obj.label || WB_LETTERS[idx])
          .replace(/[()]/g, '')
          .toUpperCase()
          .slice(0, 1),
        wordId: String(obj.wordId || obj.word_id || `wb-${idx}`),
        term: String(obj.term || obj.word || obj.text || obj.value || '').trim(),
        pos: String(obj.pos || ''),
        definition: String(obj.definition || obj.meaning || ''),
        correctBlankIndex:
          typeof obj.correctBlankIndex === 'number' ? obj.correctBlankIndex : undefined,
      };
    });

    const rawAns = Array.isArray(raw.answers) ? raw.answers : [];
    const normalizedWbAnswers = rawAns.map((ans, idx) => {
      const obj = (ans || {}) as Record<string, unknown>;
      const blankNumber = Number(obj.blankNumber || obj.blank_index || idx + 1);
      let rawTerm = String(obj.term || obj.word || obj.text || '')
        .replace(/^(?:\([A-J]\)\s*|[A-J][\.\)\:]\s*|[A-J]\s+)/i, '')
        .trim();
      let rawLetter = String(obj.optionLetter || obj.letter || obj.answer || '')
        .replace(/[()]/g, '')
        .toUpperCase()
        .slice(0, 1);

      const explanationStr = String(obj.explanation || '');
      // Reconcile optionLetter & term against normalizedWbOptions so shuffled options never desync answer keys
      const matchedOptByTerm = rawTerm
        ? normalizedWbOptions.find((o) => o.term.toLowerCase() === rawTerm.toLowerCase())
        : undefined;
      const matchedOptByBlank = normalizedWbOptions.find(
        (o) => o.correctBlankIndex === blankNumber
      );
      // If rawTerm wasn't provided, check if explanation starts with or explicitly mentions one of the option terms
      const matchedOptByExplanation =
        !matchedOptByTerm && !matchedOptByBlank && explanationStr
          ? [...normalizedWbOptions]
              .sort((a, b) => b.term.length - a.term.length)
              .find((o) =>
                new RegExp(
                  `^[^a-zA-Z]*\\b${o.term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`,
                  'i'
                ).test(explanationStr)
              )
          : undefined;
      const matchedOptByLetter = rawLetter
        ? normalizedWbOptions.find((o) => o.letter === rawLetter)
        : undefined;

      const canonicalOpt =
        matchedOptByTerm ||
        matchedOptByBlank ||
        matchedOptByExplanation ||
        matchedOptByLetter;

      if (canonicalOpt) {
        rawLetter = canonicalOpt.letter;
        rawTerm = canonicalOpt.term;
      }

      return {
        blankNumber,
        optionLetter: rawLetter,
        wordId: String(obj.wordId || obj.word_id || canonicalOpt?.wordId || `wb-${idx}`),
        term: rawTerm,
        explanation: String(obj.explanation || ''),
      };
    });

    return {
      ...raw,
      type: 'word_bank_cloze' as const,
      options: normalizedWbOptions,
      answers: normalizedWbAnswers,
      questionHash,
    } as QuizItem;
  }

  if (
    t === 'multiple_choice_cloze' ||
    (Array.isArray(raw.options) && raw.options.length === 4)
  ) {
    const rawOpts = Array.isArray(raw.options) ? raw.options : [];
    const normalizedOptions = rawOpts.slice(0, 4).map((opt, idx) => {
      if (typeof opt === 'string') {
        return { label: MC_LABELS[idx], term: opt.replace(/^[A-D][\.\)]\s*/i, '').trim() };
      }
      const obj = (opt || {}) as Record<string, unknown>;
      return {
        label: (String(obj.label || obj.letter || MC_LABELS[idx]).toUpperCase().slice(0, 1) ||
          MC_LABELS[idx]) as 'A' | 'B' | 'C' | 'D',
        term: String(obj.term || obj.text || obj.value || obj.word || '').trim(),
      };
    });
    // 優先以 targetTerm 對應正確選項的 label（避免 AI 傳了洗牌後選項但 correctLabel 仍固定填 'A'）
    const matchedByTerm = targetTerm
      ? normalizedOptions.find(
          (o) => o.term.trim().toLowerCase() === targetTerm.trim().toLowerCase()
        )
      : undefined;

    let correctLabel = (
      matchedByTerm?.label ||
      String(raw.correctLabel || '').toUpperCase().slice(0, 1)
    ) as 'A' | 'B' | 'C' | 'D';
    if (!['A', 'B', 'C', 'D'].includes(correctLabel)) {
      correctLabel = 'A';
    }

    // 若洗牌順序過於固定，依 questionHash 洗牌並同步更新 correctLabel
    const terms = normalizedOptions.map((o) => o.term);
    const seed = questionHash.split('').reduce((acc, ch) => acc + ch.charCodeAt(0), 0);
    const shuffledTerms = [...terms];
    for (let i = shuffledTerms.length - 1; i > 0; i--) {
      const j = (seed + i * 7) % (i + 1);
      [shuffledTerms[i], shuffledTerms[j]] = [shuffledTerms[j], shuffledTerms[i]];
    }
    const shuffledOptions = MC_LABELS.map((label, idx) => ({
      label,
      term: shuffledTerms[idx] || '',
    }));
    const correctTermStr = (
      matchedByTerm?.term ||
      normalizedOptions.find((o) => o.label === correctLabel)?.term ||
      targetTerm
    )
      .trim()
      .toLowerCase();
    const finalMatched = shuffledOptions.find(
      (o) => o.term.trim().toLowerCase() === correctTermStr
    );
    const finalCorrectLabel = finalMatched ? finalMatched.label : correctLabel;

    const preShuffleTermByLabel = new Map(normalizedOptions.map((o) => [o.label, o.term]));
    const rawExplanation = String(raw.explanation || '');
    const syncedExplanation = rawExplanation.replace(
      /\(([A-D])\)\s*/g,
      (full, lbl: 'A' | 'B' | 'C' | 'D') => {
        const term = preShuffleTermByLabel.get(lbl);
        return term ? `${term} ` : full;
      }
    );

    return {
      ...raw,
      type: 'multiple_choice_cloze' as const,
      sentence,
      targetTerm: finalMatched?.term || targetTerm,
      options: shuffledOptions,
      correctLabel: finalCorrectLabel,
      explanation: syncedExplanation,
      questionHash,
    } as QuizItem;
  }

  return {
    ...raw,
    type: 'letter_hint_cloze' as const,
    sentence,
    targetTerm,
    baseTerm: String(raw.baseTerm || targetTerm),
    pos: String(raw.pos || ''),
    chineseHint: String(raw.chineseHint || raw.meaning || raw.definition || ''),
    questionHash,
  } as QuizItem;
}

export function normalizeLoadedQuizItems(items: QuizItem[]): QuizItem[] {
  return items.map(normalizeLoadedQuizItem);
}
