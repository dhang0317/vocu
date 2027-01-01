import { NextResponse } from 'next/server';
import { getWordSetIds, wordBelongsToSet } from '@/lib/wordMembership';
import {
  updateWorkspaceTransaction,
  loadMcpQuizzesFromSubcollection,
} from '@/lib/firestoreSync';
import { VocuWorkspaceDoc } from '@/lib/firestoreSync';
import { toTraditionalTW } from '@/lib/zhConvert';
import { QuizItem } from '@/types/vocu';
import { getLemmaCandidates, resolveWordSet, CORS_HEADERS } from '../helpers';

export async function handleWordSetReadAndConvert(
  toolName: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  args: any,
  id: unknown,
  workspace: VocuWorkspaceDoc
): Promise<NextResponse | null> {
      if (toolName === 'convert_set_to_traditional') {
        const rawSetId = typeof args.setId === 'string' ? args.setId.trim() : '';
        const dryRun = args.dryRun === true;
        let targetSetIds: Set<string> | null = null;
        let targetTitle = '全部單字集';
        if (rawSetId) {
          const matched = resolveWordSet(workspace.wordSets, rawSetId);
          if (!matched) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                result: {
                  isError: true,
                  content: [
                    {
                      type: 'text',
                      text: `找不到單字集：${rawSetId}（請傳入單字集 ID 或精確名稱）`,
                    },
                  ],
                },
              },
              { headers: CORS_HEADERS }
            );
          }
          targetTitle = matched.title;
          targetSetIds = new Set<string>([matched.id]);
          for (const s of workspace.wordSets) {
            if (s.parentId === matched.id) targetSetIds.add(s.id);
          }
        }

        let scannedCount = 0;
        let convertedCount = 0;
        const sampleChanges: Array<{ term: string; before: string; after: string }> = [];

        if (dryRun) {
          for (const w of workspace.words) {
            if (targetSetIds && !getWordSetIds(w).some((setId) => targetSetIds.has(setId))) continue;
            scannedCount++;
            const nextDef = toTraditionalTW(w.definition || '');
            if (nextDef !== (w.definition || '')) {
              convertedCount++;
              if (sampleChanges.length < 10) {
                sampleChanges.push({
                  term: w.term,
                  before: w.definition,
                  after: nextDef,
                });
              }
            }
          }
        } else {
          const txRes = await updateWorkspaceTransaction((current) => {
            scannedCount = 0;
            convertedCount = 0;
            sampleChanges.length = 0;
            const base = current || workspace;
            const nextWords = base.words.map((w) => {
              if (targetSetIds && !getWordSetIds(w).some((setId) => targetSetIds.has(setId))) return w;
              scannedCount++;
              const nextDef = toTraditionalTW(w.definition || '');
              if (nextDef !== (w.definition || '')) {
                convertedCount++;
                if (sampleChanges.length < 10) {
                  sampleChanges.push({
                    term: w.term,
                    before: w.definition,
                    after: nextDef,
                  });
                }
                return { ...w, definition: nextDef };
              }
              return w;
            });
            return {
              next:
                convertedCount === 0
                  ? base
                  : {
                      ...base,
                      words: nextWords,
                      updatedAt: new Date().toISOString(),
                    },
              result: { scannedCount, convertedCount },
            };
          });

          if (!txRes.ok) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                error: { code: -32603, message: `Firestore 寫入失敗: ${txRes.error}` },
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
                    message: dryRun
                      ? `預覽完成：「${targetTitle}」掃描 ${scannedCount} 字，其中 ${convertedCount} 字可轉為台灣正體（未寫入）。`
                      : `轉換完成：「${targetTitle}」掃描 ${scannedCount} 字，已將 ${convertedCount} 字轉為台灣正體。`,
                    targetTitle,
                    dryRun,
                    scannedCount,
                    convertedCount,
                    sampleChanges,
                  }),
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'get_word_sets') {
        let sets = workspace.wordSets;
        if (typeof args.setId === 'string' && args.setId.trim()) {
          const matched = resolveWordSet(workspace.wordSets, args.setId);
          if (!matched) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                result: {
                  isError: true,
                  content: [{ type: 'text', text: `找不到單字集：${args.setId.trim()}（請傳入單字集 ID 或精確名稱）` }],
                },
              },
              { headers: CORS_HEADERS }
            );
          }
          sets = [matched];
        } else if (args.excludeBelowDivider !== false) {
          sets = sets.filter((ws) => ws.belowDivider !== true);
        }

        const subQuizzes = await loadMcpQuizzesFromSubcollection();
        const mergedQuizzes = new Map<string, QuizItem>();
        [...workspace.quizBank, ...subQuizzes].forEach((q) => mergedQuizzes.set(q.id, q));
        const answeredHashes = new Set((workspace.practiceLogs || []).map((l) => l.questionHash).filter((h): h is string => Boolean(h && h.trim())));
        const quizStatsBySetId = new Map<
          string,
          {
            total: number;
            multiple_choice_cloze: number;
            letter_hint_cloze: number;
            word_bank_cloze: number;
            other: number;
            unansweredTotal: number;
            unanswered_mc: number;
            unanswered_lh: number;
            unanswered_wb: number;
            unanswered_other: number;
          }
        >();
        for (const q of mergedQuizzes.values()) {
          if (!quizStatsBySetId.has(q.setId)) {
            quizStatsBySetId.set(q.setId, {
              total: 0,
              multiple_choice_cloze: 0,
              letter_hint_cloze: 0,
              word_bank_cloze: 0,
              other: 0,
              unansweredTotal: 0,
              unanswered_mc: 0,
              unanswered_lh: 0,
              unanswered_wb: 0,
              unanswered_other: 0,
            });
          }
          const st = quizStatsBySetId.get(q.setId)!;
          const isUnanswered = !q.questionHash || !answeredHashes.has(q.questionHash);
          st.total++;
          if (isUnanswered) st.unansweredTotal++;
          if (q.type === 'multiple_choice_cloze') {
            st.multiple_choice_cloze++;
            if (isUnanswered) st.unanswered_mc++;
          } else if (q.type === 'letter_hint_cloze') {
            st.letter_hint_cloze++;
            if (isUnanswered) st.unanswered_lh++;
          } else if (q.type === 'word_bank_cloze') {
            st.word_bank_cloze++;
            if (isUnanswered) st.unanswered_wb++;
          } else {
            st.other++;
            if (isUnanswered) st.unanswered_other++;
          }
        }

        const coveredTermsBySetId = new Map<string, Set<string>>();
        const coveredGlobalTerms = new Set<string>();
        const addCovered = (sid: string, term: string) => {
          if (!coveredTermsBySetId.has(sid)) coveredTermsBySetId.set(sid, new Set());
          const bag = coveredTermsBySetId.get(sid)!;
          const cleanTerm = term.replace(/^(?:\([A-J]\)\s*|[A-J][\.\)\:：]\s*|[A-J]\s+)/, '').trim();
          for (const c of getLemmaCandidates(cleanTerm)) {
            bag.add(c);
            coveredGlobalTerms.add(c);
          }
        };
        for (const q of mergedQuizzes.values()) {
          if (q.type === 'word_bank_cloze') {
            for (const ans of q.answers ?? []) {
              const t = typeof ans === 'string' ? ans : String((ans as unknown as Record<string, unknown>)?.term || '');
              if (t.trim()) addCovered(q.setId, t);
            }
          } else if ('targetTerm' in q && q.targetTerm) {
            addCovered(q.setId, String(q.targetTerm));
          }
        }

        const allSetsWithCount = sets.map((s) => {
          const qs = quizStatsBySetId.get(s.id) || {
            total: 0,
            multiple_choice_cloze: 0,
            letter_hint_cloze: 0,
            word_bank_cloze: 0,
            other: 0,
            unansweredTotal: 0,
            unanswered_mc: 0,
            unanswered_lh: 0,
            unanswered_wb: 0,
            unanswered_other: 0,
          };
          const setWords = workspace.words.filter((w) => wordBelongsToSet(w, s.id));
          const wordCount = setWords.length;
          const covered = coveredTermsBySetId.get(s.id);
          const zeroQuizWordCount = covered
            ? setWords.filter((w) => {
                const term = String(w.term || '').trim();
                return !getLemmaCandidates(term).some((c) => covered.has(c));
              }).length
            : wordCount;
          const globalZeroQuizWordCount = setWords.filter(
            (w) => !getLemmaCandidates(String(w.term || '')).some((c) => coveredGlobalTerms.has(c))
          ).length;
          const avgQuizzesPerWord = wordCount > 0 ? Number((qs.total / wordCount).toFixed(2)) : 0;
          const fieldsMode =
            args.fields === 'compact' || args.fields === 'summary' || args.fields === 'full'
              ? args.fields
              : undefined;
          if (fieldsMode === 'compact') {
            return {
              id: s.id,
              title: s.title,
              pinned: Boolean(s.pinned),
              belowDivider: Boolean(s.belowDivider),
              wordCount,
              quizCount: qs.total,
              zeroQuizWordCount,
              globalZeroQuizWordCount,
            };
          }
          return {
            ...s,
            pinned: Boolean(s.pinned),
            belowDivider: Boolean(s.belowDivider),
            wordCount,
            quizCount: qs.total,
            zeroQuizWordCount,
            globalZeroQuizWordCount,
            avgQuizzesPerWord,
            unansweredQuizCount: qs.unansweredTotal,
            ...(qs.unansweredTotal !== qs.total
              ? {
                  unansweredQuizCountsByType: {
                    multiple_choice_cloze: qs.unanswered_mc,
                    letter_hint_cloze: qs.unanswered_lh,
                    word_bank_cloze: qs.unanswered_wb,
                    other: qs.unanswered_other,
                  },
                }
              : {}),
            quizCountsByType: {
              multiple_choice_cloze: qs.multiple_choice_cloze,
              letter_hint_cloze: qs.letter_hint_cloze,
              word_bank_cloze: qs.word_bank_cloze,
              other: qs.other,
            },
          };
        });
        const matchedSetIds = new Set(sets.map((s) => s.id));
        const allWords = workspace.words.filter((w) => getWordSetIds(w).some((setId) => matchedSetIds.has(setId)));

        const rawOffset = typeof args.offset === 'number' ? Math.floor(args.offset) : 0;
        const offset = Math.max(0, rawOffset);
        const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : Infinity;

        const rawSetOffset =
          typeof args.setOffset === 'number'
            ? Math.floor(args.setOffset)
            : !args.setId
              ? offset
              : 0;
        const setOffset = Math.max(0, rawSetOffset);
        const setLimit =
          typeof args.setLimit === 'number' && args.setLimit > 0
            ? Math.floor(args.setLimit)
            : !args.setId && Number.isFinite(limit)
              ? limit
              : Infinity;

        const pagedSets = Number.isFinite(setLimit)
          ? allSetsWithCount.slice(setOffset, setOffset + setLimit)
          : allSetsWithCount.slice(setOffset);
        const wordSetsHasMore = setOffset + pagedSets.length < allSetsWithCount.length;
        const wordSetsNextOffset = wordSetsHasMore ? setOffset + pagedSets.length : null;

        const includeWords =
          args.fields === 'full'
            ? true
            : args.fields === 'compact' || args.fields === 'summary'
              ? false
              : typeof args.includeWords === 'boolean'
                ? args.includeWords
                : Boolean(args.setId);
        const pagedWords = includeWords
          ? Number.isFinite(limit)
            ? allWords.slice(offset, offset + limit)
            : allWords.slice(offset)
          : [];
        const hasMore = includeWords ? offset + pagedWords.length < allWords.length : false;
        const nextOffset = hasMore ? offset + pagedWords.length : null;

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    totalWordSets: allSetsWithCount.length,
                    setOffset,
                    setLimit: Number.isFinite(setLimit) ? setLimit : null,
                    wordSetsHasMore,
                    wordSetsNextOffset,
                    totalWords: allWords.length,
                    wordSets: pagedSets,
                    ...(includeWords
                      ? {
                          offset,
                          limit: Number.isFinite(limit) ? limit : null,
                          hasMore,
                          nextOffset,
                          words: pagedWords.map(({ id, setId, term, pos, definition }) => ({
                            id,
                            setId,
                            term,
                            pos,
                            definition,
                          })),
                        }
                      : {}),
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
