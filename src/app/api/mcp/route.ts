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
import { handleQuizWriteTool } from './handlers/quizWrite';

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

      const qwRes = await handleQuizWriteTool(toolName, args, id, workspace);
      if (qwRes) return qwRes;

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
