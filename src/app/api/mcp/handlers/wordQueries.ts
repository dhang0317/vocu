import { NextResponse } from 'next/server';
import {
  VocuWorkspaceDoc,
  loadMcpQuizzesFromSubcollection,
} from '@/lib/firestoreSync';
import { analyzeWordPriority } from '@/lib/quizEngine';
import { QuizItem } from '@/types/vocu';
import {
  getLemmaCandidates,
  matchTermInMap,
  resolveWordSet,
  normalizePosGroups,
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
        if (queries.length === 0) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [{ type: 'text', text: '請提供要搜尋的 term 或 terms 陣列。' }],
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
            const k = `${w.setId}::${String(w.term || '').trim().toLowerCase()}`;
            sameSetTermCount.set(k, (sameSetTermCount.get(k) || 0) + 1);
            if (!validWordIdsBySet.has(w.setId)) validWordIdsBySet.set(w.setId, new Set());
            validWordIdsBySet.get(w.setId)!.add(w.id);
          }

          const matches = matchedWords.map((w) => {
            const wCands = new Set(getLemmaCandidates(String(w.term || '')));
            const setWordIds = validWordIdsBySet.get(w.setId);
            const hasDuplicateTermInSet =
              (sameSetTermCount.get(`${w.setId}::${String(w.term || '').trim().toLowerCase()}`) || 0) > 1;
            let mc = 0;
            let lh = 0;
            let wb = 0;
            for (const q of allQuizzes) {
              if (q.setId !== w.setId) continue;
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

      if (toolName === 'get_weak_words') {
        const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : 10;
        const offset = typeof args.offset === 'number' && args.offset > 0 ? Math.floor(args.offset) : 0;
        const scopedSetIds = new Set<string>();
        const rawSetKeys: string[] = [];
        if (Array.isArray(args.setIds)) {
          for (const k of args.setIds as unknown[]) {
            const sKey = String(k || '').trim();
            if (sKey) rawSetKeys.push(sKey);
          }
        }
        if (typeof args.setId === 'string' && args.setId.trim()) {
          rawSetKeys.push(args.setId.trim());
        }
        for (const rawKey of rawSetKeys) {
          const matchedSet = resolveWordSet(workspace.wordSets, rawKey);
          if (!matchedSet) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                result: {
                  isError: true,
                  content: [{ type: 'text', text: `找不到單字集：${rawKey}（請傳入單字集 ID 或名稱）` }],
                },
              },
              { headers: CORS_HEADERS }
            );
          }
          scopedSetIds.add(matchedSet.id);
        }
        const scopedSetId: string | null = scopedSetIds.size === 1 ? Array.from(scopedSetIds)[0] : null;
        const hasScope = scopedSetIds.size > 0;

        const excludeBelowDivider =
          typeof args.excludeBelowDivider === 'boolean' ? args.excludeBelowDivider : !hasScope;
        const belowDividerSetIds = excludeBelowDivider
          ? new Set(workspace.wordSets.filter((ws) => ws.belowDivider === true).map((ws) => ws.id))
          : null;

        let targetWords = hasScope
          ? workspace.words.filter((w) => scopedSetIds.has(w.setId))
          : workspace.words;
        if (belowDividerSetIds && belowDividerSetIds.size > 0) {
          targetWords = targetWords.filter((w) => !belowDividerSetIds.has(w.setId));
        }

        const forQuizType = typeof args.forQuizType === 'string' ? args.forQuizType.trim() : '';
        const isLetterHintQuery =
          forQuizType === 'letter_hint_cloze' ||
          (typeof args.type === 'string' && args.type.trim() === 'letter_hint_cloze') ||
          (typeof args.quizType === 'string' && args.quizType.trim() === 'letter_hint_cloze');
        const isWordBankQuery = forQuizType === 'word_bank_cloze';
        const isMcQuery = forQuizType === 'multiple_choice_cloze';
        const isBalancedCloze = args.balancedPosForCloze === true;
        const effectiveWordsOnly =
          typeof args.wordsOnly === 'boolean'
            ? args.wordsOnly
            : isLetterHintQuery || isWordBankQuery || isBalancedCloze;
        const effectiveExcludeParenthetical =
          typeof args.excludeParenthetical === 'boolean'
            ? args.excludeParenthetical
            : isLetterHintQuery || isWordBankQuery || isMcQuery || isBalancedCloze;

        if (effectiveWordsOnly) {
          targetWords = targetWords.filter((w) => {
            const t = String(w.term || '').trim();
            return /^[a-z][a-z'-]*$/i.test(t) && t === t.toLowerCase();
          });
        } else if (args.excludePhrases === true) {
          targetWords = targetWords.filter((w) => !/\s/.test(String(w.term || '').trim()));
        }
        if (effectiveExcludeParenthetical) {
          targetWords = targetWords.filter((w) => {
            const t = String(w.term || '').trim();
            return !/[()]/.test(t) && !/\b(?:someone|one|something|sb|sth)(?:'s)?\b/i.test(t);
          });
        }

        const requestedPosGroups = normalizePosGroups(args.pos);
        if (requestedPosGroups.length > 0) {
          const reqSet = new Set(requestedPosGroups);
          targetWords = targetWords.filter((w) => normalizePosGroups(w.pos).some((g) => reqSet.has(g)));
        }

        const excludedTypesSet = new Set<string>();
        if (typeof args.excludeUsedType === 'string' && args.excludeUsedType.trim()) {
          excludedTypesSet.add(args.excludeUsedType.trim());
        }
        for (const arr of [args.excludeUsedTypes, args.excludeTypes]) {
          if (Array.isArray(arr)) {
            for (const v of arr as unknown[]) {
              const sv = String(v || '').trim();
              if (sv) excludedTypesSet.add(sv);
            }
          }
        }
        if (excludedTypesSet.size > 0) {
          const usedTerms = new Set<string>();
          const subQ = await loadMcpQuizzesFromSubcollection();
          for (const q of [...workspace.quizBank, ...subQ]) {
            if (!excludedTypesSet.has(q.type)) continue;
            if (hasScope && !scopedSetIds.has(q.setId)) continue;
            if (q.type === 'word_bank_cloze') {
              for (const ans of q.answers ?? []) {
                const t = typeof ans === 'string' ? ans : String((ans as unknown as Record<string, unknown>)?.term || '');
                for (const c of getLemmaCandidates(t)) usedTerms.add(c);
              }
            } else if ('targetTerm' in q && q.targetTerm) {
              for (const c of getLemmaCandidates(String(q.targetTerm))) usedTerms.add(c);
            }
          }
          targetWords = targetWords.filter((w) => !getLemmaCandidates(String(w.term || '')).some((c) => usedTerms.has(c)));
        }

        const prioritizeLowQuizCount = args.prioritizeLowQuizCount === true;
        const onlyZeroQuizWords = args.onlyZeroQuizWords === true;
        const hasMaxQuizCount =
          onlyZeroQuizWords || (typeof args.maxQuizCount === 'number' && Number.isFinite(args.maxQuizCount));
        const maxQuizCount = onlyZeroQuizWords
          ? 0
          : typeof args.maxQuizCount === 'number' && Number.isFinite(args.maxQuizCount)
            ? Math.floor(args.maxQuizCount as number)
            : Infinity;
        const includeGlobalQuizCount = args.includeGlobalQuizCount !== false;
        const onlyGlobalZeroQuizWords = args.onlyGlobalZeroQuizWords === true;
        const hasGlobalMaxQuizCount =
          onlyGlobalZeroQuizWords ||
          (typeof args.globalMaxQuizCount === 'number' && Number.isFinite(args.globalMaxQuizCount));
        const globalMaxQuizCount = onlyGlobalZeroQuizWords
          ? 0
          : typeof args.globalMaxQuizCount === 'number' && Number.isFinite(args.globalMaxQuizCount)
            ? Math.floor(args.globalMaxQuizCount as number)
            : Infinity;
        const countQuizType =
          typeof args.type === 'string' && args.type.trim()
            ? args.type.trim()
            : typeof args.quizType === 'string'
              ? args.quizType.trim()
              : '';
        const targetTypes: string[] = Array.isArray(args.targetTypes)
          ? (args.targetTypes as unknown[]).map((v) => String(v || '').trim()).filter(Boolean)
          : [];
        const allStandardTypes = ['multiple_choice_cloze', 'letter_hint_cloze', 'word_bank_cloze'] as const;
        const prioritizeGlobalLowQuizCount = args.prioritizeGlobalLowQuizCount === true;
        const includeExistingSentences = args.includeExistingSentences === true;
        const needLocalCount = true;
        const needGlobalCount = includeGlobalQuizCount || hasGlobalMaxQuizCount || prioritizeGlobalLowQuizCount;

        let quizCountByWordKey: Map<string, number> | null = null;
        let quizCountsByTypeByWordKey: Map<string, { multiple_choice_cloze: number; letter_hint_cloze: number; word_bank_cloze: number }> | null = null;
        let globalQuizCountByLemma: Map<string, number> | null = null;
        const existingSentencesByLemma = includeExistingSentences ? new Map<string, string[]>() : null;
        if (needLocalCount || needGlobalCount) {
          if (needLocalCount) {
            quizCountByWordKey = new Map<string, number>();
            quizCountsByTypeByWordKey = new Map();
          }
          if (needGlobalCount) globalQuizCountByLemma = new Map<string, number>();
          const subQ = await loadMcpQuizzesFromSubcollection();
          const mergedQ = new Map<string, QuizItem>();
          [...workspace.quizBank, ...subQ].forEach((q) => mergedQ.set(q.id, q));
          const canonBySetLemma = new Map<string, string>();
          const canonGlobalLemma = new Map<string, string>();
          for (const w of targetWords) {
            const base = String(w.term || '').trim().toLowerCase();
            if (!base) continue;
            canonBySetLemma.set(`${w.setId}::${base}`, base);
            canonGlobalLemma.set(base, base);
            for (const c of getLemmaCandidates(base)) {
              const ck = `${w.setId}::${c}`;
              if (!canonBySetLemma.has(ck)) canonBySetLemma.set(ck, base);
              if (!canonGlobalLemma.has(c)) canonGlobalLemma.set(c, base);
            }
          }
          const bump = (sid: string, term: string, qType?: string) => {
            const rawLower = term.trim().toLowerCase();
            if (quizCountByWordKey && (!hasScope || scopedSetIds.has(sid))) {
              let resolved = canonBySetLemma.get(`${sid}::${rawLower}`);
              if (!resolved) {
                for (const c of getLemmaCandidates(rawLower)) {
                  const hit = canonBySetLemma.get(`${sid}::${c}`);
                  if (hit) {
                    resolved = hit;
                    break;
                  }
                }
              }
              const k = `${sid}::${resolved || rawLower}`;
              if (!countQuizType || qType === countQuizType) {
                quizCountByWordKey.set(k, (quizCountByWordKey.get(k) || 0) + 1);
              }
              if (quizCountsByTypeByWordKey && (qType === 'multiple_choice_cloze' || qType === 'letter_hint_cloze' || qType === 'word_bank_cloze')) {
                if (!quizCountsByTypeByWordKey.has(k)) {
                  quizCountsByTypeByWordKey.set(k, { multiple_choice_cloze: 0, letter_hint_cloze: 0, word_bank_cloze: 0 });
                }
                quizCountsByTypeByWordKey.get(k)![qType]++;
              }
            }
            if (globalQuizCountByLemma) {
              let gResolved = canonGlobalLemma.get(rawLower);
              if (!gResolved) {
                for (const c of getLemmaCandidates(rawLower)) {
                  const hit = canonGlobalLemma.get(c);
                  if (hit) {
                    gResolved = hit;
                    break;
                  }
                }
              }
              const gk = gResolved || rawLower;
              globalQuizCountByLemma.set(gk, (globalQuizCountByLemma.get(gk) || 0) + 1);
            }
          };
          for (const q of mergedQ.values()) {
            if (!needGlobalCount && hasScope && !scopedSetIds.has(q.setId)) continue;
            // countQuizType applied in bump so quizCountsByType stays complete
            if (q.type === 'word_bank_cloze') {
              for (const ans of q.answers ?? []) {
                const t = typeof ans === 'string' ? ans : String((ans as unknown as Record<string, unknown>)?.term || '');
                if (t.trim()) bump(q.setId, t, q.type);
              }
            } else if ('targetTerm' in q && q.targetTerm) {
              bump(q.setId, String(q.targetTerm), q.type);
              if (existingSentencesByLemma && q.sentence) {
                const rawLower = String(q.targetTerm).trim().toLowerCase();
                let gKey = canonGlobalLemma.get(rawLower);
                if (!gKey) {
                  for (const c of getLemmaCandidates(rawLower)) {
                    const hit = canonGlobalLemma.get(c);
                    if (hit) { gKey = hit; break; }
                  }
                }
                const k = gKey || rawLower;
                const list = existingSentencesByLemma.get(k) || [];
                if (list.length < 3) {
                  const cleanS = String(q.sentence)
                    .replace(/[a-zA-Z]*\{\{BLANK\}\}[a-zA-Z]*/g, '{{BLANK}}')
                    .replace(/[a-zA-Z]*_{3,}[a-zA-Z]*/g, '{{BLANK}}')
                    .trim();
                  if (cleanS && !list.includes(cleanS)) {
                    list.push(cleanS);
                    existingSentencesByLemma.set(k, list);
                  }
                }
              }
            }
          }
        }

        const setTitleById = new Map(workspace.wordSets.map((ws) => [ws.id, ws.title]));
        const includeSameSetDistractors = args.includeSameSetDistractors === true;
        const wordsBySetPos = new Map<string, Array<{ term: string; pos: string; definition: string; posCount: number }>>();
        if (includeSameSetDistractors) {
          for (const w of workspace.words) {
            const groups = normalizePosGroups(w.pos);
            const posCount = groups.length || 1;
            for (const g of groups.length > 0 ? groups : ['']) {
              const key = `${w.setId}::${g}`;
              if (!wordsBySetPos.has(key)) wordsBySetPos.set(key, []);
              wordsBySetPos.get(key)!.push({ term: w.term, pos: w.pos, definition: w.definition, posCount });
            }
          }
          for (const list of wordsBySetPos.values()) {
            list.sort((a, b) => a.posCount - b.posCount);
          }
        }

        const cooldownThreshold = workspace.settings?.cooldownThreshold ?? 15;
        let analyzedAll = targetWords.map((w) => {
          const base = analyzeWordPriority(w, workspace.practiceLogs, cooldownThreshold);
          const extra: Record<string, unknown> = {
            setTitle: setTitleById.get(w.setId) || w.setId,
          };
          const lowerTerm = String(w.term || '').trim().toLowerCase();
          if (quizCountByWordKey) {
            const wk = `${w.setId}::${lowerTerm}`;
            extra.quizCount = quizCountByWordKey.get(wk) || 0;
            const byT = quizCountsByTypeByWordKey?.get(wk) || {
              multiple_choice_cloze: 0,
              letter_hint_cloze: 0,
              word_bank_cloze: 0,
            };
            extra.quizCountsByType = byT;
            const checkTypes = targetTypes.length > 0 ? targetTypes : Array.from(allStandardTypes);
            extra.missingTypes = checkTypes.filter((t) => (byT as Record<string, number>)[t] === 0);
          }
          if (globalQuizCountByLemma) {
            extra.globalQuizCount = globalQuizCountByLemma.get(lowerTerm) || 0;
          }
          if (existingSentencesByLemma) {
            extra.existingSentences = existingSentencesByLemma.get(lowerTerm) || [];
          }
          if (includeSameSetDistractors) {
            const groups = normalizePosGroups(w.pos);
            const seenTerms = new Set<string>([lowerTerm]);
            const targetIsSingleLowerWord = /^[a-z][a-z'-]*$/.test(String(w.term || '').trim());
            const strictSingleLower = args.wordsOnly === true || targetIsSingleLowerWord;
            const noPhrases = args.excludePhrases === true || strictSingleLower;
            const picked: Array<{ term: string; pos: string; definition: string }> = [];
            const tryAddFromGroup = (g: string, maxCount: number, isFallback = false) => {
              for (const c of wordsBySetPos.get(`${w.setId}::${g}`) || []) {
                const ct = c.term.trim();
                const cl = ct.toLowerCase();
                if (seenTerms.has(cl)) continue;
                if (/[()]/.test(ct)) continue;
                if ((noPhrases || isFallback) && /\s/.test(ct)) continue;
                if ((strictSingleLower || isFallback) && !/^[a-z][a-z'-]*$/.test(ct)) continue;
                seenTerms.add(cl);
                picked.push({ term: c.term, pos: c.pos, definition: c.definition });
                if (picked.length >= maxCount) break;
              }
            };
            for (const g of groups.length > 0 ? groups : ['']) {
              tryAddFromGroup(g, 6);
              if (picked.length >= 6) break;
            }
            let distractorFallback = false;
            if (picked.length < 3) {
              const fallbackMap: Record<string, string[]> = {
                abbr: ['n'],
                prep: ['adv', 'conj'],
                conj: ['adv', 'prep'],
                pron: ['n'],
                int: ['adv', 'adj'],
              };
              const fbGroups = new Set<string>();
              for (const g of groups) {
                for (const fg of fallbackMap[g] || []) fbGroups.add(fg);
              }
              for (const fg of fbGroups) {
                if (picked.length >= 3) break;
                const before = picked.length;
                tryAddFromGroup(fg, 3, true);
                if (picked.length > before) distractorFallback = true;
              }
              if (picked.length < 3) {
                for (const [k] of wordsBySetPos.entries()) {
                  if (!k.startsWith(`${w.setId}::`)) continue;
                  const g = k.slice(w.setId.length + 2);
                  const before = picked.length;
                  tryAddFromGroup(g, 3, true);
                  if (picked.length > before) distractorFallback = true;
                  if (picked.length >= 3) break;
                }
              }
            }
            extra.sameSetDistractors = picked;
            if (distractorFallback) {
              extra.distractorFallback = true;
              extra.insufficientSamePosDistractors = true;
            }
          }
          return { ...base, ...extra };
        });

        if (hasMaxQuizCount) {
          analyzedAll = analyzedAll.filter((item) => ((item as { quizCount?: number }).quizCount ?? 0) <= maxQuizCount);
        }
        if (hasGlobalMaxQuizCount) {
          analyzedAll = analyzedAll.filter(
            (item) => ((item as { globalQuizCount?: number }).globalQuizCount ?? 0) <= globalMaxQuizCount
          );
        }

        const useRandom = args.random === true;
        const shuffleInPlace = <T,>(arr: T[]) => {
          for (let i = arr.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [arr[i], arr[j]] = [arr[j], arr[i]];
          }
          return arr;
        };
        let sorted = analyzedAll;
        if (useRandom && (prioritizeGlobalLowQuizCount || prioritizeLowQuizCount)) {
          const buckets = new Map<number, typeof analyzedAll>();
          for (const item of analyzedAll) {
            const key = prioritizeGlobalLowQuizCount
              ? ((item as { globalQuizCount?: number }).globalQuizCount ?? 0)
              : ((item as { quizCount?: number }).quizCount ?? 0);
            if (!buckets.has(key)) buckets.set(key, []);
            buckets.get(key)!.push(item);
          }
          sorted = Array.from(buckets.keys())
            .sort((a, b) => a - b)
            .flatMap((k) => shuffleInPlace(buckets.get(k)!));
        } else if (useRandom) {
          sorted = shuffleInPlace([...analyzedAll]);
        } else {
          sorted = analyzedAll.sort((a, b) => {
            if (targetTypes.length > 0) {
              const ma = ((a as { missingTypes?: string[] }).missingTypes || []).length;
              const mb = ((b as { missingTypes?: string[] }).missingTypes || []).length;
              if (ma !== mb) return mb - ma;
            }
            const qa = (a as { quizCount?: number }).quizCount ?? 0;
            const qb = (b as { quizCount?: number }).quizCount ?? 0;
            const ga = (a as { globalQuizCount?: number }).globalQuizCount ?? 0;
            const gb = (b as { globalQuizCount?: number }).globalQuizCount ?? 0;
            if (prioritizeGlobalLowQuizCount) {
              if (ga !== gb) return ga - gb;
              if (qa !== qb) return qa - qb;
              return a.priorityTier - b.priorityTier;
            }
            if (prioritizeLowQuizCount) {
              if (qa !== qb) return qa - qb;
              return a.priorityTier - b.priorityTier;
            }
            if (a.priorityTier !== b.priorityTier) return a.priorityTier - b.priorityTier;
            return qa - qb;
          });
        }
        let analyzed = sorted.slice(offset, offset + limit);
        if (args.balancedPosForCloze === true) {
          const quotas: Array<[string, number]> = [
            ['v', 3],
            ['n', 3],
            ['adj', 3],
            ['adv', 1],
          ];
          const pickedIds = new Set<string>();
          const balanced: typeof sorted = [];
          for (const [posKey, quota] of quotas) {
            let count = 0;
            for (const item of sorted) {
              if (count >= quota) break;
              if (pickedIds.has(item.word.id)) continue;
              if (normalizePosGroups(item.word.pos).includes(posKey)) {
                pickedIds.add(item.word.id);
                balanced.push(item);
                count++;
              }
            }
          }
          const targetLen = typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : 10;
          for (const item of sorted) {
            if (balanced.length >= targetLen) break;
            if (pickedIds.has(item.word.id)) continue;
            pickedIds.add(item.word.id);
            balanced.push(item);
          }
          analyzed = balanced;
        }
        const hasMore = args.balancedPosForCloze === true ? false : offset + analyzed.length < sorted.length;

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    setId: scopedSetId,
                    totalCandidates: sorted.length,
                    offset,
                    limit,
                    hasMore,
                    nextOffset: hasMore ? offset + analyzed.length : null,
                    words: analyzed,
                  }),
                },
              ],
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

        const subQuizzes = await loadMcpQuizzesFromSubcollection();
        const mergedMap = new Map<string, (typeof workspace.quizBank)[number]>();
        [...workspace.quizBank, ...subQuizzes].forEach((q) => mergedMap.set(q.id, q));

        const canonTermMap = new Map<string, string>();
        const relevantWords = scopedSetId
          ? workspace.words.filter((w) => w.setId === scopedSetId)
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
                t = raw.replace(/^(?:\([A-J]\)\s*|[A-J][\.\)\:]\s*|[A-J]\s+)/i, '').trim();
              } else if (raw && typeof raw === 'object') {
                const obj = raw as Record<string, unknown>;
                t = String(obj.term || obj.word || obj.text || obj.value || '').trim();
              }
              if (t && !/^[A-J]$/i.test(t)) extractedTerms.add(t.toLowerCase());
            }
            for (const ans of q.answers ?? []) {
              const raw = ans as unknown;
              let t = '';
              if (typeof raw === 'string') {
                t = raw.replace(/^(?:\([A-J]\)\s*|[A-J][\.\)\:]\s*|[A-J]\s+)/i, '').trim();
              } else if (raw && typeof raw === 'object') {
                const obj = raw as Record<string, unknown>;
                t = String(obj.term || obj.word || obj.answer || obj.text || obj.value || '').trim();
              }
              if (t && !/^[A-J]$/i.test(t)) extractedTerms.add(t.toLowerCase());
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
            for (const [rawTerm, count] of rawM.entries()) {
              const canon = toCanonicalTerm(rawTerm);
              const cands = getLemmaCandidates(canon).sort((a, b) => a.length - b.length || a.localeCompare(b));
              const root = cands[0] || canon;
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
