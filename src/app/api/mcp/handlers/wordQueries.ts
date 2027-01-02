import { NextResponse } from 'next/server';
import { getWordSetIds, wordBelongsToSet } from '@/lib/wordMembership';
import {
  VocuWorkspaceDoc,
  loadMcpQuizzesBySetId,
  loadMcpQuizzesFromSubcollection,
  loadWordsBySetIdFromIndex,
} from '@/lib/firestoreSync';
import { QuizItem } from '@/types/vocu';
import {
  getLemmaCandidates,
  resolveWordSet,
  CORS_HEADERS,
} from '../helpers';

export async function handleWordQueryTool(
  toolName: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  args: any,
  id: unknown,
  workspace: VocuWorkspaceDoc
): Promise<NextResponse | null> {
      if (toolName === 'find_word') {
        const batchTerms = Array.isArray(args.terms)
          ? (args.terms as unknown[]).map((t) => String(t || '').trim()).filter(Boolean)
          : [];
        const singleTerm = String(args.term || '').trim();
        const queries = batchTerms.length > 0 ? batchTerms : singleTerm ? [singleTerm] : [];
        const rawSetKey = typeof args.setId === 'string' ? args.setId.trim() : '';

        // 支援直接依 setId 分頁列舉單字集內的詞條（免除一定要給關鍵字的限制）
        if (queries.length === 0 && rawSetKey) {
          const matchedSet = resolveWordSet(workspace.wordSets, rawSetKey);
          if (!matchedSet) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                result: {
                  isError: true,
                  content: [{ type: 'text', text: `找不到單字集：${rawSetKey}` }],
                },
              },
              { headers: CORS_HEADERS }
            );
          }
          const includeChildren = args.includeChildren !== false;
          const targetSetIds = new Set<string>([matchedSet.id]);
          if (includeChildren) {
            for (const s of workspace.wordSets) {
              if (s.parentId === matchedSet.id) targetSetIds.add(s.id);
            }
          }
          const offset = typeof args.offset === 'number' && args.offset > 0 ? Math.floor(args.offset) : 0;
          const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : 100;
          const indexedGroups = await Promise.all(
            Array.from(targetSetIds).map((sid) => loadWordsBySetIdFromIndex(sid))
          );
          const setWords = indexedGroups.every((g) => g !== null)
            ? Array.from(
                new Map(
                  indexedGroups
                    .flatMap((g) => g || [])
                    .map((w) => [w.id, w])
                ).values()
              )
            : workspace.words.filter((w) =>
                getWordSetIds(w).some((setId) => targetSetIds.has(setId))
              );
          const paged = setWords.slice(offset, offset + limit).map((w) => ({
            id: w.id,
            setId: w.setId,
            setIds: getWordSetIds(w),
            term: w.term,
            pos: w.pos || '',
            definition: w.definition || '',
          }));
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      setId: matchedSet.id,
                      setTitle: matchedSet.title,
                      total: setWords.length,
                      offset,
                      limit,
                      returned: paged.length,
                      hasMore: offset + paged.length < setWords.length,
                      words: paged,
                    }),
                  },
                ],
              },
            },
            { headers: CORS_HEADERS }
          );
        }

        if (queries.length === 0) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [{ type: 'text', text: '請提供要搜尋的 term、terms 陣列，或指定 setId 以分頁列舉詞條。' }],
              },
            },
            { headers: CORS_HEADERS }
          );
        }

        const setTitleById = new Map(workspace.wordSets.map((s) => [s.id, s.title]));
        const subQuizzes = await loadMcpQuizzesFromSubcollection();
        const mergedQuizzes = new Map<string, QuizItem>();
        [...workspace.quizBank, ...subQuizzes].forEach((q) => mergedQuizzes.set(q.id, q));
        const allQuizzes = Array.from(mergedQuizzes.values());

        const runQuery = (rawTerm: string) => {
          const isNonAscii = /[^\x00-\x7F]/.test(rawTerm);
          const lowerRaw = rawTerm.toLowerCase();
          const queryCands = new Set(getLemmaCandidates(rawTerm));

          const matchedWords = workspace.words.filter((w) => {
            if (isNonAscii) {
              return String(w.definition || '').toLowerCase().includes(lowerRaw);
            }
            const wCands = getLemmaCandidates(String(w.term || ''));
            return wCands.some((c) => queryCands.has(c));
          });

          const sameSetTermCount = new Map<string, number>();
          const validWordIdsBySet = new Map<string, Set<string>>();
          for (const w of workspace.words) {
            for (const membershipId of getWordSetIds(w)) {
              const k = `${membershipId}::${String(w.term || '').trim().toLowerCase()}`;
              sameSetTermCount.set(k, (sameSetTermCount.get(k) || 0) + 1);
              if (!validWordIdsBySet.has(membershipId)) validWordIdsBySet.set(membershipId, new Set());
              validWordIdsBySet.get(membershipId)!.add(w.id);
            }
          }

          const matches = matchedWords.map((w) => {
            const wCands = new Set(getLemmaCandidates(String(w.term || '')));
            const memberships = getWordSetIds(w);
            const setWordIds = new Set(memberships.flatMap((membershipId) => Array.from(validWordIdsBySet.get(membershipId) || [])));
            const hasDuplicateTermInSet = memberships.some((membershipId) =>
              (sameSetTermCount.get(`${membershipId}::${String(w.term || '').trim().toLowerCase()}`) || 0) > 1
            );
            let mc = 0;
            let lh = 0;
            let wb = 0;
            for (const q of allQuizzes) {
              if (!memberships.includes(q.setId)) continue;
              if (q.type === 'word_bank_cloze') {
                const hit = (q.answers || []).some((a) => {
                  const t = typeof a === 'string' ? a : String((a as unknown as Record<string, unknown>)?.term || '');
                  return getLemmaCandidates(t).some((c) => wCands.has(c));
                });
                if (hit) wb++;
              } else {
                const hasExplicitValidWordId = Boolean(q.wordId && setWordIds?.has(q.wordId));
                const hit = hasExplicitValidWordId
                  ? q.wordId === w.id
                  : getLemmaCandidates(String(q.targetTerm || '')).some((c) => wCands.has(c));
                if (hit) {
                  if (q.type === 'multiple_choice_cloze') mc++;
                  else if (q.type === 'letter_hint_cloze') lh++;
                }
              }
            }
            return {
              setId: w.setId,
              setIds: memberships,
              setTitle: setTitleById.get(w.setId) || w.setId,
              wordId: w.id,
              term: w.term,
              pos: w.pos,
              definition: w.definition,
              ...(hasDuplicateTermInSet ? { hasDuplicateTermInSet: true } : {}),
              quizCount: mc + lh + wb,
              quizCountsByType: {
                multiple_choice_cloze: mc,
                letter_hint_cloze: lh,
                word_bank_cloze: wb,
              },
            };
          });

          return { query: rawTerm, matchCount: matches.length, matches };
        };

        const payload =
          batchTerms.length > 0
            ? { totalQueries: queries.length, results: queries.map(runQuery) }
            : runQuery(queries[0]);

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(payload) }],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'get_used_words') {
        const filterType = typeof args.type === 'string' ? args.type.trim() : '';
        let scopedSetId: string | null = null;
        if (typeof args.setId === 'string' && args.setId.trim()) {
          const rawKey = args.setId.trim();
          const matchedSet = workspace.wordSets.find(
            (s) => s.id === rawKey || s.title.trim().toLowerCase() === rawKey.toLowerCase()
          );
          if (!matchedSet) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                error: { code: -32602, message: `找不到單字集：${rawKey}` },
              },
              { headers: CORS_HEADERS }
            );
          }
          scopedSetId = matchedSet.id;
        }

        const rawOffset = typeof args.offset === 'number' ? Math.floor(args.offset) : 0;
        const offset = Math.max(0, rawOffset);
        const limit =
          typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : Infinity;

        const byType: Record<string, Map<string, number>> = {
          word_bank_cloze: new Map(),
          multiple_choice_cloze: new Map(),
          letter_hint_cloze: new Map(),
        };
        const rawByType: Record<string, Map<string, number>> = {
          word_bank_cloze: new Map(),
          multiple_choice_cloze: new Map(),
          letter_hint_cloze: new Map(),
        };

        const subQuizzes = scopedSetId
          ? await loadMcpQuizzesBySetId(scopedSetId)
          : await loadMcpQuizzesFromSubcollection();
        const mergedMap = new Map<string, (typeof workspace.quizBank)[number]>();
        [...workspace.quizBank, ...subQuizzes].forEach((q) => mergedMap.set(q.id, q));

        const canonTermMap = new Map<string, string>();
        const relevantWords = scopedSetId
          ? workspace.words.filter((w) => wordBelongsToSet(w, scopedSetId))
          : workspace.words;
        for (const w of relevantWords) {
          const base = String(w.term || '').trim().toLowerCase();
          if (!base) continue;
          canonTermMap.set(base, base);
        }
        for (const w of relevantWords) {
          const base = String(w.term || '').trim().toLowerCase();
          if (!base) continue;
          for (const c of getLemmaCandidates(base)) {
            if (!canonTermMap.has(c)) canonTermMap.set(c, base);
          }
        }
        const toCanonicalTerm = (raw: string): string => {
          const lower = raw.trim().toLowerCase();
          const direct = canonTermMap.get(lower);
          if (direct) return direct;
          for (const c of getLemmaCandidates(lower)) {
            const hit = canonTermMap.get(c);
            if (hit) return hit;
          }
          return lower;
        };

        const excludeBelowDivider =
          typeof args.excludeBelowDivider === 'boolean' ? args.excludeBelowDivider : !scopedSetId;
        const belowIds = excludeBelowDivider
          ? new Set(workspace.wordSets.filter((ws) => ws.belowDivider === true).map((ws) => ws.id))
          : null;

        for (const q of mergedMap.values()) {
          if (scopedSetId && q.setId !== scopedSetId) continue;
          if (belowIds && belowIds.has(q.setId)) continue;
          if (!byType[q.type]) continue;
          if (q.type === 'word_bank_cloze') {
            const extractedTerms = new Set<string>();
            for (const opt of q.options ?? []) {
              const raw = opt as unknown;
              let t = '';
              if (typeof raw === 'string') {
                t = raw.replace(/^(?:\([A-J]\)\s*|[A-J][\.\)\:]\s*|[A-J]\s+)/, '').trim();
              } else if (raw && typeof raw === 'object') {
                const obj = raw as Record<string, unknown>;
                t = String(obj.term || obj.word || obj.text || obj.value || '').trim();
              }
              if (t && !/^[A-J]$/.test(t)) extractedTerms.add(t.toLowerCase());
            }
            for (const ans of q.answers ?? []) {
              const raw = ans as unknown;
              let t = '';
              if (typeof raw === 'string') {
                t = raw.replace(/^(?:\([A-J]\)\s*|[A-J][\.\)\:]\s*|[A-J]\s+)/, '').trim();
              } else if (raw && typeof raw === 'object') {
                const obj = raw as Record<string, unknown>;
                t = String(obj.term || obj.word || obj.answer || obj.text || obj.value || '').trim();
              }
              if (t && !/^[A-J]$/.test(t)) extractedTerms.add(t.toLowerCase());
            }
            for (const rawKey of extractedTerms) {
              rawByType[q.type].set(rawKey, (rawByType[q.type].get(rawKey) ?? 0) + 1);
            }
            const canonExtracted = new Set(Array.from(extractedTerms).map(toCanonicalTerm));
            for (const key of canonExtracted) {
              byType[q.type].set(key, (byType[q.type].get(key) ?? 0) + 1);
            }
          } else if ('targetTerm' in q && q.targetTerm) {
            const term = String(q.targetTerm).trim();
            if (term) {
              const rawLower = term.toLowerCase();
              rawByType[q.type].set(rawLower, (rawByType[q.type].get(rawLower) ?? 0) + 1);
              const key = toCanonicalTerm(term);
              byType[q.type].set(key, (byType[q.type].get(key) ?? 0) + 1);
            }
          }
        }

        const groupByLemma = args.groupByLemma === true;
        const sortBy = String(args.sortBy || 'alphabetical');
        const compareEntry = (a: { term: string; count: number }, b: { term: string; count: number }) => {
          if (sortBy === 'count_desc') return b.count - a.count || a.term.localeCompare(b.term);
          if (sortBy === 'count_asc') return a.count - b.count || a.term.localeCompare(b.term);
          return a.term.localeCompare(b.term);
        };
        const formatMap = (m: Map<string, number>, rawM?: Map<string, number>) => {
          let allEntries: Array<{ term: string; count: number; variants?: Array<{ term: string; count: number }> }>;
          if (groupByLemma && rawM) {
            const grouped = new Map<string, { total: number; variants: Array<{ term: string; count: number }> }>();
            const knownCanonicalTerms = new Set(m.keys());
            for (const [rawTerm, count] of rawM.entries()) {
              const canon = toCanonicalTerm(rawTerm);
              const cands = getLemmaCandidates(canon).sort((a, b) => a.length - b.length || a.localeCompare(b));
              const root = cands.find((candidate) => knownCanonicalTerms.has(candidate)) || canon;
              if (!grouped.has(root)) grouped.set(root, { total: 0, variants: [] });
              const g = grouped.get(root)!;
              g.total += count;
              g.variants.push({ term: rawTerm, count });
            }
            allEntries = Array.from(grouped.entries())
              .map(([term, info]) => ({
                term,
                count: info.total,
                variants: info.variants.sort((a, b) => b.count - a.count || a.term.localeCompare(b.term)),
              }))
              .sort(compareEntry);
          } else {
            allEntries = Array.from(m.entries())
              .map(([term, count]) => ({ term, count }))
              .sort(compareEntry);
          }
          const paged = Number.isFinite(limit)
            ? allEntries.slice(offset, offset + limit)
            : allEntries.slice(offset);
          const hasMore = offset + paged.length < allEntries.length;
          return {
            uniqueCount: allEntries.length,
            offset,
            limit: Number.isFinite(limit) ? limit : null,
            returnedCount: paged.length,
            hasMore,
            nextOffset: hasMore ? offset + paged.length : null,
            terms: paged,
          };
        };

        const payload = filterType && byType[filterType]
          ? { setId: scopedSetId, [filterType]: formatMap(byType[filterType], rawByType[filterType]) }
          : {
              setId: scopedSetId,
              word_bank_cloze: formatMap(byType.word_bank_cloze, rawByType.word_bank_cloze),
              multiple_choice_cloze: formatMap(byType.multiple_choice_cloze, rawByType.multiple_choice_cloze),
              letter_hint_cloze: formatMap(byType.letter_hint_cloze, rawByType.letter_hint_cloze),
            };

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(payload) }],
            },
          },
          { headers: CORS_HEADERS }
        );
      }


  return null;
}
