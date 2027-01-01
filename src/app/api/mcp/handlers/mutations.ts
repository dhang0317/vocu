import { NextResponse } from 'next/server';
import {
  VocuWorkspaceDoc,
  loadMcpQuizzesFromSubcollection,
  loadMcpQuizzesBySetId,
  saveMcpQuizzesToSubcollection,
  deleteMcpQuizzesFromSubcollection,
  updateWorkspaceTransaction,
  migrateLegacyQuizzesToBuckets,
} from '@/lib/firestoreSync';
import {
  INITIAL_PRACTICE_LOGS,
  INITIAL_QUIZ_BANK,
  INITIAL_USER_SETTINGS,
  INITIAL_WORD_SETS,
  INITIAL_WORDS,
} from '@/lib/seedData';
import { getCanonicalPhraseKeys } from '@/lib/textUtils';
import { QuizItem, WordItem } from '@/types/vocu';
import {
  getLemmaCandidates,
  resolveWordSet,
  CORS_HEADERS,
} from '../helpers';

const WORD_BANK_OPTION_PREFIX = /^(?:\([A-J]\)\s*|[A-J][\.\)\:：]\s*|[A-J]\s+)/;

function cleanWordBankAnswer(answer: unknown): string {
  const raw = typeof answer === 'string'
    ? answer
    : answer && typeof answer === 'object'
      ? String(
          (answer as Record<string, unknown>).term ||
          (answer as Record<string, unknown>).word ||
          (answer as Record<string, unknown>).answer ||
          (answer as Record<string, unknown>).text ||
          (answer as Record<string, unknown>).value ||
          ''
        )
      : '';
  return raw.replace(WORD_BANK_OPTION_PREFIX, '').trim().toLowerCase();
}

function getWordBankAnswerCandidates(answers: unknown): string[] {
  if (!Array.isArray(answers)) return [];
  return Array.from(new Set(answers.map(cleanWordBankAnswer).filter(Boolean)));
}

function getWordBankRequiredTerms(quiz: QuizItem): string[] {
  if (quiz.type !== 'word_bank_cloze') return [];
  const source = Array.isArray(quiz.options) && quiz.options.length > 0
    ? quiz.options
    : quiz.answers;
  return getWordBankAnswerCandidates(source);
}

export async function handleMutationTool(
  toolName: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  args: any,
  id: unknown,
  workspace: VocuWorkspaceDoc
): Promise<NextResponse | null> {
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

        const { targetSetId, addedCount, skippedDuplicateCount, totalWordsInSet } = txRes.result;
        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: promoteToTop
                    ? `成功新增 ${addedCount} 筆單字至單字集 (${targetSetId})，略過重複 ${skippedDuplicateCount} 筆，目前該單字集實際總字數為 ${totalWordsInSet} 筆，並已將該單字集置於分界線之上。`
                    : `成功新增 ${addedCount} 筆單字至單字集 (${targetSetId})，略過重複 ${skippedDuplicateCount} 筆，目前該單字集實際總字數為 ${totalWordsInSet} 筆（已保留單字集原本的分界線位置）。`,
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

          const existingTerms = new Set<string>();
          for (const word of baseWorkspace.words.filter((w) => w.setId === targetSet.id)) {
            for (const key of getCanonicalPhraseKeys(word.term)) existingTerms.add(key);
          }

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
              const keys = getCanonicalPhraseKeys(w.term);
              if (deduplicate && keys.some((key) => existingTerms.has(key))) {
                skippedDuplicates.push(w.term);
                continue;
              }
              for (const key of keys) existingTerms.add(key);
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
              targetWords: updatedWords.filter((word) => word.setId === targetSet.id),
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
        let skippedUnmatchedQuizzesCount = 0;

        if (includeQuizzes) {
          const targetId = txRes.result.targetSetId;
          const mergedSourceIds = new Set(txRes.result.breakdown.map((b) => b.sourceSetId));
          if (mergedSourceIds.size > 0) {
            const subQuizzes = await loadMcpQuizzesFromSubcollection(true);
            const existingTargetHashes = new Set<string>();
            const sourceQuizzes: QuizItem[] = [];
            const allQuizzes = Array.from(
              new Map([...workspace.quizBank, ...subQuizzes].map((quiz) => [quiz.id, quiz])).values()
            );
            for (const q of allQuizzes) {
              if (q.setId === targetId && q.questionHash) {
                existingTargetHashes.add(q.questionHash);
              } else if (mergedSourceIds.has(q.setId)) {
                sourceQuizzes.push(q);
              }
            }
            const targetTermsMap = new Map<string, string>();
            for (const word of txRes.result.targetWords) {
              for (const key of getCanonicalPhraseKeys(word.term)) {
                if (!targetTermsMap.has(key)) targetTermsMap.set(key, word.id);
              }
            }
            const toCopy: QuizItem[] = [];
            let qIdx = 0;
            for (const q of sourceQuizzes) {
              if (q.questionHash && existingTargetHashes.has(q.questionHash)) {
                skippedDuplicateQuizzesCount++;
                continue;
              }

              let reboundQuiz: QuizItem;
              if (q.type === 'word_bank_cloze') {
                // Every option and answer stores a wordId. Rebind all of them
                // to words in the target set; never copy stale source-set IDs.
                const reboundOptions = q.options.map((option) => {
                  const wordId = getCanonicalPhraseKeys(String(option.term || ''))
                    .map((key) => targetTermsMap.get(key))
                    .find(Boolean);
                  return wordId ? { ...option, wordId } : undefined;
                });
                const reboundAnswers = q.answers.map((answer) => {
                  const wordId = getCanonicalPhraseKeys(String(answer.term || ''))
                    .map((key) => targetTermsMap.get(key))
                    .find(Boolean);
                  return wordId ? { ...answer, wordId } : undefined;
                });
                if (
                  reboundOptions.length === 0 ||
                  reboundAnswers.length === 0 ||
                  reboundOptions.some((option) => !option) ||
                  reboundAnswers.some((answer) => !answer)
                ) {
                  skippedUnmatchedQuizzesCount++;
                  continue;
                }
                reboundQuiz = {
                  ...q,
                  options: reboundOptions as typeof q.options,
                  answers: reboundAnswers as typeof q.answers,
                };
              } else {
                const reboundWordId = getCanonicalPhraseKeys(String(q.targetTerm || ''))
                  .map((key) => targetTermsMap.get(key))
                  .find(Boolean);
                if (!reboundWordId) {
                  skippedUnmatchedQuizzesCount++;
                  continue;
                }
                reboundQuiz = { ...q, wordId: reboundWordId };
              }

              if (q.questionHash) existingTargetHashes.add(q.questionHash);
              toCopy.push({
                ...reboundQuiz,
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
                    ...(({ targetWords: _targetWords, ...publicResult }) => {
                      void _targetWords;
                      return publicResult;
                    })(txRes.result),
                    ...(includeQuizzes ? { copiedQuizzesCount, skippedDuplicateQuizzesCount, skippedUnmatchedQuizzesCount } : {}),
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
        const color = String(args.color || '#FFFFFF').trim();
        const icon = String(args.icon || 'book').trim() as
          | 'book'
          | 'graduation-cap'
          | 'briefcase'
          | 'bookmark'
          | 'plane'
          | 'credit-card';

        const validIcons = new Set(['book', 'graduation-cap', 'briefcase', 'bookmark', 'plane', 'credit-card']);
        if (!validIcons.has(icon)) {
          return NextResponse.json(
            { jsonrpc: '2.0', id, error: { code: -32602, message: `不支援的單字集 icon：${icon}` } },
            { headers: CORS_HEADERS }
          );
        }

        const newSet = {
          id: `set-mcp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          title,
          color,
          icon,
          createdAt: new Date().toISOString(),
          belowDivider: false,
        };

        let duplicateWordSet: VocuWorkspaceDoc['wordSets'][number] | undefined;
        const duplicateWordSetSentinel = 'CREATE_WORD_SET_ALREADY_EXISTS';
        const saveRes = await updateWorkspaceTransaction((current) => {
          const baseWorkspace = current || workspace;
          const baseSets = Array.isArray(baseWorkspace.wordSets) ? baseWorkspace.wordSets : [];
          const duplicate = baseSets.find((set) => set.title.trim().toLowerCase() === title.toLowerCase());
          if (duplicate && !allowDuplicate) {
            duplicateWordSet = duplicate;
            return { error: duplicateWordSetSentinel };
          }
          return {
            next: {
              ...baseWorkspace,
              wordSets: [newSet, ...baseSets.filter((s) => s.id !== newSet.id)],
              updatedAt: new Date().toISOString(),
            },
            result: { alreadyExisted: false, wordSet: newSet },
          };
        });

        if (!saveRes.ok && saveRes.error?.startsWith(duplicateWordSetSentinel) && duplicateWordSet) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      message: `單字集「${duplicateWordSet.title}」已存在，直接回傳既有 setId（若確定要建立同名單字集請傳入 allowDuplicate: true）。`,
                      alreadyExisted: true,
                      setId: duplicateWordSet.id,
                      wordSet: duplicateWordSet,
                    }),
                  },
                ],
              },
            },
            { headers: CORS_HEADERS }
          );
        }

        if (!saveRes.ok || !saveRes.result) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              error: { code: -32603, message: `Firestore 寫入失敗: ${saveRes.error}` },
            },
            { status: 500, headers: CORS_HEADERS }
          );
        }

        const created = saveRes.result;
        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    message: created.alreadyExisted
                      ? `單字集「${created.wordSet.title}」已存在，直接回傳既有 setId（若確定要建立同名單字集請傳入 allowDuplicate: true）。`
                      : `成功建立全新單字集「${title}」`,
                    ...(created.alreadyExisted ? { alreadyExisted: true } : {}),
                    setId: created.wordSet.id,
                    wordSet: created.wordSet,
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
            { jsonrpc: '2.0', id, error: { code: -32602, message: '請提供要修改的 setId 或目前單字集名稱' } },
            { headers: CORS_HEADERS }
          );
        }

        const validIcons = new Set(['book', 'graduation-cap', 'briefcase', 'bookmark', 'plane', 'credit-card']);
        const txRes = await updateWorkspaceTransaction((current) => {
          if (!current) return { error: '找不到工作區資料。' };
          const targetIndex = current.wordSets.findIndex(
            (s) => s.id === rawKey || s.title.trim().toLowerCase() === rawKey.toLowerCase()
          );
          if (targetIndex === -1) return { error: `找不到單字集：${rawKey}` };

          const existing = current.wordSets[targetIndex];
          const updatedSet = {
            ...existing,
            title: typeof args.title === 'string' && args.title.trim() ? args.title.trim() : existing.title,
            color: typeof args.color === 'string' && args.color.trim() ? args.color.trim() : existing.color,
            icon: typeof args.icon === 'string' && validIcons.has(args.icon.trim())
              ? (args.icon.trim() as typeof existing.icon)
              : existing.icon,
            ...(typeof args.belowDivider === 'boolean' ? { belowDivider: args.belowDivider } : {}),
          };
          const wordSets = current.wordSets.map((set, index) => index === targetIndex ? updatedSet : set);
          return {
            next: { ...current, wordSets, updatedAt: new Date().toISOString() },
            result: updatedSet,
          };
        });

        if (!txRes.ok || !txRes.result) {
          return NextResponse.json(
            { jsonrpc: '2.0', id, error: { code: -32603, message: `更新單字集失敗: ${txRes.error || 'Firestore transaction failed'}` } },
            { status: 500, headers: CORS_HEADERS }
          );
        }
        return NextResponse.json(
          { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify({
            message: `成功更新單字集「${txRes.result.title}」`, wordSet: txRes.result,
          }) }] } },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'update_words') {
        const rawUpdates = Array.isArray(args.updates) ? args.updates as Array<Record<string, unknown>> : [];
        if (rawUpdates.length === 0) {
          return NextResponse.json(
            { jsonrpc: '2.0', id, error: { code: -32602, message: 'updates 陣列不可為空。' } },
            { headers: CORS_HEADERS }
          );
        }

        const txRes = await updateWorkspaceTransaction((current) => {
          if (!current) return { error: '找不到工作區資料。' };
          const nextWords = [...current.words];
          const updatedRecords: Array<{ id: string; setId: string; term: string; pos: string; definition: string }> = [];
          const notFound: unknown[] = [];
          const resolveSetId = (raw?: string): string | null => {
            if (!raw || !raw.trim()) return null;
            const key = raw.trim();
            const matched = current.wordSets.find(
              (set) => set.id === key || set.title.trim().toLowerCase() === key.toLowerCase()
            );
            return matched ? matched.id : null;
          };

          for (const entry of rawUpdates) {
            const wordId = typeof entry.wordId === 'string' ? entry.wordId.trim() : '';
            const term = typeof entry.term === 'string' ? entry.term.trim() : '';
            const requestedSetId = typeof entry.setId === 'string' ? entry.setId.trim() : '';
            const scopedSetId = requestedSetId ? resolveSetId(requestedSetId) : null;
            const requestedNewSetId = typeof entry.newSetId === 'string' ? entry.newSetId.trim() : '';
            const newSetId = requestedNewSetId ? resolveSetId(requestedNewSetId) : null;
            if (requestedSetId && !scopedSetId) {
              notFound.push({ wordId: wordId || undefined, term: term || undefined, setId: requestedSetId, error: 'INVALID_SET_ID' });
              continue;
            }
            if (requestedNewSetId && !newSetId) {
              notFound.push({ wordId: wordId || undefined, term: term || undefined, newSetId: requestedNewSetId, error: 'INVALID_NEW_SET_ID' });
              continue;
            }
            const matchedIndices: number[] = [];
            if (entry.syncAllSets === true && term && !wordId) {
              nextWords.forEach((word, index) => {
                if (word.term.trim().toLowerCase() === term.toLowerCase()) matchedIndices.push(index);
              });
            } else {
              const index = nextWords.findIndex((word) => {
                if (wordId) {
                  return word.id === wordId && (!scopedSetId || word.setId === scopedSetId);
                }
                if (!term || word.term.trim().toLowerCase() !== term.toLowerCase()) return false;
                return !scopedSetId || word.setId === scopedSetId;
              });
              if (index !== -1) matchedIndices.push(index);
            }

            if (matchedIndices.length === 0) {
              notFound.push({ wordId: wordId || undefined, term: term || undefined, setId: entry.setId });
              continue;
            }
            for (const index of matchedIndices) {
              const existing = nextWords[index];
              const updated = {
                ...existing,
                term: typeof entry.newTerm === 'string' && entry.newTerm.trim() ? entry.newTerm.trim() : existing.term,
                pos: typeof entry.pos === 'string' && entry.pos.trim() ? entry.pos.trim() : existing.pos,
                definition: typeof entry.definition === 'string' && entry.definition.trim() ? entry.definition.trim() : existing.definition,
                setId: newSetId || existing.setId,
                ...(entry.resetStats === true ? { wrongCount: 0, consecutiveCorrect: 0, lastSeenAt: null } : {}),
              };
              nextWords[index] = updated;
              updatedRecords.push({ id: updated.id, setId: updated.setId, term: updated.term, pos: updated.pos, definition: updated.definition });
            }
          }

          return {
            next: { ...current, words: nextWords, updatedAt: new Date().toISOString() },
            result: { updatedRecords, notFound },
          };
        });

        if (!txRes.ok || !txRes.result) {
          return NextResponse.json(
            { jsonrpc: '2.0', id, error: { code: -32603, message: `更新單字失敗: ${txRes.error || 'Firestore transaction failed'}` } },
            { status: 500, headers: CORS_HEADERS }
          );
        }
        return NextResponse.json(
          { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify({
            updatedCount: txRes.result.updatedRecords.length,
            updatedWords: txRes.result.updatedRecords,
            notFound: txRes.result.notFound,
          }) }] } },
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
          ? (args.wordIds as unknown[]).map((value) => String(value || '').trim()).filter(Boolean)
          : [];
        const rawTerms = Array.isArray(args.terms)
          ? (args.terms as unknown[]).map((value) => String(value || '').trim().toLowerCase()).filter(Boolean)
          : [];
        if (rawWordIds.length === 0 && rawTerms.length === 0) {
          return NextResponse.json(
            { jsonrpc: '2.0', id, error: { code: -32602, message: '請至少提供 wordIds 或 terms 其中一項' } },
            { headers: CORS_HEADERS }
          );
        }
        const idSet = new Set(rawWordIds);
        const termSet = new Set(rawTerms);
        const rawSetKey = typeof args.setId === 'string' ? args.setId.trim() : '';

        // Determine the exact deletion set inside the transaction. This prevents
        // a stale route-level workspace snapshot from deleting/overwriting newer data.
        const txRes = await updateWorkspaceTransaction((current) => {
          if (!current) return { error: '找不到工作區資料。' };
          let scopedSetId: string | null = null;
          if (rawSetKey) {
            const matchedSet = current.wordSets.find(
              (set) => set.id === rawSetKey || set.title.trim().toLowerCase() === rawSetKey.toLowerCase()
            );
            if (!matchedSet) return { error: `找不到單字集：${rawSetKey}` };
            scopedSetId = matchedSet.id;
          }
          const deletedWords = current.words.filter((word) => {
            const matchesId = idSet.has(word.id);
            const matchesTerm = termSet.has(word.term.trim().toLowerCase());
            return (matchesId || matchesTerm) && (!scopedSetId || word.setId === scopedSetId);
          });
          if (deletedWords.length === 0) {
            return {
              next: current,
              result: {
                deletedWords: [],
                deletedQuizzesCount: 0,
                removedMainQuestionHashes: [],
                remainingMainQuestionHashes: current.quizBank.map((quiz) => quiz.questionHash).filter(Boolean),
              },
            };
          }
          const deletedIds = new Set(deletedWords.map((word) => word.id));
          const deletedTerms = new Set(deletedWords.map((word) => JSON.stringify([word.setId, word.term.trim().toLowerCase()])));
          const isDeletedTerm = (setId: string, term: string) => deletedTerms.has(JSON.stringify([setId, term.trim().toLowerCase()]));
          const quizBank = current.quizBank.filter((quiz) => {
            if ('wordId' in quiz && deletedIds.has(quiz.wordId)) return false;
            if ('targetTerm' in quiz && quiz.targetTerm && isDeletedTerm(quiz.setId, quiz.targetTerm)) return false;
            if (quiz.type === 'word_bank_cloze') {
              return !getWordBankRequiredTerms(quiz).some((answerTerm) =>
                isDeletedTerm(quiz.setId, answerTerm)
              );
            }
            return true;
          });
          const removedMainQuestionHashes = current.quizBank
            .filter((quiz) => !quizBank.some((remaining) => remaining.id === quiz.id))
            .map((quiz) => quiz.questionHash)
            .filter(Boolean);
          return {
            next: {
              ...current,
              words: current.words.filter((word) => !deletedIds.has(word.id)),
              practiceLogs: current.practiceLogs.filter((log) => !deletedIds.has(log.wordId)),
              quizBank,
              updatedAt: new Date().toISOString(),
            },
            result: {
              deletedWords,
              deletedQuizzesCount: current.quizBank.length - quizBank.length,
              removedMainQuestionHashes,
              remainingMainQuestionHashes: quizBank.map((quiz) => quiz.questionHash).filter(Boolean),
            },
          };
        });

        if (!txRes.ok || !txRes.result) {
          return NextResponse.json(
            { jsonrpc: '2.0', id, error: { code: -32603, message: `刪除單字失敗: ${txRes.error || 'Firestore transaction failed'}` } },
            { status: 500, headers: CORS_HEADERS }
          );
        }
        const wordsToDelete = txRes.result.deletedWords;
        if (wordsToDelete.length === 0) {
          return NextResponse.json(
            { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify({
              deletedCount: 0, deletedWords: [], message: '找不到符合條件的單字',
            }, null, 2) }] } },
            { headers: CORS_HEADERS }
          );
        }

        const deletedIds = new Set(wordsToDelete.map((word) => word.id));
        const deletedTerms = new Set(wordsToDelete.map((word) => JSON.stringify([word.setId, word.term.trim().toLowerCase()])));
        const isDeletedTerm = (setId: string, term: string) => deletedTerms.has(JSON.stringify([setId, term.trim().toLowerCase()]));
        const subQuizzes = await loadMcpQuizzesFromSubcollection(true);
        const removedSubQuizzes = subQuizzes.filter((quiz) => {
          if ('wordId' in quiz && deletedIds.has(quiz.wordId)) return true;
          if ('targetTerm' in quiz && quiz.targetTerm && isDeletedTerm(quiz.setId, quiz.targetTerm)) return true;
          if (quiz.type === 'word_bank_cloze') {
            return getWordBankRequiredTerms(quiz).some((answerTerm) =>
              isDeletedTerm(quiz.setId, answerTerm)
            );
          }
          return false;
        });
        const subQuizIds = removedSubQuizzes.map((quiz) => quiz.id);

        if (subQuizIds.length > 0) {
          const deleteRes = await deleteMcpQuizzesFromSubcollection(subQuizIds);
          if (!deleteRes.ok) {
            return NextResponse.json(
              { jsonrpc: '2.0', id, error: { code: -32603, message: `單字已刪除，但子集合題庫清理失敗，請重試：${deleteRes.error || 'Firestore delete failed'}` } },
              { status: 500, headers: CORS_HEADERS }
            );
          }
        }

        const retainedQuestionHashes = new Set([
          ...txRes.result.remainingMainQuestionHashes,
          ...subQuizzes
            .filter((quiz) => !removedSubQuizzes.some((removed) => removed.id === quiz.id))
            .map((quiz) => quiz.questionHash),
        ].filter(Boolean));
        const questionHashesToRemove = new Set([
          ...txRes.result.removedMainQuestionHashes,
          ...removedSubQuizzes.map((quiz) => quiz.questionHash),
        ].filter((hash) => Boolean(hash) && !retainedQuestionHashes.has(hash)));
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
              { jsonrpc: '2.0', id, error: { code: -32603, message: `單字已刪除、題庫已清理，但評分資料清理失敗，請重試：${ratingsRes.error || 'Firestore transaction failed'}` } },
              { status: 500, headers: CORS_HEADERS }
            );
          }
        }

        return NextResponse.json(
          { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify({
            deletedCount: wordsToDelete.length,
            deletedQuizzesCount: txRes.result.deletedQuizzesCount + subQuizIds.length,
            deletedWords: wordsToDelete.map((word) => ({ id: word.id, setId: word.setId, term: word.term })),
          }, null, 2) }] } },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'delete_word_set') {
        const rawKey = String(args.setId || '').trim();
        if (!rawKey) {
          return NextResponse.json(
            { jsonrpc: '2.0', id, error: { code: -32602, message: '請提供要刪除的 setId 或單字集名稱' } },
            { headers: CORS_HEADERS }
          );
        }

        // Resolve and mutate the workspace only inside the transaction so
        // concurrent word/set changes cannot be overwritten by this request.
        const txRes = await updateWorkspaceTransaction((current) => {
          if (!current) return { error: '找不到工作區資料。' };
          const targetSet = resolveWordSet(current.wordSets, rawKey);
          if (!targetSet) return { error: `找不到單字集：${rawKey}` };

          const remainingSets = current.wordSets
            .filter((set) => set.id !== targetSet.id)
            .map((set) => {
              if (set.parentId !== targetSet.id) return set;
              const { parentId: _removedParentId, ...orphanedChild } = set;
              void _removedParentId;
              return orphanedChild;
            });
          const remainingWords = current.words.filter((word) => word.setId !== targetSet.id);
          const belowDividerSetIds = new Set(remainingSets.filter((set) => set.belowDivider === true).map((set) => set.id));
          const orderedRemainingSets = [
            ...remainingSets.filter((set) => !set.belowDivider),
            ...remainingSets.filter((set) => set.belowDivider === true),
          ];
          const wordByTerm = new Map<string, WordItem>();
          const wordByTermBySet = new Map<string, Map<string, WordItem>>();
          for (const word of remainingWords) {
            const key = String(word.term || '').trim().toLowerCase();
            if (!key) continue;
            const existing = wordByTerm.get(key);
            if (!existing || (belowDividerSetIds.has(existing.setId) && !belowDividerSetIds.has(word.setId))) {
              wordByTerm.set(key, word);
            }
            let setTerms = wordByTermBySet.get(word.setId);
            if (!setTerms) {
              setTerms = new Map<string, WordItem>();
              wordByTermBySet.set(word.setId, setTerms);
            }
            for (const candidate of getLemmaCandidates(key)) {
              if (!setTerms.has(candidate)) setTerms.set(candidate, word);
            }
          }

          const findMatch = (quiz: QuizItem): WordItem | undefined => {
            const candidates: string[] = [];
            if (quiz.type === 'word_bank_cloze') {
              candidates.push(...getWordBankRequiredTerms(quiz));
            } else if (quiz.targetTerm) {
              candidates.push(String(quiz.targetTerm).trim().toLowerCase());
            }
            const uniqueCandidates = Array.from(new Set(candidates.map((term) => term.trim().toLowerCase()).filter(Boolean)));
            if (quiz.type === 'word_bank_cloze') {
              if (uniqueCandidates.length === 0) return undefined;
              // Match the complete option/answer set required by quiz validation.
              const requiredMatches = uniqueCandidates.length;
              for (const set of orderedRemainingSets) {
                const setTerms = wordByTermBySet.get(set.id);
                if (!setTerms) continue;
                const matches = uniqueCandidates
                  .map((candidate) =>
                    getLemmaCandidates(candidate)
                      .map((lemma) => setTerms.get(lemma))
                      .find(Boolean)
                  )
                  .filter((word): word is WordItem => Boolean(word));
                if (matches.length >= requiredMatches) return matches[0];
              }
              return undefined;
            }
            return uniqueCandidates.map((candidate) => wordByTerm.get(candidate)).find(Boolean);
          };
          const reassignQuiz = (quiz: QuizItem, match: WordItem): QuizItem =>
            quiz.type === 'word_bank_cloze'
              ? { ...quiz, setId: match.setId }
              : { ...quiz, setId: match.setId, wordId: match.id };

          const nextMainQuizBank: QuizItem[] = [];
          const removedHashes = new Set<string>();
          let removedMainQuizzesCount = 0;
          let reassignedMainQuizzesCount = 0;
          for (const quiz of current.quizBank) {
            if (quiz.setId !== targetSet.id) {
              nextMainQuizBank.push(quiz);
              continue;
            }
            const match = findMatch(quiz);
            if (match) {
              nextMainQuizBank.push(reassignQuiz(quiz, match));
              reassignedMainQuizzesCount++;
            } else {
              removedHashes.add(quiz.questionHash);
              removedMainQuizzesCount++;
            }
          }
          const questionRatings = current.settings?.questionRatings
            ? Object.fromEntries(
                Object.entries(current.settings.questionRatings).filter(([hash]) => !removedHashes.has(hash))
              )
            : undefined;
          const nextWorkspace: VocuWorkspaceDoc = {
            ...current,
            wordSets: remainingSets,
            words: remainingWords,
            practiceLogs: current.practiceLogs.filter((log) => log.setId !== targetSet.id),
            quizBank: nextMainQuizBank,
            ...(current.settings && questionRatings
              ? { settings: { ...current.settings, questionRatings } }
              : {}),
            updatedAt: new Date().toISOString(),
          };

          return {
            next: nextWorkspace,
            result: {
              deletedSetId: targetSet.id,
              deletedSetTitle: targetSet.title,
              removedWordsCount: current.words.length - remainingWords.length,
              reassignedMainQuizzesCount,
              remainingWords,
              remainingSets,
              removedMainQuizzesCount,
            },
          };
        });

        if (!txRes.ok || !txRes.result) {
          const notFound = txRes.error?.startsWith('找不到單字集：') ?? false;
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              error: {
                code: notFound ? -32602 : -32603,
                message: `刪除單字集失敗: ${txRes.error || 'Firestore transaction failed'}`,
              },
            },
            { status: notFound ? 200 : 500, headers: CORS_HEADERS }
          );
        }

        // Re-read the set's quiz records after the workspace transaction. This
        // catches quizzes created while the delete operation was in progress.
        const targetSubQuizzes = await loadMcpQuizzesBySetId(txRes.result.deletedSetId);
        const belowDividerSetIds = new Set(
          txRes.result.remainingSets.filter((set) => set.belowDivider === true).map((set) => set.id)
        );
        const orderedRemainingSets = [
          ...txRes.result.remainingSets.filter((set) => !set.belowDivider),
          ...txRes.result.remainingSets.filter((set) => set.belowDivider === true),
        ];
        const wordByTerm = new Map<string, WordItem>();
        const wordByTermBySet = new Map<string, Map<string, WordItem>>();
        for (const word of txRes.result.remainingWords) {
          const key = String(word.term || '').trim().toLowerCase();
          if (!key) continue;
          const existing = wordByTerm.get(key);
          if (!existing || (belowDividerSetIds.has(existing.setId) && !belowDividerSetIds.has(word.setId))) {
            wordByTerm.set(key, word);
          }
          let setTerms = wordByTermBySet.get(word.setId);
          if (!setTerms) {
            setTerms = new Map<string, WordItem>();
            wordByTermBySet.set(word.setId, setTerms);
          }
          for (const candidate of getLemmaCandidates(key)) {
            if (!setTerms.has(candidate)) setTerms.set(candidate, word);
          }
        }
        const findSubQuizMatch = (quiz: QuizItem): WordItem | undefined => {
          const candidates: string[] = [];
          if (quiz.type === 'word_bank_cloze') {
            candidates.push(...getWordBankRequiredTerms(quiz));
          } else if (quiz.targetTerm) {
            candidates.push(String(quiz.targetTerm).trim().toLowerCase());
          }
          const uniqueCandidates = Array.from(new Set(candidates.map((term) => term.trim().toLowerCase()).filter(Boolean)));
            if (quiz.type === 'word_bank_cloze') {
              if (uniqueCandidates.length === 0) return undefined;
              // Match the complete option/answer set required by quiz validation.
              const requiredMatches = uniqueCandidates.length;
              for (const set of orderedRemainingSets) {
                const setTerms = wordByTermBySet.get(set.id);
                if (!setTerms) continue;
                const matches = uniqueCandidates
                  .map((candidate) =>
                    getLemmaCandidates(candidate)
                      .map((lemma) => setTerms.get(lemma))
                      .find(Boolean)
                  )
                  .filter((word): word is WordItem => Boolean(word));
                if (matches.length >= requiredMatches) return matches[0];
              }
              return undefined;
            }
            return uniqueCandidates.map((candidate) => wordByTerm.get(candidate)).find(Boolean);
        };
        const subQuizUpdates: QuizItem[] = [];
        const subQuizIdsToDelete: string[] = [];
        const removedSubQuizHashes = new Set<string>();
        for (const quiz of targetSubQuizzes) {
          const match = findSubQuizMatch(quiz);
          if (match) {
            subQuizUpdates.push(
              quiz.type === 'word_bank_cloze'
                ? { ...quiz, setId: match.setId }
                : { ...quiz, setId: match.setId, wordId: match.id }
            );
          } else {
            subQuizIdsToDelete.push(quiz.id);
            removedSubQuizHashes.add(quiz.questionHash);
          }
        }

        // The workspace transaction has committed. Subcollection writes remain
        // separate; failures are reported as partial completion and are retryable.
        if (subQuizUpdates.length > 0) {
          const saveRes = await saveMcpQuizzesToSubcollection(subQuizUpdates);
          if (!saveRes.ok) {
            return NextResponse.json(
              { jsonrpc: '2.0', id, error: { code: -32603, message: `單字集與主題庫已刪除，但子集合題庫重新指派失敗，請重試：${saveRes.error || 'Firestore save failed'}` } },
              { status: 500, headers: CORS_HEADERS }
            );
          }
        }
        if (subQuizIdsToDelete.length > 0) {
          const deleteRes = await deleteMcpQuizzesFromSubcollection(subQuizIdsToDelete);
          if (!deleteRes.ok) {
            return NextResponse.json(
              { jsonrpc: '2.0', id, error: { code: -32603, message: `單字集與主題庫已刪除，但子集合題庫清理失敗，請重試：${deleteRes.error || 'Firestore delete failed'}` } },
              { status: 500, headers: CORS_HEADERS }
            );
          }
          if (removedSubQuizHashes.size > 0) {
            const ratingsRes = await updateWorkspaceTransaction((current) => {
              if (!current) return { error: '找不到工作區資料。' };
              if (!current.settings?.questionRatings) return { next: current, result: undefined };
              const questionRatings = Object.fromEntries(
                Object.entries(current.settings.questionRatings).filter(([hash]) => !removedSubQuizHashes.has(hash))
              );
              return {
                next: { ...current, settings: { ...current.settings, questionRatings }, updatedAt: new Date().toISOString() },
                result: undefined,
              };
            });
            if (!ratingsRes.ok) {
              return NextResponse.json(
                { jsonrpc: '2.0', id, error: { code: -32603, message: `題庫已清理，但評分資料清理失敗，請重試：${ratingsRes.error || 'Firestore transaction failed'}` } },
                { status: 500, headers: CORS_HEADERS }
              );
            }
          }
        }

        return NextResponse.json(
          { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify({
            deletedSetId: txRes.result.deletedSetId,
            deletedSetTitle: txRes.result.deletedSetTitle,
            removedWordsCount: txRes.result.removedWordsCount,
            reassignedQuizzesCount: txRes.result.reassignedMainQuizzesCount + subQuizUpdates.length,
            removedQuizzesCount: txRes.result.removedMainQuizzesCount + subQuizIdsToDelete.length,
          }) }] } },
          { headers: CORS_HEADERS }
        );
      }

      return null;
}