import { NextRequest, NextResponse } from 'next/server';
import {
  loadWorkspaceFromFirestore,
  saveWorkspaceToFirestore,
  updateWorkspaceTransaction,
  saveMcpQuizzesToSubcollection,
  deleteMcpQuizzesFromSubcollection,
  loadMcpQuizzesFromSubcollection,
  migrateLegacyQuizzesToBuckets,
} from '@/lib/firestoreSync';
import {
  INITIAL_WORD_SETS,
  INITIAL_WORDS,
  INITIAL_PRACTICE_LOGS,
  INITIAL_QUIZ_BANK,
  INITIAL_USER_SETTINGS,
} from '@/lib/seedData';
import { analyzeWordPriority, getSentenceComplexity } from '@/lib/quizEngine';
import { computeQuestionHash } from '@/lib/masking';
import { buildTermSet, validateQuizAgainstTerms } from '@/lib/quizValidation';
import { getCanonicalPhraseKeys } from '@/lib/textUtils';
import { toTraditionalTW } from '@/lib/zhConvert';
import { QuizItem } from '@/types/vocu';

import {
  normalizePhraseFormula,
  getLemmaCandidates,
  matchTermInMap,
  resolveWordSet,
  normalizePosGroups,
  CORS_HEADERS,
} from './helpers';
import { handleIssueTool } from './handlers/issues';
import { handleWordSetReadAndConvert } from './handlers/wordSets';
import { handleWordQueryTool } from './handlers/wordQueries';
import { handleQuizReadTool } from './handlers/quizRead';

export const maxDuration = 30;

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

export async function GET() {
  return NextResponse.json(
    {
      name: 'vocu-mcp-server',
      version: '1.4.0',
      protocol: 'Model Context Protocol (JSON-RPC 2.0 over HTTP)',
      firebaseProjectId: 'vocu-f0d55',
      status: 'ready',
      tools: [
        'get_word_sets',
        'find_word',
        'get_used_words',
        'check_question_hash',
        'push_quiz_items',
        'update_quiz_items',
        'move_quiz_items',
        'audit_quiz_set_assignments',
        'get_quiz_items',
        'get_archived_quizzes',
        'audit_quiz_quality',
        'diff_word_sets',
        'delete_quiz_items',
        'create_word_set',
        'update_word_set',
        'delete_word_set',
        'add_words',
        'merge_word_sets',
        'migrate_quizzes_to_buckets',
        'update_words',
        'delete_words',
      ],
    },
    { headers: CORS_HEADERS }
  );
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { id, method, params } = body;

    if (method === 'initialize') {
      return NextResponse.json(
        {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: {
              tools: {},
            },
            serverInfo: {
              name: 'Vocu MCP Server',
              version: '1.2.0',
            },
          },
        },
        { headers: CORS_HEADERS }
      );
    }

    if (method === 'notifications/initialized') {
      return NextResponse.json({ jsonrpc: '2.0', id, result: {} }, { headers: CORS_HEADERS });
    }

    if (method === 'tools/list') {
      return NextResponse.json(
        {
          jsonrpc: '2.0',
          id,
          result: {
            tools: [
              {
                name: 'vocu',
                description: [
                  'Vocu 萬能工具：透過 action 執行所有單字集、單字、學習狀態、題庫與稽核操作。額外參數可直接放頂層或 params 內。',
                  '【選用指南】',
                  '• 看單字集清單／釘選(pinned)／分界線(belowDivider)／題數統計 → get_word_sets（預設排除分界線以下，要看全部加 excludeBelowDivider:false）',
                  '• 新增／修改／刪除／合併／比較單字集 → create_word_set / update_word_set / delete_word_set / merge_word_sets / diff_word_sets',
                  '• 搜尋／新增／修改／刪除單字 → find_word / add_words / update_words / delete_words',
                  '• 只查已出過題的單字清單與次數 → get_used_words（不含題幹！）',
                  '• 看完整題幹、選項與答案 → get_quiz_items（務必帶 fields:"full" 或 "review"；要含分界線下帶 excludeBelowDivider:false；可篩 isAnswered:true 與 sortBy:"answeredAt"）',
                  '• 看已封存題目 → get_archived_quizzes；查 questionHash 是否重複 → check_question_hash',
                  '• 新增／修改／搬移／刪除題目 → push_quiz_items / update_quiz_items / move_quiz_items / delete_quiz_items',
                  '• 檢查使用者回報的問題（含答對錯與答案）→ get_reported_issues，修好後 → resolve_reported_issue',
                  '• 題庫品質／分類稽核 → audit_quiz_quality / audit_quiz_set_assignments',
                  '• 將單字集釋義批次簡轉繁（台灣正體）→ convert_set_to_traditional（可傳 setId，含子集；不傳則轉全部）',
                ].join('\n'),
                inputSchema: {
                  type: 'object',
                  properties: {
                    action: {
                      type: 'string',
                      enum: [
                        'get_word_sets',
                        'create_word_set',
                        'update_word_set',
                        'delete_word_set',
                        'merge_word_sets',
                        'diff_word_sets',
                        'find_word',
                        'add_words',
                        'update_words',
                        'delete_words',
                        'convert_set_to_traditional',
                        'get_used_words',
                        'check_question_hash',
                        'get_quiz_items',
                        'get_archived_quizzes',
                        'push_quiz_items',
                        'update_quiz_items',
                        'move_quiz_items',
                        'delete_quiz_items',
                        'audit_quiz_quality',
                        'audit_quiz_set_assignments',
                        'migrate_quizzes_to_buckets',
                        'get_reported_issues',
                        'resolve_reported_issue',
                        'report_quiz_issue',
                      ],
                      description: '要執行的操作名稱',
                    },
                    params: {
                      type: 'object',
                      description: '該 action 所需的參數物件（例如 setId, title, words, items, term, offset, limit 等）',
                      additionalProperties: true,
                    },
                  },
                  required: ['action'],
                  additionalProperties: true,
                },
              },
            ],
          },
        },
        { headers: CORS_HEADERS }
      );
    }

    if (method === 'tools/call') {
      const rawToolName = params?.name;
      const rawArgs = params?.arguments || {};
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const args: any =
        rawToolName === 'vocu' && rawArgs.params && typeof rawArgs.params === 'object'
          ? { ...rawArgs, ...rawArgs.params }
          : rawArgs;

      // 支援萬能工具 vocu、5 個分組工具與 22 個舊工具名稱
      const GROUPED_TOOL_MAP: Record<string, Record<string, string>> = {
        manage_word_sets: {
          list: 'get_word_sets',
          create: 'create_word_set',
          update: 'update_word_set',
          delete: 'delete_word_set',
          merge: 'merge_word_sets',
          diff: 'diff_word_sets',
        },
        manage_words: {
          find: 'find_word',
          add: 'add_words',
          update: 'update_words',
          delete: 'delete_words',
        },
        get_study_status: {
          used_words: 'get_used_words',
          check_hash: 'check_question_hash',
        },
        manage_quizzes: {
          list: 'get_quiz_items',
          archived: 'get_archived_quizzes',
          push: 'push_quiz_items',
          update: 'update_quiz_items',
          move: 'move_quiz_items',
          delete: 'delete_quiz_items',
        },
        audit_quizzes: {
          quality: 'audit_quiz_quality',
          set_assignments: 'audit_quiz_set_assignments',
          migrate_buckets: 'migrate_quizzes_to_buckets',
        },
      };
      const toolName =
        rawToolName === 'vocu'
          ? String(rawArgs.action || '')
          : (rawToolName && GROUPED_TOOL_MAP[rawToolName]?.[String(rawArgs.action || '')]) ||
            rawToolName;

      const issueRes = await handleIssueTool(toolName, args, id);
      if (issueRes) return issueRes;

      const usesOwnTransaction =
        toolName === 'add_words' ||
        toolName === 'merge_word_sets' ||
        toolName === 'migrate_quizzes_to_buckets';
      const workspace = (!usesOwnTransaction && (await loadWorkspaceFromFirestore())) || {
        wordSets: INITIAL_WORD_SETS,
        words: INITIAL_WORDS,
        practiceLogs: INITIAL_PRACTICE_LOGS,
        quizBank: INITIAL_QUIZ_BANK,
        settings: INITIAL_USER_SETTINGS,
        updatedAt: new Date().toISOString(),
      };

      const wsRes = await handleWordSetReadAndConvert(toolName, args, id, workspace);
      if (wsRes) return wsRes;

      const wqRes = await handleWordQueryTool(toolName, args, id, workspace);
      if (wqRes) return wqRes;

      const qrRes = await handleQuizReadTool(toolName, args, id, workspace);
      if (qrRes) return qrRes;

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
        for (const w of workspace.words) {
          if (!wordsBySetId.has(w.setId)) wordsBySetId.set(w.setId, new Set());
          wordsBySetId.get(w.setId)!.add(w.term.trim().toLowerCase());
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
            lemmaTerms = buildTermSet(workspace.words.filter((w) => w.setId === targetSetId));
            lemmaTermsCache.set(targetSetId, lemmaTerms);
          }
          const verr = validateQuizAgainstTerms(item as unknown as Record<string, unknown>, lemmaTerms);
          if (verr) {
            rejectedByMissingWord++;
            if (rejectedItems.length < 20) {
              const reasonCode = verr.includes('選項') ? 'OPTION_NOT_IN_SET' : 'TARGET_NOT_IN_SET';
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
                    raw && typeof raw === 'object' ? String(raw.explanation || '').trim() : '';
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
              const setWords = workspace.words.filter((w) => w.setId === targetSetId);
              const findSetWord = (t: string) => {
                const cands = new Set(getLemmaCandidates(t));
                return setWords.find((w) => getLemmaCandidates(w.term).some((c) => cands.has(c)));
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
                  wordId: matchedW?.id || `w-auto-${ansIdx}`,
                  term: ansTerm || matchedW?.term || '',
                  pos: matchedW?.pos || 'n.',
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
                  wordId: matchedW?.id || `w-auto-${ansIdx}`,
                  term: ansTerm,
                  explanation: String(obj.explanation || '').trim(),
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
                  if (typeof raw === 'string') return raw.replace(/^(?:\([A-J]\)\s*|[A-J][\.\)\:]\s*|[A-J]\s+)/i, '').trim().toLowerCase();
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
                const matched =
                  allowedTerms.has(optTerm) ||
                  getLemmaCandidates(optTerm).some((c) => allowedTerms.has(c));
                if (!matched) {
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
                term = raw.replace(/^(?:\([A-J]\)\s*|[A-J][\.\)\:]\s*|[A-J]\s+)/i, '').trim().toLowerCase();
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
              const aTerm = String(aObj.term || aObj.word || aObj.text || '').replace(/^(?:\([A-J]\)\s*|[A-J][\.\)\:]\s*|[A-J]\s+)/i, '').trim().toLowerCase();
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
              if (aTerm && optTermForLetter && aTerm !== optTermForLetter) {
                return NextResponse.json(
                  {
                    jsonrpc: '2.0',
                    id,
                    error: {
                      code: -32602,
                      message: `Pre-save validation failed (第 ${i + 1} 題 第 ${bNum} 格): answers 中的 optionLetter (${aLetter}) 對應到 options 的 "${optTermForLetter}"，但 answers.term 卻是 "${aTerm}"（選項洗牌後未同步更新答案代號）。請確保 optionLetter 與 options 完全一致。`,
                    },
                  },
                  { headers: CORS_HEADERS }
                );
              }
            }
          } else {
            // 單句題型 (letter_hint_cloze / multiple_choice_cloze) 嚴格校驗
            const explanation = String(item.explanation || '').trim();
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
                  const t = extractMcTerm(o).toLowerCase();
                  if (t && !allowedTerms.has(t)) {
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
                    (w) => w.setId === resolvedSetId && w.term.trim().toLowerCase() === targetKey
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
            setId: resolvedSetId,
            id: item.id || `quiz-mcp-${Date.now()}-${idx}`,
            questionHash:
              item.questionHash ||
              computeQuestionHash(String(fallbackText || `${Date.now()}-${idx}`)),
            createdAt: item.createdAt || new Date().toISOString(),
            source: item.source || ('mcp_agent' as const),
          };
        });

        // Built-in questionHash dedup (same normalization as check_question_hash)
        const existingSubQuizzes = await loadMcpQuizzesFromSubcollection();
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

        const maxQuizzesPerTerm =
          typeof args.maxQuizzesPerTerm === 'number' && args.maxQuizzesPerTerm > 0
            ? Math.floor(args.maxQuizzesPerTerm)
            : Infinity;
        const maxGlobalQuizzesPerTerm =
          typeof args.maxGlobalQuizzesPerTerm === 'number' && args.maxGlobalQuizzesPerTerm > 0
            ? Math.floor(args.maxGlobalQuizzesPerTerm)
            : Infinity;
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
          if (!wordsBySetIdList.has(w.setId)) wordsBySetIdList.set(w.setId, []);
          wordsBySetIdList.get(w.setId)!.push(w);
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
                  index: idx,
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
          const saveRes = await saveMcpQuizzesToSubcollection(dedupedIncoming);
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
          await saveWorkspaceToFirestore({
            ...workspace,
            wordSets: reorderedSets,
            updatedAt: new Date().toISOString(),
          });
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

        const subQuizzes = await loadMcpQuizzesFromSubcollection();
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

          const nextSetId =
            typeof patch.setId === 'string' && patch.setId.trim()
              ? resolveSetId(patch.setId) || existing.setId
              : existing.setId;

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
                  ? patch.explanation.trim()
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
                  ? patch.explanation.trim()
                  : existing.explanation,
              ...(nextComplexity ? { complexity: nextComplexity } : {}),
              questionHash:
                typeof patch.sentence === 'string' && patch.sentence.trim()
                  ? computeQuestionHash(nextSentence)
                  : existing.questionHash,
            };
          }

          if (fromSub) {
            subMap.set(targetId, nextItem);
            subItemsToSave.push(nextItem);
          } else if (mainIdx !== undefined) {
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
          });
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

      if (toolName === 'add_words') {
        const rawSetId = typeof args.setId === 'string' && args.setId.trim() ? args.setId.trim() : '';
        const incomingWords = Array.isArray(args.words) ? args.words : [];
        const promoteToTop = args.promoteToTop === true;
        const nowTs = Date.now();
        const randSuffix = Math.random().toString(36).slice(2, 7);

        const txRes = await updateWorkspaceTransaction((current) => {
          const baseWorkspace = current || {
            wordSets: INITIAL_WORD_SETS,
            words: INITIAL_WORDS,
            practiceLogs: INITIAL_PRACTICE_LOGS,
            quizBank: INITIAL_QUIZ_BANK,
            settings: INITIAL_USER_SETTINGS,
            updatedAt: new Date().toISOString(),
          };
          if (!rawSetId) {
            return { error: '請指定目標單字集 setId（支援單字集 ID 或精確名稱），不可省略。' };
          }
          const matchedSet = resolveWordSet(baseWorkspace.wordSets, rawSetId);
          if (!matchedSet) {
            return { error: `找不到單字集：${rawSetId}（請傳入單字集 ID 或精確名稱）` };
          }
          const targetSetId = matchedSet.id;

          const existingKeys = new Set<string>();
          for (const ew of baseWorkspace.words) {
            if (ew.setId !== targetSetId) continue;
            for (const k of getCanonicalPhraseKeys(ew.term)) existingKeys.add(k);
          }

          const skippedDuplicates: Array<{ term: string; matchedKey: string }> = [];
          const created: Array<{
            id: string;
            setId: string;
            term: string;
            pos: string;
            definition: string;
            wrongCount: number;
            consecutiveCorrect: number;
            lastSeenAt: null;
          }> = [];

          incomingWords
            .filter((w: { term?: string; definition?: string }) => w?.term && w?.definition)
            .forEach((w: { term: string; pos?: string; definition: string }, idx: number) => {
              const cleanTerm = String(w.term).trim();
              const keys = getCanonicalPhraseKeys(cleanTerm);
              const dupKey = keys.find((k) => existingKeys.has(k));
              if (dupKey) {
                skippedDuplicates.push({ term: cleanTerm, matchedKey: dupKey });
                return;
              }
              for (const k of keys) existingKeys.add(k);
              created.push({
                id: `w-mcp-${nowTs}-${randSuffix}-${idx}`,
                setId: targetSetId,
                term: cleanTerm,
                pos: String(w.pos || 'n.').trim(),
                definition: String(w.definition).trim(),
                wrongCount: 0,
                consecutiveCorrect: 0,
                lastSeenAt: null,
              });
            });

          const updatedWords = [...created, ...baseWorkspace.words];
          let nextWordSets = baseWorkspace.wordSets;
          if (promoteToTop) {
            const promotedSets = baseWorkspace.wordSets.map((s) =>
              s.id === targetSetId ? { ...s, belowDivider: false } : s
            );
            nextWordSets = [
              ...promotedSets.filter((s) => s.id === targetSetId),
              ...promotedSets.filter((s) => s.id !== targetSetId),
            ];
          }
          const totalWordsInSet = updatedWords.filter((w) => w.setId === targetSetId).length;
          return {
            next: {
              ...baseWorkspace,
              wordSets: nextWordSets,
              words: updatedWords,
              updatedAt: new Date().toISOString(),
            },
            result: {
              targetSetId,
              addedCount: created.length,
              skippedDuplicateCount: skippedDuplicates.length,
              skippedDuplicates,
              totalWordsInSet,
            },
          };
        });

        if (!txRes.ok || !txRes.result) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: `Firestore 寫入失敗（單字未儲存）: ${txRes.error || '未知錯誤'}`,
                  },
                ],
              },
            },
            { headers: CORS_HEADERS }
          );
        }

        const { targetSetId, addedCount, totalWordsInSet } = txRes.result;
        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: promoteToTop
                    ? `成功新增 ${addedCount} 筆單字至單字集 (${targetSetId})，目前該單字集實際總字數為 ${totalWordsInSet} 筆，並已將該單字集置於分界線之上。`
                    : `成功新增 ${addedCount} 筆單字至單字集 (${targetSetId})，目前該單字集實際總字數為 ${totalWordsInSet} 筆（已保留單字集原本的分界線位置）。`,
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'merge_word_sets') {
        const rawSourceIds = Array.isArray(args.sourceSetIds)
          ? args.sourceSetIds.map((s: unknown) => String(s || '').trim()).filter(Boolean)
          : [];
        const rawTargetId = typeof args.targetSetId === 'string' ? args.targetSetId.trim() : '';
        const deduplicate = args.deduplicate !== false;
        const promoteToTop = args.promoteToTop === true;

        if (!rawTargetId || rawSourceIds.length === 0) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: '必須提供 sourceSetIds（非空陣列）與 targetSetId' },
            },
            { status: 400, headers: CORS_HEADERS }
          );
        }

        const nowTs = Date.now();
        const randSuffix = Math.random().toString(36).slice(2, 7);

        const txRes = await updateWorkspaceTransaction((current) => {
          const baseWorkspace = current || {
            wordSets: INITIAL_WORD_SETS,
            words: INITIAL_WORDS,
            practiceLogs: INITIAL_PRACTICE_LOGS,
            quizBank: INITIAL_QUIZ_BANK,
            settings: INITIAL_USER_SETTINGS,
            updatedAt: new Date().toISOString(),
          };

          const findSet = (ref: string) =>
            baseWorkspace.wordSets.find(
              (s) => s.id === ref || s.title.trim().toLowerCase() === ref.toLowerCase()
            );

          const targetSet = findSet(rawTargetId);
          if (!targetSet) {
            return { error: `找不到目標單字集：${rawTargetId}` };
          }

          const existingTerms = new Set(
            baseWorkspace.words
              .filter((w) => w.setId === targetSet.id)
              .map((w) => w.term.trim().toLowerCase())
          );

          const created: typeof baseWorkspace.words = [];
          const breakdown: Array<{
            sourceSetId: string;
            sourceTitle: string;
            originalCount: number;
            addedCount: number;
            skippedDuplicates: string[];
          }> = [];
          const notFoundSources: string[] = [];

          let idxCounter = 0;
          for (const srcRef of rawSourceIds) {
            const srcSet = findSet(srcRef);
            if (!srcSet) {
              notFoundSources.push(srcRef);
              continue;
            }
            if (srcSet.id === targetSet.id) continue;

            const srcWords = baseWorkspace.words.filter((w) => w.setId === srcSet.id);
            let addedCount = 0;
            const skippedDuplicates: string[] = [];

            for (const w of srcWords) {
              const key = w.term.trim().toLowerCase();
              if (deduplicate && existingTerms.has(key)) {
                skippedDuplicates.push(w.term);
                continue;
              }
              existingTerms.add(key);
              created.push({
                id: `w-mcp-${nowTs}-${randSuffix}-${idxCounter++}`,
                setId: targetSet.id,
                term: w.term.trim(),
                pos: w.pos?.trim() || 'n.',
                definition: w.definition.trim(),
                wrongCount: 0,
                consecutiveCorrect: 0,
                lastSeenAt: null,
              });
              addedCount++;
            }

            breakdown.push({
              sourceSetId: srcSet.id,
              sourceTitle: srcSet.title,
              originalCount: srcWords.length,
              addedCount,
              skippedDuplicates,
            });
          }

          const updatedWords = [...created, ...baseWorkspace.words];
          let nextWordSets = baseWorkspace.wordSets;
          if (promoteToTop) {
            const promotedSets = baseWorkspace.wordSets.map((s) =>
              s.id === targetSet.id ? { ...s, belowDivider: false } : s
            );
            nextWordSets = [
              ...promotedSets.filter((s) => s.id === targetSet.id),
              ...promotedSets.filter((s) => s.id !== targetSet.id),
            ];
          }

          const totalWordsInTargetSet = updatedWords.filter((w) => w.setId === targetSet.id).length;

          return {
            next: {
              ...baseWorkspace,
              wordSets: nextWordSets,
              words: updatedWords,
              updatedAt: new Date().toISOString(),
            },
            result: {
              targetSetId: targetSet.id,
              targetTitle: targetSet.title,
              totalAdded: created.length,
              totalWordsInTargetSet,
              breakdown,
              notFoundSources,
            },
          };
        });

        if (!txRes.ok || !txRes.result) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: `合併單字集失敗（資料未變更）: ${txRes.error || '未知錯誤'}`,
                  },
                ],
              },
            },
            { headers: CORS_HEADERS }
          );
        }

        const includeQuizzes = args.includeQuizzes === true;
        let copiedQuizzesCount = 0;
        let skippedDuplicateQuizzesCount = 0;

        if (includeQuizzes) {
          const targetId = txRes.result.targetSetId;
          const mergedSourceIds = new Set(txRes.result.breakdown.map((b) => b.sourceSetId));
          if (mergedSourceIds.size > 0) {
            const subQuizzes = await loadMcpQuizzesFromSubcollection();
            const existingTargetHashes = new Set<string>();
            const sourceQuizzes: QuizItem[] = [];
            for (const q of subQuizzes) {
              if (q.setId === targetId && q.questionHash) {
                existingTargetHashes.add(q.questionHash);
              } else if (mergedSourceIds.has(q.setId)) {
                sourceQuizzes.push(q);
              }
            }
            const toCopy: QuizItem[] = [];
            let qIdx = 0;
            for (const q of sourceQuizzes) {
              if (q.questionHash && existingTargetHashes.has(q.questionHash)) {
                skippedDuplicateQuizzesCount++;
                continue;
              }
              if (q.questionHash) existingTargetHashes.add(q.questionHash);
              toCopy.push({
                ...q,
                id: `quiz-merge-${nowTs}-${randSuffix}-${qIdx++}`,
                setId: targetId,
              });
            }
            if (toCopy.length > 0) {
              const qSave = await saveMcpQuizzesToSubcollection(toCopy);
              if (!qSave.ok) {
                return NextResponse.json(
                  {
                    jsonrpc: '2.0',
                    id,
                    result: {
                      isError: true,
                      content: [
                        {
                          type: 'text',
                          text: `單字已合併，但複製題庫失敗: ${qSave.error || '未知錯誤'}`,
                        },
                      ],
                    },
                  },
                  { headers: CORS_HEADERS }
                );
              }
              copiedQuizzesCount = toCopy.length;
            }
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
                    ...txRes.result,
                    ...(includeQuizzes ? { copiedQuizzesCount, skippedDuplicateQuizzesCount } : {}),
                  }),
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'migrate_quizzes_to_buckets') {
        const deleteLegacy = args.deleteLegacy !== false;
        const batchLimit =
          typeof args.batchLimit === 'number' && args.batchLimit > 0
            ? Math.floor(args.batchLimit)
            : 500;
        const migRes = await migrateLegacyQuizzesToBuckets(deleteLegacy, batchLimit);
        if (!migRes.ok) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: `遷移舊題庫失敗: ${migRes.error || '未知錯誤'}`,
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
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    message:
                      migRes.migratedCount === 0
                        ? '舊 quizzes 子集合已為空，無需遷移。'
                        : migRes.hasMore
                          ? `本批已將 ${migRes.migratedCount} 題遷移至 quiz_buckets，並清除 ${migRes.deletedLegacyCount} 筆舊文件；尚有剩餘舊題目（hasMore: true），請繼續呼叫 migrate_quizzes_to_buckets。`
                          : `全部遷移完成！本批將 ${migRes.migratedCount} 題遷移至 quiz_buckets，並清除 ${migRes.deletedLegacyCount} 筆舊文件。`,
                    migratedCount: migRes.migratedCount,
                    deletedLegacyCount: migRes.deletedLegacyCount,
                    hasMore: Boolean(migRes.hasMore),
                  }),
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'create_word_set') {
        const title = String(args.title || '新單字集').trim();
        const allowDuplicate = args.allowDuplicate === true;
        const existingSet = workspace.wordSets.find(
          (s) => s.title.trim().toLowerCase() === title.toLowerCase()
        );
        if (existingSet && !allowDuplicate) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      message: `單字集「${existingSet.title}」已存在，直接回傳既有 setId（若確定要建立同名單字集請傳入 allowDuplicate: true）。`,
                      alreadyExisted: true,
                      setId: existingSet.id,
                      wordSet: existingSet,
                    }),
                  },
                ],
              },
            },
            { headers: CORS_HEADERS }
          );
        }

        const color = String(args.color || '#FFFFFF').trim();
        const icon = String(args.icon || 'book').trim() as
          | 'book'
          | 'graduation-cap'
          | 'briefcase'
          | 'bookmark'
          | 'plane'
          | 'credit-card';

        const newSet = {
          id: `set-mcp-${Date.now()}`,
          title,
          color,
          icon,
          createdAt: new Date().toISOString(),
          belowDivider: false,
        };

        const saveRes = await updateWorkspaceTransaction((current) => {
          const baseWorkspace = current || workspace;
          const baseSets = Array.isArray(baseWorkspace.wordSets) ? baseWorkspace.wordSets : [];
          return {
            next: {
              ...baseWorkspace,
              wordSets: [newSet, ...baseSets.filter((s) => s.id !== newSet.id)],
              updatedAt: new Date().toISOString(),
            },
            result: newSet,
          };
        });

        if (!saveRes.ok) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              error: { code: -32603, message: `Firestore 寫入失敗: ${saveRes.error}` },
            },
            { status: 500, headers: CORS_HEADERS }
          );
        }

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(
                    {
                      message: `成功建立全新單字集「${title}」`,
                      setId: newSet.id,
                      wordSet: newSet,
                    }),
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'update_word_set') {
        const rawKey = String(args.setId || '').trim();
        if (!rawKey) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: '請提供要修改的 setId 或目前單字集名稱' },
            },
            { headers: CORS_HEADERS }
          );
        }

        const targetIndex = workspace.wordSets.findIndex(
          (s) => s.id === rawKey || s.title.trim().toLowerCase() === rawKey.toLowerCase()
        );
        if (targetIndex === -1) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: `找不到單字集：${rawKey}` },
            },
            { headers: CORS_HEADERS }
          );
        }

        const existing = workspace.wordSets[targetIndex];
        const validIcons = new Set([
          'book',
          'graduation-cap',
          'briefcase',
          'bookmark',
          'plane',
          'credit-card',
        ]);
        const nextTitle =
          typeof args.title === 'string' && args.title.trim() ? args.title.trim() : existing.title;
        const nextColor =
          typeof args.color === 'string' && args.color.trim() ? args.color.trim() : existing.color;
        const nextIcon =
          typeof args.icon === 'string' && validIcons.has(args.icon.trim())
            ? (args.icon.trim() as typeof existing.icon)
            : existing.icon;
        const nextBelowDivider =
          typeof args.belowDivider === 'boolean' ? args.belowDivider : existing.belowDivider;

        const updatedSet = {
          ...existing,
          title: nextTitle,
          color: nextColor,
          icon: nextIcon,
          ...(nextBelowDivider !== undefined ? { belowDivider: nextBelowDivider } : {}),
        };

        const updatedWordSets = workspace.wordSets.map((s, idx) =>
          idx === targetIndex ? updatedSet : s
        );

        const saveRes = await saveWorkspaceToFirestore({
          ...workspace,
          wordSets: updatedWordSets,
          updatedAt: new Date().toISOString(),
        });

        if (!saveRes.ok) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              error: { code: -32603, message: `更新單字集失敗: ${saveRes.error}` },
            },
            { status: 500, headers: CORS_HEADERS }
          );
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
                    message: `成功更新單字集「${updatedSet.title}」`,
                    wordSet: updatedSet,
                  }),
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'update_words') {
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

        const nextWords = [...workspace.words];
        const updatedRecords: Array<{
          id: string;
          setId: string;
          term: string;
          pos: string;
          definition: string;
        }> = [];
        const notFound: unknown[] = [];

        for (const entry of rawUpdates as Array<Record<string, unknown>>) {
          const wordId = typeof entry.wordId === 'string' ? entry.wordId.trim() : '';
          const term = typeof entry.term === 'string' ? entry.term.trim() : '';
          const scopedSetId =
            typeof entry.setId === 'string' ? resolveSetId(entry.setId) : null;

          const matchedIndices: number[] = [];
          if (entry.syncAllSets === true && term && !wordId) {
            nextWords.forEach((w, i) => {
              if (w.term.trim().toLowerCase() === term.toLowerCase()) matchedIndices.push(i);
            });
          } else {
            const idx = nextWords.findIndex((w) => {
              if (wordId) return w.id === wordId;
              if (!term) return false;
              if (w.term.trim().toLowerCase() !== term.toLowerCase()) return false;
              return !scopedSetId || w.setId === scopedSetId;
            });
            if (idx !== -1) matchedIndices.push(idx);
          }

          if (matchedIndices.length === 0) {
            notFound.push({ wordId: wordId || undefined, term: term || undefined, setId: entry.setId });
            continue;
          }

          const resolvedNewSetId =
            typeof entry.newSetId === 'string' && entry.newSetId.trim()
              ? resolveSetId(entry.newSetId)
              : null;

          for (const idx of matchedIndices) {
            const current = nextWords[idx];
            const updatedWord = {
              ...current,
              term:
                typeof entry.newTerm === 'string' && entry.newTerm.trim()
                  ? entry.newTerm.trim()
                  : current.term,
              pos:
                typeof entry.pos === 'string' && entry.pos.trim()
                  ? entry.pos.trim()
                  : current.pos,
              definition:
                typeof entry.definition === 'string' && entry.definition.trim()
                  ? entry.definition.trim()
                  : current.definition,
              setId: resolvedNewSetId || current.setId,
              ...(entry.resetStats === true
                ? { wrongCount: 0, consecutiveCorrect: 0, lastSeenAt: null }
                : {}),
            };

            nextWords[idx] = updatedWord;
            updatedRecords.push({
              id: updatedWord.id,
              setId: updatedWord.setId,
              term: updatedWord.term,
              pos: updatedWord.pos,
              definition: updatedWord.definition,
            });
          }
        }

        if (updatedRecords.length > 0) {
          const saveRes = await saveWorkspaceToFirestore({
            ...workspace,
            words: nextWords,
            updatedAt: new Date().toISOString(),
          });
          if (!saveRes.ok) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                error: { code: -32603, message: `更新單字失敗: ${saveRes.error}` },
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
                    updatedCount: updatedRecords.length,
                    updatedWords: updatedRecords,
                    notFound,
                  }),
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'diff_word_sets') {
        const rawSources = Array.isArray(args.sourceSetIds)
          ? (args.sourceSetIds as unknown[]).map((x) => String(x || '').trim()).filter(Boolean)
          : [];
        const targetSet = resolveWordSet(workspace.wordSets, args.targetSetId);
        if (!targetSet || rawSources.length === 0) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              result: { isError: true, content: [{ type: 'text', text: '請提供有效的 sourceSetIds 陣列與 targetSetId。' }] },
            },
            { headers: CORS_HEADERS }
          );
        }
        const targetTerms = new Set<string>();
        for (const w of workspace.words) {
          if (w.setId !== targetSet.id) continue;
          for (const k of getCanonicalPhraseKeys(w.term)) targetTerms.add(k);
        }
        const seenMissing = new Set<string>();
        const missingWords: Array<{ term: string; pos: string; definition: string; fromSetTitle: string }> = [];
        const notFoundSources: string[] = [];
        for (const srcKey of rawSources) {
          const srcSet = resolveWordSet(workspace.wordSets, srcKey);
          if (!srcSet) {
            notFoundSources.push(srcKey);
            continue;
          }
          for (const w of workspace.words.filter((x) => x.setId === srcSet.id)) {
            const keys = getCanonicalPhraseKeys(w.term);
            const alreadyInTarget = keys.some((k) => targetTerms.has(k));
            const alreadyMissing = keys.some((k) => seenMissing.has(k));
            if (!alreadyInTarget && !alreadyMissing) {
              for (const k of keys) seenMissing.add(k);
              missingWords.push({ term: w.term, pos: w.pos, definition: w.definition, fromSetTitle: srcSet.title });
            }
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
                    targetTitle: targetSet.title,
                    missingCount: missingWords.length,
                    notFoundSources,
                    missingWords,
                  }),
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'delete_quiz_items') {
        let quizIds = Array.isArray(args.quizIds)
          ? args.quizIds.map((x: unknown) => String(x).trim()).filter(Boolean)
          : [];
        const filterObj =
          args.filter && typeof args.filter === 'object' ? (args.filter as Record<string, unknown>) : null;
        if (quizIds.length === 0 && filterObj) {
          const subQ = await loadMcpQuizzesFromSubcollection();
          const answeredSet = new Set(
            (workspace.practiceLogs || []).map((l) => l.questionHash).filter((h): h is string => Boolean(h && h.trim()))
          );
          const archivedSet = new Set(
            Object.entries(workspace.settings?.questionRatings || {})
              .filter(([, sc]) => sc >= 4)
              .map(([h]) => h)
          );
          let matched = subQ;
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
            matched = matched.filter(
              (q) =>
                q.type !== 'word_bank_cloze' &&
                getLemmaCandidates(String(q.targetTerm || '')).some((c) => cands.has(c))
            );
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

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: `已成功從題庫刪除 ${quizIds.length} 筆題目。`,
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'delete_words') {
        const rawWordIds = Array.isArray(args.wordIds)
          ? (args.wordIds as unknown[]).map((v) => String(v || '').trim()).filter(Boolean)
          : [];
        const rawTerms = Array.isArray(args.terms)
          ? (args.terms as unknown[])
              .map((v) => String(v || '').trim().toLowerCase())
              .filter(Boolean)
          : [];

        if (rawWordIds.length === 0 && rawTerms.length === 0) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: '請至少提供 wordIds 或 terms 其中一項' },
            },
            { headers: CORS_HEADERS }
          );
        }

        let scopedSetId: string | null = null;
        if (typeof args.setId === 'string' && args.setId.trim()) {
          const rawSetKey = args.setId.trim();
          const matchedSet = workspace.wordSets.find(
            (s) => s.id === rawSetKey || s.title.trim().toLowerCase() === rawSetKey.toLowerCase()
          );
          if (!matchedSet) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                error: { code: -32602, message: `找不到單字集：${rawSetKey}` },
              },
              { headers: CORS_HEADERS }
            );
          }
          scopedSetId = matchedSet.id;
        }

        const idSet = new Set(rawWordIds);
        const termSet = new Set(rawTerms);

        const wordsToDelete = workspace.words.filter((w) => {
          if (idSet.has(w.id)) return true;
          if (termSet.has(w.term.trim().toLowerCase())) {
            return !scopedSetId || w.setId === scopedSetId;
          }
          return false;
        });

        if (wordsToDelete.length === 0) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify(
                      { deletedCount: 0, deletedWords: [], message: '找不到符合條件的單字' },
                      null,
                      2
                    ),
                  },
                ],
              },
            },
            { headers: CORS_HEADERS }
          );
        }

        const deletedIdSet = new Set(wordsToDelete.map((w) => w.id));

        const subQuizzes = await loadMcpQuizzesFromSubcollection();
        const subQuizIdsToDelete = subQuizzes
          .filter((q) => 'wordId' in q && deletedIdSet.has(q.wordId))
          .map((q) => q.id);
        if (subQuizIdsToDelete.length > 0) {
          await deleteMcpQuizzesFromSubcollection(subQuizIdsToDelete);
        }

        const updatedWorkspace = {
          ...workspace,
          words: workspace.words.filter((w) => !deletedIdSet.has(w.id)),
          practiceLogs: workspace.practiceLogs.filter((l) => !deletedIdSet.has(l.wordId)),
          quizBank: workspace.quizBank.filter(
            (q) => !('wordId' in q) || !deletedIdSet.has(q.wordId)
          ),
          updatedAt: new Date().toISOString(),
        };

        const saveRes = await saveWorkspaceToFirestore(updatedWorkspace);
        if (!saveRes.ok) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              error: { code: -32603, message: `刪除單字失敗: ${saveRes.error}` },
            },
            { headers: CORS_HEADERS }
          );
        }

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(
                    {
                      deletedCount: wordsToDelete.length,
                      deletedQuizzesCount: subQuizIdsToDelete.length,
                      deletedWords: wordsToDelete.map((w) => ({
                        id: w.id,
                        setId: w.setId,
                        term: w.term,
                      })),
                    },
                    null,
                    2
                  ),
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'delete_word_set') {
        const rawKey = String(args.setId || '').trim();
        if (!rawKey) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: '請提供要刪除的 setId 或單字集名稱' },
            },
            { headers: CORS_HEADERS }
          );
        }

        const targetSet = workspace.wordSets.find(
          (s) => s.id === rawKey || s.title.trim().toLowerCase() === rawKey.toLowerCase()
        );
        if (!targetSet) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: `找不到單字集：${rawKey}` },
            },
            { headers: CORS_HEADERS }
          );
        }

        const removedWordsCount = workspace.words.filter((w) => w.setId === targetSet.id).length;
        const removedMainQuizzesCount = workspace.quizBank.filter(
          (q) => q.setId === targetSet.id
        ).length;

        const subQuizzes = await loadMcpQuizzesFromSubcollection();
        const removedSubQuizzes = subQuizzes.filter((q) => q.setId === targetSet.id);
        const subQuizIdsToDelete = removedSubQuizzes.map((q) => q.id);
        if (subQuizIdsToDelete.length > 0) {
          await deleteMcpQuizzesFromSubcollection(subQuizIdsToDelete);
        }

        const removedHashes = new Set<string>([
          ...workspace.quizBank.filter((q) => q.setId === targetSet.id).map((q) => q.questionHash),
          ...removedSubQuizzes.map((q) => q.questionHash),
        ]);
        const nextRatings = workspace.settings?.questionRatings
          ? Object.fromEntries(
              Object.entries(workspace.settings.questionRatings).filter(
                ([h]) => !removedHashes.has(h)
              )
            )
          : undefined;

        const updatedWorkspace = {
          ...workspace,
          wordSets: workspace.wordSets.filter((s) => s.id !== targetSet.id),
          words: workspace.words.filter((w) => w.setId !== targetSet.id),
          practiceLogs: workspace.practiceLogs.filter((l) => l.setId !== targetSet.id),
          quizBank: workspace.quizBank.filter((q) => q.setId !== targetSet.id),
          ...(workspace.settings && nextRatings
            ? { settings: { ...workspace.settings, questionRatings: nextRatings } }
            : {}),
          updatedAt: new Date().toISOString(),
        };

        const saveRes = await saveWorkspaceToFirestore(updatedWorkspace);
        if (!saveRes.ok) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              error: { code: -32603, message: `刪除單字集失敗: ${saveRes.error}` },
            },
            { headers: CORS_HEADERS }
          );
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
                    deletedSetId: targetSet.id,
                    deletedSetTitle: targetSet.title,
                    removedWordsCount,
                    removedQuizzesCount: removedMainQuizzesCount + subQuizIdsToDelete.length,
                  }),
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'move_quiz_items') {
        const quizIds = Array.isArray(args.quizIds)
          ? (args.quizIds as unknown[]).map((v) => String(v || '').trim()).filter(Boolean)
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

        const targetTermsMap = new Map<string, string>();
        for (const w of workspace.words) {
          if (w.setId !== targetSet.id) continue;
          const k = String(w.term || '').trim().toLowerCase();
          if (k && !targetTermsMap.has(k)) targetTermsMap.set(k, w.id);
          const np = normalizePhraseFormula(k);
          if (np && !targetTermsMap.has(np)) targetTermsMap.set(np, w.id);
        }

        const subQuizzes = await loadMcpQuizzesFromSubcollection();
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
            updated = { ...existing, setId: targetSet.id };
          } else {
            const baseTerm = 'baseTerm' in existing ? String(existing.baseTerm || '') : '';
            const reboundWordId = matchTermInMap(targetTermsMap, String(existing.targetTerm || ''), baseTerm);
            updated = {
              ...existing,
              setId: targetSet.id,
              ...(reboundWordId ? { wordId: reboundWordId } : {}),
            };
          }

          if (fromSub) subItemsToSave.push(updated);
          else if (mainIdx !== undefined) {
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
          });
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

      return NextResponse.json(
        {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Unknown tool: ${toolName}` },
        },
        { status: 400, headers: CORS_HEADERS }
      );
    }

    return NextResponse.json(
      {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      },
      { status: 400, headers: CORS_HEADERS }
    );
  } catch (err) {
    return NextResponse.json(
      {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32603, message: String(err) },
      },
      { status: 500, headers: CORS_HEADERS }
    );
  }
}
