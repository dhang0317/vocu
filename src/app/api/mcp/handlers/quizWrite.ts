import { toTraditionalTW } from '@/lib/zhConvert';
import { NextResponse } from 'next/server';
import { getWordSetIds, wordBelongsToSet } from '@/lib/wordMembership';
import {
  VocuWorkspaceDoc,
  loadMcpQuizzesFromSubcollection,
  loadMcpQuizzesBySetId,
  saveMcpQuizzesToSubcollection,
  deleteMcpQuizzesFromSubcollection,
  saveWorkspaceToFirestore,
  updateWorkspaceTransaction,
} from '@/lib/firestoreSync';
import { computeQuestionHash } from '@/lib/masking';
import { getSentenceComplexity } from '@/lib/quizEngine';
import { buildTermSet, termInSet, validateQuizAgainstTerms } from '@/lib/quizValidation';
import { QuizItem, WordItem, WordBankOption, WordBankBlankAnswer } from '@/types/vocu';
import {
  getLemmaCandidates,
  matchTermInMap,
  normalizePhraseFormula,
  normalizePosGroups,
  resolveWordSet,
  CORS_HEADERS,
} from '../helpers';

type WordBankRebindResult = {
  options: WordBankOption[];
  answers: WordBankBlankAnswer[];
  error?: string;
};

function termsReferToSameWord(left: string, right: string): boolean {
  const rightCandidates = new Set(getLemmaCandidates(right));
  return getLemmaCandidates(left).some((candidate) => rightCandidates.has(candidate));
}

function validateMultipleChoiceCloze(
  options: Array<{ label: string; term: string }>,
  correctLabel: string,
  targetTerm: string
): string | null {
  const requiredLabels = ['A', 'B', 'C', 'D'];
  if (options.length !== requiredLabels.length) {
    return '單句四選一必須恰好包含 4 個選項。';
  }

  const optionByLabel = new Map<string, { label: string; term: string }>();
  for (const option of options) {
    const label = String(option.label || '').trim().toUpperCase();
    const term = String(option.term || '').trim();
    if (!requiredLabels.includes(label) || optionByLabel.has(label)) {
      return `選項代號「${label || '空白'}」無效或重複，必須各有 A、B、C、D。`;
    }
    if (!term) return `選項「${label}」不可為空白。`;
    optionByLabel.set(label, { ...option, label, term });
  }

  if (requiredLabels.some((label) => !optionByLabel.has(label))) {
    return '選項代號必須完整包含 A、B、C、D。';
  }

  const normalizedCorrectLabel = String(correctLabel || '').trim().toUpperCase();
  const correctOption = optionByLabel.get(normalizedCorrectLabel);
  if (!correctOption) return '正確答案代號必須是 A、B、C、D 其中之一。';
  if (!String(targetTerm || '').trim() || !termsReferToSameWord(correctOption.term, targetTerm)) {
    return `正確選項「${correctOption.term}」與目標單字「${targetTerm || '空白'}」不一致。`;
  }
  return null;
}

function findWordIdForClozeOption(
  words: WordItem[],
  term: string,
  pos: string,
  preferredWordId?: string
): string | undefined {
  const termCandidates = new Set(getLemmaCandidates(term));
  const matchingWords = words.filter((word) =>
    getLemmaCandidates(word.term).some((candidate) => termCandidates.has(candidate))
  );
  if (matchingWords.length === 0) return undefined;

  const normalizedTerm = term.trim().toLowerCase();
  const exactMatches = matchingWords.filter(
    (word) => word.term.trim().toLowerCase() === normalizedTerm
  );
  const pool = exactMatches.length > 0 ? exactMatches : matchingWords;
  const preferred = pool.find((word) => word.id === preferredWordId);
  if (preferred) return preferred.id;
  if (pool.length === 1) return pool[0].id;

  const wantedPos = normalizePosGroups(pos);
  const candidates = wantedPos.length > 0
    ? pool.filter((word) =>
        normalizePosGroups(word.pos).some((group) => wantedPos.includes(group))
      )
    : pool;

  return candidates.length === 1 ? candidates[0].id : undefined;
}

function rebindWordBankCloze(
  options: Array<WordBankOption | string>,
  answers: WordBankBlankAnswer[],
  targetWords: WordItem[]
): WordBankRebindResult {
  const letters = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'];
  const normalizedOptions: WordBankOption[] = options.map((rawOption, index) => {
    if (typeof rawOption === 'string') {
      const raw = rawOption.trim();
      const prefixed = raw.match(/^(?:\(([A-J])\)\s*|([A-J])[.):：]\s*|([A-J])\s+)(.+)$/);
      return {
        letter: String(prefixed?.[1] || prefixed?.[2] || prefixed?.[3] || letters[index] || '').toUpperCase(),
        wordId: '',
        term: String(prefixed?.[4] || raw).trim(),
        pos: '',
        definition: '',
      };
    }
    const raw = (rawOption || {}) as unknown as Record<string, unknown>;
    return {
      ...(raw as unknown as WordBankOption),
      letter: String(raw.letter || raw.label || letters[index] || '').replace(/[()]/g, '').trim().toUpperCase(),
      wordId: String(raw.wordId || ''),
      term: String(raw.term || raw.word || raw.text || raw.value || '').trim(),
      pos: String(raw.pos || ''),
      definition: String(raw.definition || ''),
    };
  });
  const normalizedAnswers: WordBankBlankAnswer[] = answers.map((rawAnswer) => {
    const raw = (rawAnswer || {}) as unknown as Record<string, unknown>;
    return {
      ...(raw as unknown as WordBankBlankAnswer),
      blankNumber: Number(raw.blankNumber || raw.blank_index || 0),
      optionLetter: String(raw.optionLetter || raw.letter || raw.answer || '').replace(/[()]/g, '').trim().toUpperCase(),
      wordId: String(raw.wordId || ''),
      term: String(raw.term || raw.word || raw.text || '').trim(),
      explanation: String(raw.explanation || ''),
    };
  });

  if (normalizedOptions.length !== 10 || normalizedAnswers.length !== 10) {
    return { options: [], answers: [], error: '文意選填必須包含 10 個選項與 10 個答案。' };
  }

  const reboundOptions = normalizedOptions.map((option) => {
    const wordId = findWordIdForClozeOption(
      targetWords,
      option.term,
      option.pos,
      option.wordId
    );
    return wordId ? { ...option, wordId } : null;
  });
  const unmatchedOptions = normalizedOptions.filter((_, index) => !reboundOptions[index]);
  if (unmatchedOptions.length > 0) {
    return {
      options: [],
      answers: [],
      error: `找不到選項對應的單字、詞性不符或無法唯一判定：${unmatchedOptions.slice(0, 5).map((option) => option.term).join(', ')}`,
    };
  }

  const optionByLetter = new Map<string, WordBankOption>();
  const allowedLetters = new Set(letters);
  for (let index = 0; index < reboundOptions.length; index++) {
    const option = reboundOptions[index];
    if (!option) continue;
    const letter = String(option.letter || '').trim().toUpperCase();
    if (!allowedLetters.has(letter) || optionByLetter.has(letter)) {
      return { options: [], answers: [], error: `選項代號「${letter || '空白'}」無效或重複，必須使用 A–J。` };
    }
    const normalizedOption = { ...option, letter };
    reboundOptions[index] = normalizedOption;
    optionByLetter.set(letter, normalizedOption);
  }

  const reboundAnswers: WordBankBlankAnswer[] = [];
  const seenBlankNumbers = new Set<number>();
  for (const answer of normalizedAnswers) {
    const blankNumber = Number(answer.blankNumber);
    if (!Number.isInteger(blankNumber) || blankNumber < 1 || blankNumber > 10 || seenBlankNumbers.has(blankNumber)) {
      return { options: [], answers: [], error: `答案空格編號「${answer.blankNumber}」無效或重複。` };
    }
    seenBlankNumbers.add(blankNumber);
    const letter = String(answer.optionLetter || '').trim().replace(/[()]/g, '').toUpperCase();
    const linkedOption = letter ? optionByLetter.get(letter) : undefined;
    if (letter && !linkedOption) {
      return { options: [], answers: [], error: `答案第 ${answer.blankNumber} 格的選項代號「${letter}」不存在。` };
    }

    const matchingOptions = linkedOption
      ? [linkedOption]
      : Array.from(optionByLetter.values()).filter((option) =>
          termsReferToSameWord(answer.term, option.term)
        );
    const matchingOption = matchingOptions.find((option) =>
      termsReferToSameWord(answer.term, option.term)
    );
    if (!matchingOption || matchingOptions.length !== 1) {
      return {
        options: [],
        answers: [],
        error: `答案第 ${answer.blankNumber} 格「${answer.term}」無法唯一對應到選項。`,
      };
    }
    reboundAnswers.push({
      ...answer,
      optionLetter: matchingOption.letter,
      wordId: matchingOption.wordId,
    });
  }

  return {
    options: reboundOptions as WordBankOption[],
    answers: reboundAnswers,
  };
}

export async function handleQuizWriteTool(
  toolName: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  args: any,
  id: unknown,
  workspace: VocuWorkspaceDoc
): Promise<NextResponse | null> {
      if (toolName === 'push_quiz_items') {
        const incoming = (Array.isArray(args.items) ? args.items : []) as QuizItem[];
        const isDryRun = args.dryRun === true;

        if (incoming.length === 0) {
          return NextResponse.json(
            { jsonrpc: '2.0', id, error: { code: -32602, message: 'items 陣列不可為空。' } },
            { headers: CORS_HEADERS }
          );
        }

        const setById = new Map(workspace.wordSets.map((s) => [s.id, s]));
        const setByTitle = new Map(
          workspace.wordSets.map((s) => [s.title.trim().toLowerCase(), s])
        );
        const wordsBySetId = new Map<string, Set<string>>();
        for (const set of workspace.wordSets) {
          wordsBySetId.set(
            set.id,
            buildTermSet(workspace.words.filter((word) => wordBelongsToSet(word, set.id)))
          );
        }
        const resolveItemSetId = (rawSetId?: string): string | null => {
          const raw = (rawSetId || (typeof args.setId === 'string' ? args.setId : '') || '').trim();
          if (!raw) return workspace.wordSets[0]?.id || 'set-core-academic';
          if (setById.has(raw)) return raw;
          const byTitle = setByTitle.get(raw.toLowerCase());
          return byTitle?.id || null;
        };

        // Pre-save validation across entire batch with structured breakdown
        const lemmaTermsCache = new Map<string, Set<string>>();
        let rejectedByMissingSet = 0;
        let rejectedByMissingWord = 0;
        const rejectedItems: Array<{
          index: number;
          targetTerm: string;
          reasonCode: string;
          detail: string;
        }> = [];

        for (let i = 0; i < incoming.length; i++) {
          const item = incoming[i];
          const targetTermLabel =
            item.type === 'word_bank_cloze' ? String(item.title || '') : String(item.targetTerm || '');
          const targetSetId = resolveItemSetId(item.setId);
          if (!targetSetId) {
            rejectedByMissingSet++;
            if (rejectedItems.length < 20) {
              rejectedItems.push({
                index: i,
                targetTerm: targetTermLabel,
                reasonCode: 'MISSING_SET',
                detail: `找不到單字集 "${item.setId || args.setId}"`,
              });
            }
            continue;
          }
          let lemmaTerms = lemmaTermsCache.get(targetSetId);
          if (!lemmaTerms) {
            lemmaTerms = buildTermSet(workspace.words.filter((w) => wordBelongsToSet(w, targetSetId)));
            lemmaTermsCache.set(targetSetId, lemmaTerms);
          }
          const verr = validateQuizAgainstTerms(item as unknown as Record<string, unknown>, lemmaTerms);
          if (verr) {
            rejectedByMissingWord++;
            if (rejectedItems.length < 20) {
              const reasonCode = verr.includes('選項') ? 'OPTION_NOT_IN_SET' : verr.includes('答案') ? 'ANSWER_NOT_IN_SET' : 'TARGET_NOT_IN_SET';
              rejectedItems.push({
                index: i,
                targetTerm: targetTermLabel,
                reasonCode,
                detail: verr,
              });
            }
          }
        }

        if (rejectedByMissingSet > 0 || rejectedByMissingWord > 0) {
          if (isDryRun) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                result: {
                  content: [
                    {
                      type: 'text',
                      text: JSON.stringify({
                        dryRun: true,
                        wouldInsertCount: 0,
                        skippedDuplicates: [],
                        rejectedItems,
                        totalIncoming: incoming.length,
                        rejectedTotal: rejectedByMissingSet + rejectedByMissingWord,
                      }),
                    },
                  ],
                },
              },
              { headers: CORS_HEADERS }
            );
          }
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      error: 'Pre-save validation failed（未寫入任何題目）',
                      totalIncoming: incoming.length,
                      rejectedTotal: rejectedByMissingSet + rejectedByMissingWord,
                      rejectedByMissingSet,
                      rejectedByMissingWord,
                      rejectedItems,
                    }),
                  },
                ],
              },
            },
            { headers: CORS_HEADERS }
          );
        }

        // Pre-save format validation for all quiz types
        for (let i = 0; i < incoming.length; i++) {
          const item = incoming[i];
          const targetSetId = resolveItemSetId(item.setId)!;
          const allowedTerms = wordsBySetId.get(targetSetId);
          if (item.type === 'word_bank_cloze') {
            // 支援內嵌標記語法：在 passage 直接寫 10 個 {{word}}（或 {{1:word}}），由後端自動轉成 (1) ______ ～ (10) ______ 並對齊 answers，徹底杜絕空格與答案錯位
            if (typeof item.passage === 'string' && /\{\{[^}]+\}\}/.test(item.passage)) {
              const inlineMatches = [...item.passage.matchAll(/\{\{\s*(?:\d+\s*[:：]\s*)?([^}]+?)\s*\}\}/g)];
              if (inlineMatches.length === 10) {
                const extractedTerms = inlineMatches.map((m) => m[1].trim());
                let blankIdx = 0;
                item.passage = item.passage.replace(/\{\{\s*(?:\d+\s*[:：]\s*)?[^}]+?\s*\}\}/g, () => {
                  blankIdx += 1;
                  return `(${blankIdx}) ______`;
                });
                const existingAnswers = Array.isArray(item.answers) ? item.answers : [];
                item.answers = extractedTerms.map((term, idx) => {
                  const raw = existingAnswers[idx] as unknown as Record<string, unknown> | string | undefined;
                  const explanation =
                    raw && typeof raw === 'object' ? toTraditionalTW(String(raw.explanation || '').trim()) : '';
                  return {
                    blankNumber: idx + 1,
                    optionLetter: '',
                    wordId: '',
                    term,
                    explanation,
                  };
                });
                item.options = [];
              }
            }

            const blankMatches = item.passage?.match(/\(\d+\)\s*______/g) || [];
            if (blankMatches.length !== 10) {
              return NextResponse.json(
                {
                  jsonrpc: '2.0',
                  id,
                  error: {
                    code: -32602,
                    message: `Pre-save validation failed: 文意選填短文必須嚴格包含 10 個空格佔位符 (1) ______ ～ (10) ______（或 10 個內嵌 {{單字}} 標記），目前偵測到 ${blankMatches.length} 個。`,
                  },
                },
                { headers: CORS_HEADERS }
              );
            }
            if ((!Array.isArray(item.options) || item.options.length === 0) && Array.isArray(item.answers) && item.answers.length === 10) {
              const letters = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'];
              const setWords = workspace.words.filter((w) => wordBelongsToSet(w, targetSetId));
              const findSetWord = (t: string) => {
                const cands = new Set(getLemmaCandidates(t));
                const matches = setWords.filter((w) =>
                  getLemmaCandidates(w.term).some((candidate) => cands.has(candidate))
                );
                return matches.length === 1 ? matches[0] : undefined;
              };
              const shuffledIndices = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
              for (let k = shuffledIndices.length - 1; k > 0; k--) {
                const r = Math.floor(Math.random() * (k + 1));
                [shuffledIndices[k], shuffledIndices[r]] = [shuffledIndices[r], shuffledIndices[k]];
              }
              const letterByAnsIdx = new Map<number, string>();
              const builtOptions = shuffledIndices.map((ansIdx, optPos) => {
                const rawAns = item.answers[ansIdx] as unknown as Record<string, unknown>;
                const ansTerm = typeof rawAns === 'string' ? rawAns : String(rawAns?.term || '').trim();
                const matchedW = findSetWord(ansTerm);
                const letter = letters[optPos];
                letterByAnsIdx.set(ansIdx, letter);
                return {
                  letter,
                  wordId: matchedW?.id || '',
                  term: ansTerm || matchedW?.term || '',
                  pos: matchedW?.pos || '',
                  definition: matchedW?.definition || '',
                };
              });
              item.options = builtOptions as typeof item.options;
              item.answers = item.answers.map((rawAns, ansIdx) => {
                const obj = typeof rawAns === 'string' ? { term: rawAns } : (rawAns as unknown as Record<string, unknown>);
                const ansTerm = String(obj.term || '').trim();
                const matchedW = findSetWord(ansTerm);
                return {
                  blankNumber: ansIdx + 1,
                  optionLetter: letterByAnsIdx.get(ansIdx) || letters[ansIdx],
                  wordId: matchedW?.id || '',
                  term: ansTerm,
                  explanation: toTraditionalTW(String(obj.explanation || '').trim()),
                };
              });
            }
            if (!Array.isArray(item.options) || item.options.length !== 10 || !Array.isArray(item.answers) || item.answers.length !== 10) {
              return NextResponse.json(
                {
                  jsonrpc: '2.0',
                  id,
                  error: {
                    code: -32602,
                    message: 'Pre-save validation failed: options 與 answers 陣列長度必須皆為 10。',
                  },
                },
                { headers: CORS_HEADERS }
              );
            }
            const uniqueTerms = new Set(
              item.options
                .map((o) => {
                  const raw = o as unknown;
                  if (typeof raw === 'string') return raw.replace(/^(?:\([A-J]\)\s*|[A-J][\.\)\:]\s*|[A-J]\s+)/, '').trim().toLowerCase();
                  const obj = (raw || {}) as Record<string, unknown>;
                  return String(obj.term || obj.word || obj.text || obj.value || '').trim().toLowerCase();
                })
                .filter(Boolean)
            );
            if (uniqueTerms.size !== 10) {
              return NextResponse.json(
                {
                  jsonrpc: '2.0',
                  id,
                  error: {
                    code: -32602,
                    message: 'Pre-save validation failed: 10 個選項單字不可重複。',
                  },
                },
                { headers: CORS_HEADERS }
              );
            }
            if (allowedTerms && allowedTerms.size > 0) {
              for (const optTerm of uniqueTerms) {
                if (!termInSet(allowedTerms, optTerm)) {
                  return NextResponse.json(
                    {
                      jsonrpc: '2.0',
                      id,
                      error: {
                        code: -32602,
                        message: `Pre-save validation failed (第 ${i + 1} 題): 選項 "${optTerm}" 不在目標單字集內，所有選項皆須來自單字集內的單字（支援變化形）。`,
                      },
                    },
                    { headers: CORS_HEADERS }
                  );
                }
              }
            }
            // Validate and auto-verify that answers[j].optionLetter matches answers[j].term in options
            const wbLetters = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'];
            const optMapByLetter = new Map<string, string>();
            item.options.slice(0, 10).forEach((o, idx) => {
              const raw = o as unknown;
              let letter = wbLetters[idx];
              let term = '';
              if (typeof raw === 'string') {
                term = raw.replace(/^(?:\([A-J]\)\s*|[A-J][\.\)\:]\s*|[A-J]\s+)/, '').trim().toLowerCase();
              } else if (raw && typeof raw === 'object') {
                const obj = raw as Record<string, unknown>;
                letter = String(obj.letter || obj.label || wbLetters[idx]).replace(/[()]/g, '').toUpperCase().slice(0, 1);
                term = String(obj.term || obj.word || obj.text || obj.value || '').trim().toLowerCase();
              }
              if (letter && term) optMapByLetter.set(letter, term);
            });
            for (const ans of item.answers) {
              const aObj = (ans || {}) as unknown as Record<string, unknown>;
              const bNum = Number(aObj.blankNumber || aObj.blank_index || 0);
              const aLetter = String(aObj.optionLetter || aObj.letter || aObj.answer || '').replace(/[()]/g, '').toUpperCase().slice(0, 1);
              const aTerm = String(aObj.term || aObj.word || aObj.text || '').replace(/^(?:\([A-J]\)\s*|[A-J][\.\)\:]\s*|[A-J]\s+)/, '').trim().toLowerCase();
              const aExplanation = String(aObj.explanation || '').trim();
              if (!aExplanation) {
                return NextResponse.json(
                  {
                    jsonrpc: '2.0',
                    id,
                    error: {
                      code: -32602,
                      message: `Pre-save validation failed (第 ${i + 1} 題 第 ${bNum} 格): 缺少 explanation 中文翻譯與解析，請為每一格提供完整中文說明。`,
                    },
                  },
                  { headers: CORS_HEADERS }
                );
              }
              const optTermForLetter = optMapByLetter.get(aLetter);
              if (!optTermForLetter || !aTerm || !termsReferToSameWord(aTerm, optTermForLetter)) {
                return NextResponse.json(
                  {
                    jsonrpc: '2.0',
                    id,
                    error: {
                      code: -32602,
                      message: `Pre-save validation failed (第 ${i + 1} 題 第 ${bNum} 格): optionLetter「${aLetter || '空白'}」必須對應到存在的選項，且答案單字「${aTerm || '空白'}」必須與該選項「${optTermForLetter || '不存在'}」一致。`,
                    },
                  },
                  { headers: CORS_HEADERS }
                );
              }
            }
          } else {
            // 單句題型 (letter_hint_cloze / multiple_choice_cloze) 嚴格校驗
            const explanation = toTraditionalTW(String(item.explanation || '').trim());
            if (!explanation) {
              return NextResponse.json(
                {
                  jsonrpc: '2.0',
                  id,
                  error: {
                    code: -32602,
                    message: `Pre-save validation failed (第 ${i + 1} 題): 缺少 explanation 欄位，請提供整句中文翻譯與各選項中文釋義。`,
                  },
                },
                { headers: CORS_HEADERS }
              );
            }
            const term = String(item.targetTerm || '').trim();
            if (!term || /^\d+$/.test(term)) {
              return NextResponse.json(
                {
                  jsonrpc: '2.0',
                  id,
                  error: {
                    code: -32602,
                    message: `Pre-save validation failed (第 ${i + 1} 題): targetTerm 不可為空或純數字。`,
                  },
                },
                { headers: CORS_HEADERS }
              );
            }
            const rawComplexity = (item as { complexity?: unknown }).complexity;
            if (
              rawComplexity !== undefined &&
              rawComplexity !== 'simple' &&
              rawComplexity !== 'complex'
            ) {
              return NextResponse.json(
                {
                  jsonrpc: '2.0',
                  id,
                  error: {
                    code: -32602,
                    message: `Pre-save validation failed (第 ${i + 1} 題): complexity 只能是 \"simple\" 或 \"complex\"。`,
                  },
                },
                { headers: CORS_HEADERS }
              );
            }
            const sentence = String(item.sentence || '').trim();
            if (!sentence || sentence.includes('【文意選填')) {
              return NextResponse.json(
                {
                  jsonrpc: '2.0',
                  id,
                  error: {
                    code: -32602,
                    message: `Pre-save validation failed (第 ${i + 1} 題): 單句題型必須有完整 sentence，且不可混入文意選填短文。`,
                  },
                },
                { headers: CORS_HEADERS }
              );
            }
            const sanitizedCheckSentence = sentence
              .replace(/[a-zA-Z]*\{\{BLANK\}\}[a-zA-Z]*/g, '{{BLANK}}')
              .replace(/[a-zA-Z]*_{3,}[a-zA-Z]*/g, '{{BLANK}}');
            const blankCount = (sanitizedCheckSentence.match(/\{\{BLANK\}\}/g) || []).length;
            if (blankCount !== 1) {
              return NextResponse.json(
                {
                  jsonrpc: '2.0',
                  id,
                  error: {
                    code: -32602,
                    message: `Pre-save validation failed (第 ${i + 1} 題): 單句題型 sentence 必須嚴格包含 1 個 {{BLANK}}，目前偵測到 ${blankCount} 個。`,
                  },
                },
                { headers: CORS_HEADERS }
              );
            }
            if (allowedTerms && allowedTerms.size > 0) {
              const targetTermMap = new Map<string, boolean>();
              for (const t of allowedTerms) {
                targetTermMap.set(t, true);
                const np = normalizePhraseFormula(t);
                if (np) targetTermMap.set(np, true);
              }
              const baseTerm = 'baseTerm' in item ? String(item.baseTerm || '') : '';
              if (!matchTermInMap(targetTermMap, term, baseTerm)) {
                const actualSets: string[] = [];
                for (const [sid, tSet] of wordsBySetId.entries()) {
                  if (sid === targetSetId) continue;
                  const sMap = new Map<string, boolean>();
                  for (const t of tSet) {
                    sMap.set(t, true);
                    const np = normalizePhraseFormula(t);
                    if (np) sMap.set(np, true);
                  }
                  if (matchTermInMap(sMap, term, baseTerm)) {
                    const sObj = setById.get(sid);
                    actualSets.push(sObj ? `${sObj.title} (${sid})` : sid);
                  }
                }
                const targetSetTitle = setById.get(targetSetId)?.title || targetSetId;
                const hint =
                  actualSets.length > 0
                    ? `該字實際存在於：${actualSets.join('、')}。`
                    : '全庫所有單字集皆未收錄此字，請先確認拼字或新增至單字集。';
                return NextResponse.json(
                  {
                    jsonrpc: '2.0',
                    id,
                    error: {
                      code: -32602,
                      message: `Pre-save validation failed (第 ${i + 1} 題): targetTerm "${term}" 不存在於目標單字集「${targetSetTitle}」中。${hint}`,
                    },
                  },
                  { headers: CORS_HEADERS }
                );
              }
            }
            if (
              item.type === 'letter_hint_cloze' &&
              (/\s+/.test(term) || String(item.pos || '').toLowerCase().includes('phr'))
            ) {
              return NextResponse.json(
                {
                  jsonrpc: '2.0',
                  id,
                  error: {
                    code: -32602,
                    message: `Pre-save validation failed (第 ${i + 1} 題): letter_hint_cloze（文意字彙）僅支援「單字」，不可推入多字片語（"${term}"），片語請改用 multiple_choice_cloze。`,
                  },
                },
                { headers: CORS_HEADERS }
              );
            }
            if (item.type === 'multiple_choice_cloze' && Array.isArray(item.options) && item.options.length > 0) {
              const opts = item.options;
              const extractMcTerm = (o: unknown) => {
                if (typeof o === 'string') return o.trim();
                if (o && typeof o === 'object') {
                  const obj = o as Record<string, unknown>;
                  return String(obj.term || obj.word || obj.text || obj.value || '').trim();
                }
                return '';
              };
              const validOpts = opts.filter((o) => {
                const t = extractMcTerm(o);
                return t !== '' && t !== '.';
              });
              if (validOpts.length !== 4) {
                return NextResponse.json(
                  {
                    jsonrpc: '2.0',
                    id,
                    error: {
                      code: -32602,
                      message: `Pre-save validation failed (第 ${i + 1} 題): multiple_choice_cloze 若提供 options 則必須包含 4 個有效選項（亦可省略 options，由前端自動從單字集隨機抽選干擾項）。`,
                    },
                  },
                  { headers: CORS_HEADERS }
                );
              }
              if (allowedTerms && allowedTerms.size > 0) {
                for (const o of validOpts) {
                  const t = extractMcTerm(o);
                  if (t && !termInSet(allowedTerms, t)) {
                    return NextResponse.json(
                      {
                        jsonrpc: '2.0',
                        id,
                        error: {
                          code: -32602,
                          message: `Pre-save validation failed (第 ${i + 1} 題): 選項 "${t}" 不在目標單字集內，所有選項皆須來自單字集內的單字。`,
                        },
                      },
                      { headers: CORS_HEADERS }
                    );
                  }
                }
              }
            }
          }
        }

        const wordById = new Map(workspace.words.map((w) => [w.id, w]));
        const wordByTerm = new Map(
          workspace.words.map((w) => [w.term.trim().toLowerCase(), w])
        );

        const sanitizeSingleSentenceBlank = (rawSentence: string) =>
          rawSentence
            .replace(/[a-zA-Z]*\{\{BLANK\}\}[a-zA-Z]*/g, '{{BLANK}}')
            .replace(/[a-zA-Z]*_{3,}[a-zA-Z]*/g, '{{BLANK}}')
            .trim();

        const normalizedIncoming = incoming.map((item, idx) => {
          const cleanSentence =
            item.type !== 'word_bank_cloze' && item.sentence
              ? sanitizeSingleSentenceBlank(String(item.sentence))
              : undefined;
          const fallbackText =
            item.type === 'word_bank_cloze' ? item.passage : cleanSentence || item.sentence;

          // Resolve setId (accepts exact id or set title, falls back to top-level args.setId or first set)
          let resolvedSetId =
            item.setId || (typeof args.setId === 'string' ? args.setId : undefined);
          if (!resolvedSetId || !setById.has(resolvedSetId)) {
            const byTitle = resolvedSetId
              ? setByTitle.get(resolvedSetId.trim().toLowerCase())
              : undefined;
            resolvedSetId = byTitle?.id || workspace.wordSets[0]?.id || 'set-core-academic';
          }

          // Resolve wordId for single-word quizzes
          let extraWordPatch: Record<string, string> = {};
          if (item.type !== 'word_bank_cloze') {
            let resolvedWordId = item.wordId;
            if (!resolvedWordId || !wordById.has(resolvedWordId)) {
              const targetKey = item.targetTerm ? item.targetTerm.trim().toLowerCase() : '';
              const matchedWord = targetKey
                ? workspace.words.find(
                    (w) => wordBelongsToSet(w, resolvedSetId) && w.term.trim().toLowerCase() === targetKey
                  ) || wordByTerm.get(targetKey)
                : undefined;
              if (matchedWord) {
                resolvedWordId = matchedWord.id;
                if (!item.setId && !args.setId) resolvedSetId = matchedWord.setId;
              }
            }
            if (resolvedWordId) {
              extraWordPatch = { wordId: resolvedWordId };
            }
          }

          // 單句四選一選項正規化為 { label: 'A'|'B'|'C'|'D', term }
          const mcLabels = ['A', 'B', 'C', 'D'] as const;
          const mcOptionsPatch =
            item.type === 'multiple_choice_cloze' && Array.isArray(item.options)
              ? {
                  options: item.options.slice(0, 4).map((o, optIdx) => {
                    const rawOpt = o as unknown;
                    if (typeof rawOpt === 'string') {
                      return { label: mcLabels[optIdx], term: rawOpt.trim() };
                    }
                    const obj = (rawOpt || {}) as Record<string, unknown>;
                    const rawLabel = String(obj.label || obj.letter || mcLabels[optIdx])
                      .replace(/[()]/g, '')
                      .trim()
                      .toUpperCase()
                      .slice(0, 1);
                    const label = (mcLabels.includes(rawLabel as (typeof mcLabels)[number])
                      ? rawLabel
                      : mcLabels[optIdx]) as 'A' | 'B' | 'C' | 'D';
                    const term = String(obj.term || obj.word || obj.text || obj.value || '').trim();
                    return { label, term };
                  }),
                }
              : {};

          const sentencePatch = cleanSentence !== undefined ? { sentence: cleanSentence } : {};

          // 單句題型補上句子複雜度標記（AI 未提供時依字數推估）
          const complexityPatch =
            item.type !== 'word_bank_cloze'
              ? {
                  complexity: getSentenceComplexity({
                    complexity: (item as { complexity?: 'simple' | 'complex' }).complexity,
                    sentence: cleanSentence || item.sentence,
                  }),
                }
              : {};

          return {
            ...item,
            ...sentencePatch,
            ...extraWordPatch,
            ...mcOptionsPatch,
            ...complexityPatch,
            ...(item.type !== 'word_bank_cloze'
              ? { explanation: toTraditionalTW(String(item.explanation || '').trim()) }
              : {}),
            setId: resolvedSetId,
            id: item.id || `quiz-mcp-${Date.now()}-${idx}`,
            questionHash: computeQuestionHash(String(fallbackText || `${Date.now()}-${idx}`)),
            createdAt: item.createdAt || new Date().toISOString(),
            source: item.source || ('mcp_agent' as const),
          };
        });

        // Validate four-option cloze labels and ensure the correct option matches the target word.
        for (const item of normalizedIncoming) {
          if (item.type !== 'multiple_choice_cloze') continue;
          const validationError = validateMultipleChoiceCloze(
            item.options,
            item.correctLabel,
            item.targetTerm
          );
          if (validationError) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                error: {
                  code: -32602,
                  message: `題目「${item.id}」無法寫入：${validationError}，未儲存題目。`,
                },
              },
              { headers: CORS_HEADERS }
            );
          }
        }

        // Rebind every word-bank option to a unique target-set word, then derive each answer ID from its option letter.
        for (const item of normalizedIncoming) {
          if (item.type !== 'word_bank_cloze') continue;
          const targetWords = workspace.words.filter((word) => wordBelongsToSet(word, item.setId));
          const rebound = rebindWordBankCloze(
            item.options as Parameters<typeof rebindWordBankCloze>[0],
            item.answers,
            targetWords
          );
          if (rebound.error) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                error: {
                  code: -32602,
                  message: `題目「${item.title}」無法寫入：${rebound.error}，未儲存題目。`,
                },
              },
              { headers: CORS_HEADERS }
            );
          }
          item.options = rebound.options;
          item.answers = rebound.answers;
        }

        const maxQuizzesPerTerm =
          typeof args.maxQuizzesPerTerm === 'number' && args.maxQuizzesPerTerm > 0
            ? Math.floor(args.maxQuizzesPerTerm)
            : Infinity;
        const maxGlobalQuizzesPerTerm =
          typeof args.maxGlobalQuizzesPerTerm === 'number' && args.maxGlobalQuizzesPerTerm > 0
            ? Math.floor(args.maxGlobalQuizzesPerTerm)
            : Infinity;

        // Built-in questionHash dedup (same normalization as check_question_hash).
        // Avoid scanning every quiz bucket on every push unless global per-term quota is requested.
        const incomingSetIds = Array.from(
          new Set(
            (normalizedIncoming as QuizItem[])
              .map((q) => String(q.setId || '').trim())
              .filter(Boolean)
          )
        );
        const existingSubQuizzes = Number.isFinite(maxGlobalQuizzesPerTerm)
          ? await loadMcpQuizzesFromSubcollection(true)
          : (await Promise.all(incomingSetIds.map((sid) => loadMcpQuizzesBySetId(sid)))).flat();
        const existingHashes = new Set<string>();
        for (const q of [...workspace.quizBank, ...existingSubQuizzes]) {
          if (q.questionHash) existingHashes.add(q.questionHash);
        }
        for (const l of workspace.practiceLogs || []) {
          if (l.questionHash) existingHashes.add(l.questionHash);
        }
        for (const [h, score] of Object.entries(workspace.settings?.questionRatings || {})) {
          if (score >= 4) existingHashes.add(h);
        }

        const termTypeCountMap = new Map<string, number>();
        const globalTermTypeCountMap = new Map<string, number>();
        if (Number.isFinite(maxQuizzesPerTerm) || Number.isFinite(maxGlobalQuizzesPerTerm)) {
          for (const q of [...workspace.quizBank, ...existingSubQuizzes]) {
            if (q.type !== 'word_bank_cloze' && 'targetTerm' in q && q.targetTerm) {
              const baseLower = String(('baseTerm' in q && q.baseTerm) || q.targetTerm).trim().toLowerCase();
              if (Number.isFinite(maxQuizzesPerTerm)) {
                const tKey = `${q.setId}::${q.type}::${baseLower}`;
                termTypeCountMap.set(tKey, (termTypeCountMap.get(tKey) || 0) + 1);
              }
              if (Number.isFinite(maxGlobalQuizzesPerTerm)) {
                const gKey = `${q.type}::${baseLower}`;
                globalTermTypeCountMap.set(gKey, (globalTermTypeCountMap.get(gKey) || 0) + 1);
              }
            }
          }
        }

        const dedupedIncoming: QuizItem[] = [];
        const dedupedOrigIndices: number[] = [];
        const skippedDuplicates: Array<{ index: number; targetTerm: string; questionHash: string; code: string }> = [];
        let skippedDuplicatesCount = 0;
        const skippedOverQuota: Array<{ index: number; targetTerm: string; existingCount: number; limit: number; code: string }> = [];
        let skippedOverQuotaCount = 0;

        (normalizedIncoming as QuizItem[]).forEach((q, idx) => {
          if (q.questionHash && existingHashes.has(q.questionHash)) {
            skippedDuplicatesCount++;
            if (skippedDuplicates.length < 10) {
              skippedDuplicates.push({
                index: idx,
                targetTerm: q.type === 'word_bank_cloze' ? q.title : q.targetTerm,
                questionHash: q.questionHash,
                code: 'duplicate_hash',
              });
            }
            return;
          }
          if (q.type !== 'word_bank_cloze' && 'targetTerm' in q && q.targetTerm) {
            const baseLower = String(('baseTerm' in q && q.baseTerm) || q.targetTerm).trim().toLowerCase();
            if (Number.isFinite(maxQuizzesPerTerm)) {
              const tKey = `${q.setId}::${q.type}::${baseLower}`;
              const curCount = termTypeCountMap.get(tKey) || 0;
              if (curCount >= maxQuizzesPerTerm) {
                skippedOverQuotaCount++;
                if (skippedOverQuota.length < 20) {
                  skippedOverQuota.push({
                    index: idx,
                    targetTerm: q.targetTerm,
                    existingCount: curCount,
                    limit: maxQuizzesPerTerm,
                    code: 'OVER_QUOTA',
                  });
                }
                return;
              }
              termTypeCountMap.set(tKey, curCount + 1);
            }
            if (Number.isFinite(maxGlobalQuizzesPerTerm)) {
              const gKey = `${q.type}::${baseLower}`;
              const curG = globalTermTypeCountMap.get(gKey) || 0;
              if (curG >= maxGlobalQuizzesPerTerm) {
                skippedOverQuotaCount++;
                if (skippedOverQuota.length < 20) {
                  skippedOverQuota.push({
                    index: idx,
                    targetTerm: q.targetTerm,
                    existingCount: curG,
                    limit: maxGlobalQuizzesPerTerm,
                    code: 'GLOBAL_OVER_QUOTA',
                  });
                }
                return;
              }
              globalTermTypeCountMap.set(gKey, curG + 1);
            }
          }
          if (q.questionHash) existingHashes.add(q.questionHash);
          dedupedIncoming.push(q);
          dedupedOrigIndices.push(idx);
        });

        // Check same-POS distractor sufficiency for multiple_choice_cloze items omitting options
        const warnings: Array<{ index: number; targetTerm: string; code: string; detail: string }> = [];
        const wordsBySetIdList = new Map<string, typeof workspace.words>();
        for (const w of workspace.words) {
          for (const membershipId of getWordSetIds(w)) {
            if (!wordsBySetIdList.has(membershipId)) wordsBySetIdList.set(membershipId, []);
            const bucket = wordsBySetIdList.get(membershipId)!;
            if (!bucket.some((item) => item.id === w.id)) bucket.push(w);
          }
        }
        dedupedIncoming.forEach((q, idx) => {
          if (q.type === 'multiple_choice_cloze' && (!Array.isArray(q.options) || q.options.length === 0)) {
            const setW = wordsBySetIdList.get(q.setId) || [];
            const tLower = String(q.targetTerm || '').trim().toLowerCase();
            const matchedW =
              setW.find((w) => w.id === q.wordId) ||
              setW.find((w) => w.term.trim().toLowerCase() === tLower);
            const targetPos = matchedW?.pos || '';
            const qPosGroups = new Set(normalizePosGroups(targetPos));
            if (qPosGroups.size > 0) {
              const samePosCount = setW.filter((w) => {
                if (w.term.trim().toLowerCase() === tLower) return false;
                return normalizePosGroups(w.pos).some((g) => qPosGroups.has(g));
              }).length;
              if (samePosCount < 3) {
                warnings.push({
                  index: dedupedOrigIndices[idx] ?? idx,
                  targetTerm: q.targetTerm,
                  code: 'INSUFFICIENT_SAME_POS_DISTRACTORS',
                  detail: `目標單字集同詞性（${targetPos}）干擾項僅 ${samePosCount} 個（不足 3 個），前端動態抽選項時會降級混用其他詞性。`,
                });
              }
            }
          }
        });

        if (isDryRun) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      dryRun: true,
                      wouldInsertCount: dedupedIncoming.length,
                      matchedItems: dedupedIncoming.slice(0, 20).map((q, posIdx) => {
                        const origIndex = dedupedOrigIndices[posIdx] ?? posIdx;
                        if (q.type === 'word_bank_cloze') {
                          return { index: origIndex, type: q.type, targetTerm: q.title };
                        }
                        const setW = wordsBySetIdList.get(q.setId) || [];
                        const qCands = new Set(getLemmaCandidates(String(q.targetTerm || '')));
                        const matchedW =
                          setW.find((w) => w.id === q.wordId) ||
                          setW.find((w) => w.term.trim().toLowerCase() === String(q.targetTerm || '').trim().toLowerCase()) ||
                          setW.find((w) => getLemmaCandidates(w.term).some((c) => qCands.has(c)));
                        return {
                          index: origIndex,
                          type: q.type,
                          targetTerm: q.targetTerm,
                          matchedBaseTerm: matchedW?.term || ('baseTerm' in q && q.baseTerm) || q.targetTerm,
                          wordId: matchedW?.id || q.wordId,
                        };
                      }),
                      skippedDuplicatesCount,
                      skippedDuplicates,
                      ...(skippedOverQuotaCount > 0 ? { skippedOverQuotaCount, skippedOverQuota } : {}),
                      rejectedItems: [],
                      ...(warnings.length > 0 ? { warnings } : {}),
                    }),
                  },
                ],
              },
            },
            { headers: CORS_HEADERS }
          );
        }

        if (dedupedIncoming.length > 0) {
          const saveRes = await saveMcpQuizzesToSubcollection(dedupedIncoming, false);
          if (!saveRes.ok) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                result: {
                  isError: true,
                  content: [{ type: 'text', text: `Firestore 寫入失敗: ${saveRes.error}` }],
                },
              },
              { headers: CORS_HEADERS }
            );
          }
        }

        // 預設保留單字集原本的分界線收納位置；僅在明確傳入 promoteToTop: true 時才置頂移至分界線之上
        const promoteToTop = args.promoteToTop === true;
        if (promoteToTop && dedupedIncoming.length > 0) {
          const touchedSetIds = new Set(dedupedIncoming.map((q) => q.setId));
          const promotedSets = workspace.wordSets.map((s) =>
            touchedSetIds.has(s.id) ? { ...s, belowDivider: false } : s
          );
          const reorderedSets = [
            ...promotedSets.filter((s) => touchedSetIds.has(s.id)),
            ...promotedSets.filter((s) => !touchedSetIds.has(s.id)),
          ];
          const promoteRes = await saveWorkspaceToFirestore({
            ...workspace,
            wordSets: reorderedSets,
            updatedAt: new Date().toISOString(),
          }, workspace);
          if (!promoteRes.ok) {
            return NextResponse.json(
              { jsonrpc: '2.0', id, error: { code: -32603, message: `題目已儲存，但置頂單字集失敗：${promoteRes.error}` } },
              { status: 500, headers: CORS_HEADERS }
            );
          }
        }

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    savedCount: dedupedIncoming.length,
                    skippedDuplicatesCount,
                    ...(skippedDuplicates.length > 0 ? { skippedDuplicates } : {}),
                    ...(skippedOverQuotaCount > 0 ? { skippedOverQuotaCount, skippedOverQuota } : {}),
                    ...(warnings.length > 0 ? { warnings } : {}),
                    promotedToTop: promoteToTop && dedupedIncoming.length > 0,
                  }),
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'update_quiz_items') {
        const rawUpdates = Array.isArray(args.updates) ? args.updates : [];
        if (rawUpdates.length === 0) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: 'updates 陣列不可為空。' },
            },
            { headers: CORS_HEADERS }
          );
        }

        const resolveSetId = (raw?: string): string | null => {
          if (!raw || !raw.trim()) return null;
          const key = raw.trim();
          const matched = workspace.wordSets.find(
            (s) => s.id === key || s.title.trim().toLowerCase() === key.toLowerCase()
          );
          return matched ? matched.id : null;
        };

        const sanitizeSingleSentenceBlank = (rawSentence: string) =>
          rawSentence
            .replace(/[a-zA-Z]*\{\{BLANK\}\}[a-zA-Z]*/g, '{{BLANK}}')
            .replace(/[a-zA-Z]*_{3,}[a-zA-Z]*/g, '{{BLANK}}')
            .trim();

        const subQuizzes = await loadMcpQuizzesFromSubcollection(true);
        const subMap = new Map(subQuizzes.map((q) => [q.id, q]));
        const mainIndexMap = new Map(workspace.quizBank.map((q, idx) => [q.id, idx]));
        const nextMainBank = [...workspace.quizBank];
        let mainBankModified = false;
        const subItemsToSave: QuizItem[] = [];
        const updatedSummary: Array<{ id: string; type: string; setId: string }> = [];
        const notFound: string[] = [];

        const mcLabels = ['A', 'B', 'C', 'D'] as const;

        for (const patch of rawUpdates as Array<Record<string, unknown>>) {
          const targetId = String(patch.quizId || patch.id || '').trim();
          if (!targetId) continue;

          const fromSub = subMap.get(targetId);
          const mainIdx = mainIndexMap.get(targetId);
          const existing = fromSub || (mainIdx !== undefined ? nextMainBank[mainIdx] : undefined);

          if (!existing) {
            notFound.push(targetId);
            continue;
          }

          const requestedSetId = typeof patch.setId === 'string' ? patch.setId.trim() : '';
          const resolvedRequestedSetId = requestedSetId ? resolveSetId(requestedSetId) : null;
          if (requestedSetId && !resolvedRequestedSetId) {
            return NextResponse.json(
              { jsonrpc: '2.0', id, error: { code: -32602, message: `找不到單字集：${requestedSetId}` } },
              { headers: CORS_HEADERS }
            );
          }
          const nextSetId = resolvedRequestedSetId || existing.setId;

          let nextItem: QuizItem;
          if (existing.type === 'word_bank_cloze') {
            const nextPassage =
              typeof patch.passage === 'string' && patch.passage.trim()
                ? patch.passage.trim()
                : existing.passage;
            nextItem = {
              ...existing,
              setId: nextSetId,
              title:
                typeof patch.title === 'string' && patch.title.trim()
                  ? patch.title.trim()
                  : existing.title,
              passage: nextPassage,
              options: Array.isArray(patch.options)
                ? (patch.options as typeof existing.options)
                : existing.options,
              answers: Array.isArray(patch.answers)
                ? (patch.answers as typeof existing.answers)
                : existing.answers,
              questionHash:
                typeof patch.passage === 'string' && patch.passage.trim()
                  ? computeQuestionHash(nextPassage)
                  : existing.questionHash,
            };
          } else if (existing.type === 'multiple_choice_cloze') {
            const nextSentence =
              typeof patch.sentence === 'string' && patch.sentence.trim()
                ? sanitizeSingleSentenceBlank(patch.sentence)
                : existing.sentence;
            const nextOptions = Array.isArray(patch.options)
              ? patch.options.slice(0, 4).map((o, optIdx) => {
                  const rawOpt = o as unknown;
                  if (typeof rawOpt === 'string') {
                    return { label: mcLabels[optIdx], term: rawOpt.trim() };
                  }
                  const obj = (rawOpt || {}) as Record<string, unknown>;
                  const rawLabel = String(obj.label || obj.letter || mcLabels[optIdx])
                    .replace(/[()]/g, '')
                    .trim()
                    .toUpperCase()
                    .slice(0, 1);
                  const label = (mcLabels.includes(rawLabel as (typeof mcLabels)[number])
                    ? rawLabel
                    : mcLabels[optIdx]) as 'A' | 'B' | 'C' | 'D';
                  const term = String(obj.term || obj.word || obj.text || obj.value || '').trim();
                  return { label, term };
                })
              : existing.options;
            const rawCorrect =
              typeof patch.correctLabel === 'string'
                ? patch.correctLabel.trim().toUpperCase()
                : '';
            const nextCorrectLabel = (mcLabels.includes(rawCorrect as (typeof mcLabels)[number])
              ? rawCorrect
              : existing.correctLabel) as 'A' | 'B' | 'C' | 'D';
            const nextComplexity =
              patch.complexity === 'simple' || patch.complexity === 'complex'
                ? patch.complexity
                : existing.complexity;

            nextItem = {
              ...existing,
              setId: nextSetId,
              sentence: nextSentence,
              options: nextOptions,
              correctLabel: nextCorrectLabel,
              targetTerm:
                typeof patch.targetTerm === 'string' && patch.targetTerm.trim()
                  ? patch.targetTerm.trim()
                  : existing.targetTerm,
              explanation:
                typeof patch.explanation === 'string' && patch.explanation.trim()
                  ? toTraditionalTW(patch.explanation.trim())
                  : existing.explanation,
              ...(nextComplexity ? { complexity: nextComplexity } : {}),
              questionHash:
                typeof patch.sentence === 'string' && patch.sentence.trim()
                  ? computeQuestionHash(nextSentence)
                  : existing.questionHash,
            };
          } else {
            const nextSentence =
              typeof patch.sentence === 'string' && patch.sentence.trim()
                ? sanitizeSingleSentenceBlank(patch.sentence)
                : existing.sentence;
            const nextComplexity =
              patch.complexity === 'simple' || patch.complexity === 'complex'
                ? patch.complexity
                : existing.complexity;

            nextItem = {
              ...existing,
              setId: nextSetId,
              sentence: nextSentence,
              targetTerm:
                typeof patch.targetTerm === 'string' && patch.targetTerm.trim()
                  ? patch.targetTerm.trim()
                  : existing.targetTerm,
              baseTerm:
                typeof patch.baseTerm === 'string' && patch.baseTerm.trim()
                  ? patch.baseTerm.trim()
                  : existing.baseTerm,
              pos:
                typeof patch.pos === 'string' && patch.pos.trim()
                  ? patch.pos.trim()
                  : existing.pos,
              chineseHint:
                typeof patch.chineseHint === 'string' && patch.chineseHint.trim()
                  ? patch.chineseHint.trim()
                  : existing.chineseHint,
              explanation:
                typeof patch.explanation === 'string' && patch.explanation.trim()
                  ? toTraditionalTW(patch.explanation.trim())
                  : existing.explanation,
              ...(nextComplexity ? { complexity: nextComplexity } : {}),
              questionHash:
                typeof patch.sentence === 'string' && patch.sentence.trim()
                  ? computeQuestionHash(nextSentence)
                  : existing.questionHash,
            };
          }

          if (nextItem.type === 'multiple_choice_cloze') {
            const validationError = validateMultipleChoiceCloze(
              nextItem.options,
              nextItem.correctLabel,
              nextItem.targetTerm
            );
            if (validationError) {
              return NextResponse.json(
                {
                  jsonrpc: '2.0',
                  id,
                  error: {
                    code: -32602,
                    message: `題目「${nextItem.id}」無法更新：${validationError}，未更新題目。`,
                  },
                },
                { headers: CORS_HEADERS }
              );
            }
          }

          if (nextItem.type === 'word_bank_cloze') {
            const targetWords = workspace.words.filter((word) => wordBelongsToSet(word, nextItem.setId));
            const rebound = rebindWordBankCloze(nextItem.options, nextItem.answers, targetWords);
            if (rebound.error) {
              return NextResponse.json(
                {
                  jsonrpc: '2.0',
                  id,
                  error: {
                    code: -32602,
                    message: `題目「${nextItem.id}」無法更新：${rebound.error}，未更新題目。`,
                  },
                },
                { headers: CORS_HEADERS }
              );
            }
            nextItem = {
              ...nextItem,
              options: rebound.options,
              answers: rebound.answers,
            };
          }

          if ('targetTerm' in nextItem && existing.type !== 'word_bank_cloze' &&
              (nextItem.setId !== existing.setId ||
                nextItem.targetTerm !== existing.targetTerm ||
                ('pos' in nextItem && 'pos' in existing && nextItem.pos !== existing.pos))) {
            const targetWords = workspace.words.filter((word) => wordBelongsToSet(word, nextItem.setId));
            const sourceWord = workspace.words.find((word) => word.id === existing.wordId);
            const targetPos = 'pos' in nextItem
              ? String(nextItem.pos || '')
              : String(sourceWord?.pos || '');
            const lookupTerm = 'baseTerm' in nextItem && String(nextItem.baseTerm || '').trim()
              ? String(nextItem.baseTerm)
              : String(nextItem.targetTerm || '');
            const reboundWordId = findWordIdForClozeOption(
              targetWords,
              lookupTerm,
              targetPos,
              existing.setId === nextItem.setId ? existing.wordId : undefined
            );
            if (!reboundWordId) {
              return NextResponse.json(
                { jsonrpc: '2.0', id, error: { code: -32602, message: `目標單字集「${nextItem.setId}」找不到目標單字「${nextItem.targetTerm}」，未更新題目。` } },
                { headers: CORS_HEADERS }
              );
            }
            nextItem = { ...nextItem, wordId: reboundWordId };
          }

          // If a legacy/main-bank duplicate exists, update it as well as the
          // subcollection copy so stale content cannot reappear after cleanup.
          if (fromSub) {
            subMap.set(targetId, nextItem);
            subItemsToSave.push(nextItem);
          }
          if (mainIdx !== undefined) {
            nextMainBank[mainIdx] = nextItem;
            mainBankModified = true;
          }
          updatedSummary.push({ id: nextItem.id, type: nextItem.type, setId: nextItem.setId });
        }

        if (subItemsToSave.length > 0) {
          const subRes = await saveMcpQuizzesToSubcollection(subItemsToSave);
          if (!subRes.ok) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                error: { code: -32603, message: `更新題庫子集合失敗: ${subRes.error}` },
              },
              { status: 500, headers: CORS_HEADERS }
            );
          }
        }

        if (mainBankModified) {
          const mainRes = await saveWorkspaceToFirestore({
            ...workspace,
            quizBank: nextMainBank,
            updatedAt: new Date().toISOString(),
          }, workspace);
          if (!mainRes.ok) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                error: { code: -32603, message: `更新主題庫失敗: ${mainRes.error}` },
              },
              { status: 500, headers: CORS_HEADERS }
            );
          }
        }

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    updatedCount: updatedSummary.length,
                    updatedQuizzes: updatedSummary,
                    notFound,
                  }),
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'delete_quiz_items') {
        let quizIds: string[] = Array.isArray(args.quizIds)
          ? Array.from(
              new Set<string>(
                args.quizIds
                  .map((x: unknown) => String(x ?? '').trim())
                  .filter((value: string) => value.length > 0)
              )
            )
          : [];
        const filterObj =
          args.filter && typeof args.filter === 'object' ? (args.filter as Record<string, unknown>) : null;
        const allSubQuizzes = await loadMcpQuizzesFromSubcollection(true);
        if (quizIds.length === 0 && filterObj) {
          const subQ = allSubQuizzes;
          const answeredSet = new Set(
            (workspace.practiceLogs || []).map((l) => l.questionHash).filter((h): h is string => Boolean(h && h.trim()))
          );
          const archivedSet = new Set(
            Object.entries(workspace.settings?.questionRatings || {})
              .filter(([, sc]) => sc >= 4)
              .map(([h]) => h)
          );
          const allStoredQuizzes = Array.from(
            new Map([...workspace.quizBank, ...subQ].map((quiz) => [quiz.id, quiz])).values()
          );
          let matched = allStoredQuizzes;
          if (typeof filterObj.setId === 'string' && filterObj.setId.trim()) {
            const ms = resolveWordSet(workspace.wordSets, filterObj.setId);
            if (!ms) {
              return NextResponse.json(
                {
                  jsonrpc: '2.0',
                  id,
                  result: { isError: true, content: [{ type: 'text', text: `找不到單字集：${filterObj.setId}` }] },
                },
                { headers: CORS_HEADERS }
              );
            }
            matched = matched.filter((q) => q.setId === ms.id);
          }
          if (typeof filterObj.type === 'string' && filterObj.type.trim()) {
            const ft = filterObj.type.trim();
            if (ft === 'other') {
              matched = matched.filter(
                (q) =>
                  q.type !== 'word_bank_cloze' &&
                  q.type !== 'multiple_choice_cloze' &&
                  q.type !== 'letter_hint_cloze'
              );
            } else {
              matched = matched.filter((q) => q.type === ft);
            }
          }
          if (typeof filterObj.targetTerm === 'string' && filterObj.targetTerm.trim()) {
            const cands = new Set(getLemmaCandidates(filterObj.targetTerm));
            matched = matched.filter((q) => {
              if (q.type === 'word_bank_cloze') {
                return (q.answers || []).some((answer) => {
                  const raw = typeof answer === 'string'
                    ? answer
                    : answer && typeof answer === 'object'
                      ? String(
                          (answer as unknown as Record<string, unknown>).term ||
                          (answer as unknown as Record<string, unknown>).word ||
                          (answer as unknown as Record<string, unknown>).answer ||
                          (answer as unknown as Record<string, unknown>).text ||
                          (answer as unknown as Record<string, unknown>).value ||
                          ''
                        )
                      : '';
                  const term = raw.replace(/^(?:\([A-J]\)\s*|[A-J][\.\)\:：]\s*|[A-J]\s+)/, '').trim();
                  return term !== '' && getLemmaCandidates(term).some((candidate) => cands.has(candidate));
                });
              }
              const term = String(q.targetTerm || '');
              return term !== '' && getLemmaCandidates(term).some((candidate) => cands.has(candidate));
            });
          }
          if (typeof filterObj.isAnswered === 'boolean') {
            matched = matched.filter(
              (q) => Boolean(q.questionHash && answeredSet.has(q.questionHash)) === filterObj.isAnswered
            );
          }
          if (typeof filterObj.isArchived === 'boolean') {
            matched = matched.filter((q) => archivedSet.has(q.questionHash) === filterObj.isArchived);
          }
          quizIds = matched.map((q) => q.id);
        }

        if (args.dryRun === true) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      dryRun: true,
                      wouldDeleteCount: quizIds.length,
                      sampleIds: quizIds.slice(0, 20),
                    }),
                  },
                ],
              },
            },
            { headers: CORS_HEADERS }
          );
        }

        if (quizIds.length === 0) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [{ type: 'text', text: '沒有符合條件的題目可刪除（請提供 quizIds 或 filter）。' }],
              },
            },
            { headers: CORS_HEADERS }
          );
        }

        const delRes = await deleteMcpQuizzesFromSubcollection(quizIds);
        if (!delRes.ok) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              error: { code: -32603, message: `刪除失敗: ${delRes.error}` },
            },
            { headers: CORS_HEADERS }
          );
        }

        const deleteIdSet = new Set(quizIds);
        const subDeletedCount = allSubQuizzes.filter((quiz) => deleteIdSet.has(quiz.id)).length;
        const nextMainBank = workspace.quizBank.filter((quiz) => !deleteIdSet.has(quiz.id));
        const mainDeletedCount = workspace.quizBank.length - nextMainBank.length;
        if (mainDeletedCount > 0) {
          const mainRes = await saveWorkspaceToFirestore(
            { ...workspace, quizBank: nextMainBank, updatedAt: new Date().toISOString() },
            workspace
          );
          if (!mainRes.ok) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                error: { code: -32603, message: `子集合題目已刪除，但主題庫更新失敗：${mainRes.error}` },
              },
              { status: 500, headers: CORS_HEADERS }
            );
          }
        }
        const allStoredQuizzes = Array.from(
          new Map([...workspace.quizBank, ...allSubQuizzes].map((quiz) => [quiz.id, quiz])).values()
        );
        const deletedQuizzes = allStoredQuizzes.filter((quiz) => deleteIdSet.has(quiz.id));
        const retainedQuestionHashes = new Set(
          allStoredQuizzes
            .filter((quiz) => !deleteIdSet.has(quiz.id))
            .map((quiz) => quiz.questionHash)
            .filter(Boolean)
        );
        const questionHashesToRemove = new Set(
          deletedQuizzes
            .map((quiz) => quiz.questionHash)
            .filter((hash) => Boolean(hash) && !retainedQuestionHashes.has(hash))
        );
        if (questionHashesToRemove.size > 0) {
          const ratingsRes = await updateWorkspaceTransaction((current) => {
            if (!current) return { error: '找不到工作區資料。' };
            if (!current.settings?.questionRatings) return { next: current, result: undefined };
            const questionRatings = Object.fromEntries(
              Object.entries(current.settings.questionRatings).filter(([hash]) => !questionHashesToRemove.has(hash))
            );
            return {
              next: { ...current, settings: { ...current.settings, questionRatings }, updatedAt: new Date().toISOString() },
              result: undefined,
            };
          });
          if (!ratingsRes.ok) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                error: { code: -32603, message: `題目已刪除，但評分紀錄清理失敗，請重試：${ratingsRes.error || 'Firestore transaction failed'}` },
              },
              { status: 500, headers: CORS_HEADERS }
            );
          }
        }
        const deletedCount = new Set(deletedQuizzes.map((quiz) => quiz.id)).size;

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: `已成功從題庫刪除 ${deletedCount} 筆題目（主題庫 ${mainDeletedCount}、子集合 ${subDeletedCount}）。`,
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'move_quiz_items') {
        const quizIds = Array.isArray(args.quizIds)
          ? Array.from(new Set((args.quizIds as unknown[]).map((v) => String(v || '').trim()).filter(Boolean)))
          : [];
        const rawTargetSet = String(args.targetSetId || '').trim();
        if (quizIds.length === 0 || !rawTargetSet) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: '請提供 quizIds 陣列與 targetSetId。' },
            },
            { headers: CORS_HEADERS }
          );
        }

        const targetSet = workspace.wordSets.find(
          (s) => s.id === rawTargetSet || s.title.trim().toLowerCase() === rawTargetSet.toLowerCase()
        );
        if (!targetSet) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: `找不到目標單字集：${rawTargetSet}` },
            },
            { headers: CORS_HEADERS }
          );
        }

        const targetWords = workspace.words.filter((w) => wordBelongsToSet(w, targetSet.id));
        const targetTerms = buildTermSet(targetWords);
        const subQuizzes = await loadMcpQuizzesFromSubcollection(true);
        const subMap = new Map(subQuizzes.map((q) => [q.id, q]));
        const mainIndexMap = new Map(workspace.quizBank.map((q, idx) => [q.id, idx]));
        const nextMainBank = [...workspace.quizBank];
        let mainBankModified = false;
        const subItemsToSave: QuizItem[] = [];
        const movedIds: string[] = [];
        const notFoundIds: string[] = [];

        for (const qid of quizIds) {
          const fromSub = subMap.get(qid);
          const mainIdx = mainIndexMap.get(qid);
          const existing = fromSub || (mainIdx !== undefined ? nextMainBank[mainIdx] : undefined);
          if (!existing) {
            notFoundIds.push(qid);
            continue;
          }

          let updated: QuizItem;
          if (existing.type === 'word_bank_cloze') {
            const rebound = rebindWordBankCloze(existing.options, existing.answers, targetWords);
            if (rebound.error) {
              return NextResponse.json(
                {
                  jsonrpc: '2.0',
                  id,
                  error: {
                    code: -32602,
                    message: `題目「${existing.id}」無法搬移至「${targetSet.title}」：${rebound.error}，未搬移題目。`,
                  },
                },
                { headers: CORS_HEADERS }
              );
            }
            updated = {
              ...existing,
              setId: targetSet.id,
              options: rebound.options,
              answers: rebound.answers,
            };
          } else {
            const sourceWord = workspace.words.find((word) => word.id === existing.wordId);
            const targetPos = 'pos' in existing
              ? String(existing.pos || '')
              : String(sourceWord?.pos || '');
            const lookupTerm = 'baseTerm' in existing && String(existing.baseTerm || '').trim()
              ? String(existing.baseTerm)
              : String(existing.targetTerm || '');
            const reboundWordId = findWordIdForClozeOption(
              targetWords,
              lookupTerm,
              targetPos
            );
            if (!reboundWordId) {
              return NextResponse.json(
                {
                  jsonrpc: '2.0',
                  id,
                  error: {
                    code: -32602,
                    message: `目標單字集「${targetSet.title}」找不到題目「${existing.targetTerm}」對應的單字，未搬移題目。`,
                  },
                },
                { headers: CORS_HEADERS }
              );
            }
            updated = { ...existing, setId: targetSet.id, wordId: reboundWordId };
          }

          if (updated.type === 'multiple_choice_cloze') {
            const choiceError = validateMultipleChoiceCloze(
              updated.options,
              updated.correctLabel,
              updated.targetTerm
            );
            if (choiceError) {
              return NextResponse.json(
                {
                  jsonrpc: '2.0',
                  id,
                  error: {
                    code: -32602,
                    message: `題目「${updated.id}」無法搬移：${choiceError}，未搬移題目。`,
                  },
                },
                { headers: CORS_HEADERS }
              );
            }
          }

          const validationError = validateQuizAgainstTerms(
            updated as unknown as Record<string, unknown>,
            targetTerms
          );
          if (validationError) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                error: {
                  code: -32602,
                  message: `題目「${existing.id}」無法搬移至「${targetSet.title}」：${validationError}`,
                },
              },
              { headers: CORS_HEADERS }
            );
          }

          // Keep duplicate copies in the main bank and quiz subcollection aligned.
          if (fromSub) subItemsToSave.push(updated);
          if (mainIdx !== undefined) {
            nextMainBank[mainIdx] = updated;
            mainBankModified = true;
          }
          movedIds.push(qid);
        }

        if (subItemsToSave.length > 0) {
          const subRes = await saveMcpQuizzesToSubcollection(subItemsToSave);
          if (!subRes.ok) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                error: { code: -32603, message: `批次搬移失敗: ${subRes.error}` },
              },
              { status: 500, headers: CORS_HEADERS }
            );
          }
        }

        if (mainBankModified) {
          const mainRes = await saveWorkspaceToFirestore({
            ...workspace,
            quizBank: nextMainBank,
            updatedAt: new Date().toISOString(),
          }, workspace);
          if (!mainRes.ok) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                error: { code: -32603, message: `批次搬移主題庫失敗: ${mainRes.error}` },
              },
              { status: 500, headers: CORS_HEADERS }
            );
          }
        }

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    targetSetId: targetSet.id,
                    targetSetTitle: targetSet.title,
                    movedCount: movedIds.length,
                    notFoundCount: notFoundIds.length,
                    notFoundIds,
                  }),
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      return null;
}
