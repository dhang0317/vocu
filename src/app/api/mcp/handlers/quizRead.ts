import { NextResponse } from 'next/server';
import {
  VocuWorkspaceDoc,
  loadMcpQuizzesBySetId,
  loadMcpQuizzesFromSubcollection,
  saveMcpQuizzesToSubcollection,
  deleteMcpQuizzesFromSubcollection,
  saveWorkspaceToFirestore,
} from '@/lib/firestoreSync';
import { computeQuestionHash, normalizeQuestionStem } from '@/lib/masking';
import { QuizItem } from '@/types/vocu';
import { getWordSetIds } from '@/lib/wordMembership';
import {
  getLemmaCandidates,
  matchTermInMap,
  normalizePhraseFormula,
  resolveWordSet,
  CORS_HEADERS,
} from '../helpers';

export async function handleQuizReadTool(
  toolName: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  args: any,
  id: unknown,
  workspace: VocuWorkspaceDoc
): Promise<NextResponse | null> {
      if (toolName === 'check_question_hash') {
        const normalizeStemForHash = normalizeQuestionStem;
        const subQuizzes = await loadMcpQuizzesFromSubcollection();
        const allQuizzes = Array.from(
          new Map([...workspace.quizBank, ...subQuizzes].map((quiz) => [quiz.id, quiz])).values()
        );
        const archivedHashes = new Set(
          Object.entries(workspace.settings?.questionRatings || {})
            .filter(([, score]) => score >= 4)
            .map(([h]) => h)
        );
        const logHashes = new Set(workspace.practiceLogs.map((l) => l.questionHash));
        const stemHashesByQuiz = allQuizzes.map((q) => {
          const stem = q.type === 'word_bank_cloze' ? q.passage : q.sentence || '';
          return {
            q,
            hashes: stem
              ? new Set([computeQuestionHash(stem), computeQuestionHash(normalizeStemForHash(stem))])
              : new Set<string>(),
          };
        });

        const checkOne = (rawText: string) => {
          const hash = computeQuestionHash(rawText);
          const normalizedHash = computeQuestionHash(normalizeStemForHash(rawText));
          const matchedQuizzes = stemHashesByQuiz
            .filter(
              ({ q, hashes }) =>
                q.questionHash === hash ||
                q.questionHash === normalizedHash ||
                hashes.has(hash) ||
                hashes.has(normalizedHash)
            )
            .map(({ q }) => q);
          const candidateHashes = new Set<string>([hash, normalizedHash]);
          for (const q of matchedQuizzes) {
            if (q.questionHash) candidateHashes.add(q.questionHash);
          }
          const inLogs = Array.from(candidateHashes).some((h) => logHashes.has(h));
          const inBank = matchedQuizzes.length > 0;
          const isArchived = Array.from(candidateHashes).some((h) => archivedHashes.has(h));
          return {
            questionHash: hash,
            alreadyExistsOrAnswered: inLogs || inBank || isArchived,
            inPracticeLogs: inLogs,
            inQuizBank: inBank,
            isArchived,
            matchedQuizIds: matchedQuizzes.map((q) => q.id),
          };
        };

        const payload = Array.isArray(args.texts)
          ? {
              results: (args.texts as unknown[]).map((t, index) => ({
                index,
                ...checkOne(String(t || '')),
              })),
            }
          : checkOne(String(args.text || ''));

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: JSON.stringify(payload) }] },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'get_quiz_items') {
        const offset = typeof args.offset === 'number' && args.offset >= 0 ? args.offset : 0;
        const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : Infinity;
        const fieldsMode: 'compact' | 'summary' | 'review' | 'full' =
          args.fields === 'compact' ||
          args.fields === 'full' ||
          args.fields === 'summary' ||
          args.fields === 'review'
            ? args.fields
            : args.includeDetails === true
              ? 'full'
              : 'summary';
        const includeDetails = fieldsMode === 'full';
        const hasSetId = typeof args.setId === 'string' && args.setId.trim().length > 0;
        let resolvedSetId: string | null = null;
        if (hasSetId) {
          const rawKey = String(args.setId).trim();
          const matchedSet = resolveWordSet(workspace.wordSets, rawKey);
          resolvedSetId = matchedSet ? matchedSet.id : rawKey;
        }
        const subQuizzes = resolvedSetId
          ? await loadMcpQuizzesBySetId(resolvedSetId)
          : await loadMcpQuizzesFromSubcollection();
        const mergedMap = new Map<string, QuizItem>();
        [...workspace.quizBank, ...subQuizzes].forEach((q) => mergedMap.set(q.id, q));
        let allQuizzes = Array.from(mergedMap.values());
        const totalAllQuizzes = allQuizzes.length;
        if (resolvedSetId) {
          allQuizzes = allQuizzes.filter((q) => q.setId === resolvedSetId);
        }
        const excludeBelowDivider =
          typeof args.excludeBelowDivider === 'boolean' ? args.excludeBelowDivider : !hasSetId;
        let excludedBelowDividerCount = 0;
        if (excludeBelowDivider) {
          const belowIds = new Set(workspace.wordSets.filter((ws) => ws.belowDivider === true).map((ws) => ws.id));
          if (belowIds.size > 0) {
            const before = allQuizzes.length;
            allQuizzes = allQuizzes.filter((q) => !belowIds.has(q.setId));
            excludedBelowDividerCount = before - allQuizzes.length;
          }
        }
        if (args.type) {
          if (args.type === 'other') {
            allQuizzes = allQuizzes.filter(
              (q) =>
                q.type !== 'word_bank_cloze' &&
                q.type !== 'multiple_choice_cloze' &&
                q.type !== 'letter_hint_cloze'
            );
          } else {
            allQuizzes = allQuizzes.filter((q) => q.type === args.type);
          }
        }
        if (typeof args.targetTerm === 'string' && args.targetTerm.trim()) {
          const targetCands = new Set(getLemmaCandidates(args.targetTerm));
          allQuizzes = allQuizzes.filter((q) => {
            if (q.type === 'word_bank_cloze') {
              return (q.answers || []).some((a) => {
                const t = typeof a === 'string' ? a : String((a as unknown as Record<string, unknown>)?.term || '');
                return getLemmaCandidates(t).some((c) => targetCands.has(c));
              });
            }
            return getLemmaCandidates(String(q.targetTerm || '')).some((c) => targetCands.has(c));
          });
        }
        if (typeof args.query === 'string' && args.query.trim()) {
          const kw = args.query.trim().toLowerCase();
          allQuizzes = allQuizzes.filter((q) => {
            if (q.type === 'word_bank_cloze') {
              return (
                String(q.title || '').toLowerCase().includes(kw) ||
                String(q.passage || '').toLowerCase().includes(kw)
              );
            }
            return (
              String(q.targetTerm || '').toLowerCase().includes(kw) ||
              String(q.sentence || '').toLowerCase().includes(kw)
            );
          });
        }

        const answeredHashes = new Set<string>();
        const lastAnsweredAtByHash = new Map<string, string>();
        const lastIsCorrectByHash = new Map<string, boolean>();
        const correctCountByHash = new Map<string, number>();
        const wrongCountByHash = new Map<string, number>();
        for (const l of workspace.practiceLogs || []) {
          const h = l.questionHash?.trim();
          if (!h) continue;
          answeredHashes.add(h);
          const isOk = Boolean(l.isCorrect);
          if (isOk) {
            correctCountByHash.set(h, (correctCountByHash.get(h) || 0) + 1);
          } else {
            wrongCountByHash.set(h, (wrongCountByHash.get(h) || 0) + 1);
          }
          const ts = l.answeredAt || '';
          const prev = lastAnsweredAtByHash.get(h) || '';
          if (ts >= prev || !lastIsCorrectByHash.has(h)) {
            if (ts >= prev) lastAnsweredAtByHash.set(h, ts);
            lastIsCorrectByHash.set(h, isOk);
          }
        }
        const archivedHashes = new Set(
          Object.entries(workspace.settings?.questionRatings || {})
            .filter(([, score]) => score >= 4)
            .map(([h]) => h)
        );

        if (typeof args.isArchived === 'boolean') {
          allQuizzes = allQuizzes.filter((q) => archivedHashes.has(q.questionHash) === args.isArchived);
        } else if (
          args.includeArchived === false ||
          (args.includeArchived !== true && args.isAnswered !== true)
        ) {
          allQuizzes = allQuizzes.filter((q) => !archivedHashes.has(q.questionHash));
        }
        if (typeof args.isAnswered === 'boolean') {
          allQuizzes = allQuizzes.filter((q) => Boolean(q.questionHash && answeredHashes.has(q.questionHash)) === args.isAnswered);
        }
        if (typeof args.isCorrect === 'boolean') {
          allQuizzes = allQuizzes.filter((q) => lastIsCorrectByHash.get(q.questionHash) === args.isCorrect);
        }

        if (args.sortBy === 'answeredAt' || args.sortBy === 'lastAnsweredAt') {
          const asc = args.sortOrder === 'asc';
          allQuizzes.sort((a, b) => {
            const ta = lastAnsweredAtByHash.get(a.questionHash) || '';
            const tb = lastAnsweredAtByHash.get(b.questionHash) || '';
            if (ta === tb) return 0;
            return asc ? ta.localeCompare(tb) : tb.localeCompare(ta);
          });
        } else if (args.random === true) {
          for (let i = allQuizzes.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [allQuizzes[i], allQuizzes[j]] = [allQuizzes[j], allQuizzes[i]];
          }
        }

        const pageItems = allQuizzes.slice(offset, offset + limit);
        const hasMore = offset + pageItems.length < allQuizzes.length;

        const cleanBlankDisplay = (s: string) =>
          s
            .replace(/[a-zA-Z]*\{\{BLANK\}\}[a-zA-Z]*/g, '{{BLANK}}')
            .replace(/[a-zA-Z]*_{3,}[a-zA-Z]*/g, '{{BLANK}}');

        const setTitleById = new Map(workspace.wordSets.map((ws) => [ws.id, ws.title]));
        const items = pageItems.map((q) => {
          const lastAnsweredAt = lastAnsweredAtByHash.get(q.questionHash);
          const hasCorrectState = lastIsCorrectByHash.has(q.questionHash);
          const compactBase = {
            id: q.id,
            setId: q.setId,
            setTitle: setTitleById.get(q.setId) || q.setId,
            type: q.type,
            targetTerm: q.type === 'word_bank_cloze' ? q.title : q.targetTerm,
            isAnswered: answeredHashes.has(q.questionHash),
            ...(lastAnsweredAt ? { lastAnsweredAt } : {}),
            ...(hasCorrectState
              ? {
                  lastIsCorrect: lastIsCorrectByHash.get(q.questionHash),
                  correctCount: correctCountByHash.get(q.questionHash) || 0,
                  wrongCount: wrongCountByHash.get(q.questionHash) || 0,
                }
              : {}),
            isArchived: archivedHashes.has(q.questionHash),
          };
          if (fieldsMode === 'compact') return compactBase;
          const cleanStem =
            q.type === 'word_bank_cloze' ? q.passage : cleanBlankDisplay(q.sentence || '');
          if (fieldsMode === 'review') {
            return {
              ...compactBase,
              sentenceOrPassage: cleanStem,
              ...(q.type !== 'word_bank_cloze' && 'chineseHint' in q && q.chineseHint
                ? { chineseHint: q.chineseHint }
                : {}),
              ...(q.type !== 'word_bank_cloze' && 'explanation' in q && q.explanation
                ? { explanation: q.explanation }
                : {}),
            };
          }
          const base = {
            ...compactBase,
            questionHash: q.questionHash,
            sentenceOrPassage: cleanStem,
          };
          if (!includeDetails) return base;
          return {
            ...q,
            ...(q.type !== 'word_bank_cloze' ? { sentence: cleanStem } : {}),
            ...base,
          };
        });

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
                      total: allQuizzes.length,
                      totalAllQuizzes,
                      ...(excludedBelowDividerCount > 0 ? { excludedBelowDividerCount } : {}),
                      offset,
                      limit: Number.isFinite(limit) ? limit : null,
                      fields: fieldsMode,
                      includeDetails,
                      hasMore,
                      nextOffset: hasMore ? offset + pageItems.length : null,
                      archivedCount: archivedHashes.size,
                      answeredCount: answeredHashes.size,
                      items,
                    }),
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'audit_quiz_quality') {
        const subQuizzes = await loadMcpQuizzesFromSubcollection();
        const mergedMap = new Map<string, QuizItem>();
        [...workspace.quizBank, ...subQuizzes].forEach((q) => mergedMap.set(q.id, q));
        let pool = Array.from(mergedMap.values());
        const hasSetId = typeof args.setId === 'string' && args.setId.trim().length > 0;
        if (hasSetId) {
          const ms = resolveWordSet(workspace.wordSets, args.setId);
          if (!ms) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                result: { isError: true, content: [{ type: 'text', text: `找不到單字集：${args.setId}` }] },
              },
              { headers: CORS_HEADERS }
            );
          }
          pool = pool.filter((q) => q.setId === ms.id);
        } else if (args.excludeBelowDivider !== false) {
          const belowIds = new Set(workspace.wordSets.filter((ws) => ws.belowDivider === true).map((ws) => ws.id));
          if (belowIds.size > 0) pool = pool.filter((q) => !belowIds.has(q.setId));
        }
        if (typeof args.type === 'string' && args.type.trim()) {
          pool = pool.filter((q) => q.type === args.type.trim());
        }

        const setTitleById = new Map(workspace.wordSets.map((ws) => [ws.id, ws.title]));
        const issues: Array<{ id: string; setId: string; setTitle: string; type: string; targetTerm: string; code: string; detail: string }> = [];
        const countsByCode: Record<string, number> = {};
        const pushIssue = (q: QuizItem, code: string, detail: string) => {
          countsByCode[code] = (countsByCode[code] || 0) + 1;
          issues.push({
            id: q.id,
            setId: q.setId,
            setTitle: setTitleById.get(q.setId) || q.setId,
            type: q.type,
            targetTerm: q.type === 'word_bank_cloze' ? q.title : q.targetTerm,
            code,
            detail,
          });
        };

        for (const q of pool) {
          if (q.type === 'word_bank_cloze') {
            const blanks = (q.passage || '').match(/\(\d+\)\s*______/g) || [];
            if (blanks.length !== 10) {
              pushIssue(q, 'INVALID_WORD_BANK', `短文空格數為 ${blanks.length}（應為 10）`);
            }
            const opts = Array.isArray(q.options) ? q.options : [];
            if (opts.length !== 10) {
              pushIssue(q, 'INVALID_WORD_BANK', `選項數為 ${opts.length}（應為 10）`);
            }
          } else {
            const sent = String(q.sentence || '');
            if (!sent.includes('{{BLANK}}') && !/_{3,}/.test(sent)) {
              pushIssue(q, 'MISSING_BLANK', '題幹缺少 {{BLANK}} 空格');
            }
            if (q.type === 'letter_hint_cloze' && /[a-zA-Z]\{\{BLANK\}\}|\{\{BLANK\}\}[a-zA-Z]/.test(sent)) {
              pushIssue(q, 'LEAKED_LETTER_HINT', 'letter_hint_cloze 題幹將首尾字母黏在 {{BLANK}} 上');
            }
            if (
              q.type === 'multiple_choice_cloze' &&
              (!Array.isArray(q.options) || q.options.length === 0) &&
              /(?:答案(?:選|為|是)|選項)\s*\(?[A-D]\)?/i.test(String(q.explanation || ''))
            ) {
              pushIssue(q, 'HARDCODED_OPTION_LETTER', '動態選項題的 explanation 寫死了固定選項代號 (A-D)');
            }
          }
        }

        const offset = typeof args.offset === 'number' && args.offset > 0 ? Math.floor(args.offset) : 0;
        const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : 50;
        const paged = issues.slice(offset, offset + limit);
        const hasMore = offset + paged.length < issues.length;

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    totalChecked: pool.length,
                    issueCount: issues.length,
                    countsByCode,
                    offset,
                    limit,
                    hasMore,
                    nextOffset: hasMore ? offset + paged.length : null,
                    issues: paged,
                  }),
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'get_archived_quizzes') {
        const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : Infinity;
        const archivedHashes = new Set(
          Object.entries(workspace.settings?.questionRatings || {})
            .filter(([, score]) => score >= 4)
            .map(([h]) => h)
        );
        const subQuizzes = await loadMcpQuizzesFromSubcollection();
        const mergedMap = new Map<string, QuizItem>();
        [...workspace.quizBank, ...subQuizzes].forEach((q) => mergedMap.set(q.id, q));
        const withTextQuizzes = Array.from(mergedMap.values()).filter((q) =>
          archivedHashes.has(q.questionHash)
        );
        const textHashes = new Set(withTextQuizzes.map((q) => q.questionHash));
        const logByHash = new Map<string, (typeof workspace.practiceLogs)[number]>();
        (workspace.practiceLogs || []).forEach((l) => {
          if (l.questionHash && !logByHash.has(l.questionHash)) logByHash.set(l.questionHash, l);
        });
        const wordById = new Map(workspace.words.map((w) => [w.id, w.term] as const));
        const cleanBlankDisplay = (s: string) =>
          s
            .replace(/[a-zA-Z]*\{\{BLANK\}\}[a-zA-Z]*/g, '{{BLANK}}')
            .replace(/[a-zA-Z]*_{3,}[a-zA-Z]*/g, '{{BLANK}}');
        const scope = String(args.scope || 'all');
        const offset = typeof args.offset === 'number' && args.offset > 0 ? Math.floor(args.offset) : 0;
        const textItems = withTextQuizzes.map((q) => {
          const sentenceOrPassage =
            q.type === 'word_bank_cloze' ? q.passage : cleanBlankDisplay(q.sentence || '');
          const normalizedQuestionHash = computeQuestionHash(sentenceOrPassage);
          return {
            id: q.id,
            setId: q.setId,
            type: q.type,
            questionHash: q.questionHash,
            ...(normalizedQuestionHash !== q.questionHash ? { normalizedQuestionHash } : {}),
            targetTerm: q.type === 'word_bank_cloze' ? q.title : q.targetTerm,
            sentenceOrPassage,
            textAvailable: true,
          };
        });
        const hashOnlyItems = Array.from(archivedHashes)
          .filter((h) => !textHashes.has(h))
          .map((h) => {
            const l = logByHash.get(h);
            return {
              questionHash: h,
              rating: workspace.settings?.questionRatings?.[h],
              setId: l?.setId,
              type: l?.questionType,
              targetTerm: l ? wordById.get(l.wordId) : undefined,
              sentenceOrPassage: null,
              textAvailable: false,
            };
          });
        const rawFilterSetId = typeof args.setId === 'string' && args.setId.trim() ? args.setId.trim() : undefined;
        const resolvedFilterSet = rawFilterSetId ? resolveWordSet(workspace.wordSets, rawFilterSetId) : undefined;
        if (rawFilterSetId && !resolvedFilterSet) {
          return NextResponse.json(
            { jsonrpc: '2.0', id, error: { code: -32602, message: `找不到單字集：${rawFilterSetId}` } },
            { headers: CORS_HEADERS }
          );
        }
        const filterSetId = resolvedFilterSet?.id;
        const poolBase =
          scope === 'withText' ? textItems : scope === 'hashOnly' ? hashOnlyItems : [...textItems, ...hashOnlyItems];
        const pool = filterSetId ? poolBase.filter((item) => item.setId === filterSetId) : poolBase;
        const end = Number.isFinite(limit) ? offset + limit : pool.length;
        const archivedItems = pool.slice(offset, end);
        const hasMore = end < pool.length;

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    archivedTotal: archivedHashes.size,
                    withText: textItems.length,
                    hashOnly: hashOnlyItems.length,
                    note: hashOnlyItems.length > 0 ? 'hashOnly 的題幹已不在題庫，僅保留 hash（防重複出題用），無法還原文字。' : undefined,
                    scope,
                    offset,
                    returnedCount: archivedItems.length,
                    hasMore,
                    nextOffset: hasMore ? end : null,
                    items: archivedItems,
                  }),
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'audit_quiz_set_assignments') {
        const autoFix = args.autoFix === true;
        const deleteOrphans = args.deleteOrphans === true;
        const hasExplicitPreferred =
          Array.isArray(args.preferredSetIds) && args.preferredSetIds.length > 0;
        // 若明確指定 deleteDeletedSetQuizzes，或呼叫 deleteOrphans: true 且未指定要搬移過去的 preferredSetIds，
        // 則將「所屬單字集已被刪除」的殘留題目一律視為孤兒題直接清理，不再因為字彙重疊卡在 ambiguous
        const deleteDeletedSetQuizzes =
          args.deleteDeletedSetQuizzes === true || (deleteOrphans && !hasExplicitPreferred);
        const limit =
          typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : 50;

        const resolveSetKey = (rawKey: string): string | null => {
          const k = rawKey.trim();
          const matched = workspace.wordSets.find(
            (s) => s.id === k || s.title.trim().toLowerCase() === k.toLowerCase()
          );
          return matched ? matched.id : null;
        };

        let scopedSetId: string | null = null;
        if (typeof args.setId === 'string' && args.setId.trim()) {
          // 允許直接傳入已被刪除的舊 setId（如 set-mcp-...）做定向清理
          scopedSetId = resolveSetKey(args.setId) || args.setId.trim();
        }

        let filterCandidateSetId: string | null = null;
        if (typeof args.candidateSetId === 'string' && args.candidateSetId.trim()) {
          filterCandidateSetId = resolveSetKey(args.candidateSetId);
          if (!filterCandidateSetId) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                error: { code: -32602, message: `找不到候選單字集：${args.candidateSetId}` },
              },
              { headers: CORS_HEADERS }
            );
          }
        }

        // 預設優先序：未傳入 preferredSetIds 且開啟 autoFix 時，自動以「分界線之上（置頂常用）單字集優先、依首頁排列順序」消解 ambiguous
        const defaultSetPriority = [
          ...workspace.wordSets.filter((s) => !s.belowDivider).map((s) => s.id),
          ...workspace.wordSets.filter((s) => s.belowDivider).map((s) => s.id),
        ];

        const preferredSetOrder: string[] = hasExplicitPreferred
          ? (args.preferredSetIds as unknown[])
              .map((v) => resolveSetKey(String(v || '')))
              .filter((v): v is string => Boolean(v))
          : autoFix
            ? defaultSetPriority
            : [];

        const validSetIds = new Set(workspace.wordSets.map((s) => s.id));
        const setTitleById = new Map(workspace.wordSets.map((s) => [s.id, s.title]));
        const termsBySetId = new Map<string, Map<string, string>>(); // setId -> (normalizedTerm -> wordId)
        for (const s of workspace.wordSets) {
          termsBySetId.set(s.id, new Map());
        }
        for (const w of workspace.words) {
          const key = String(w.term || '').trim().toLowerCase();
          if (!key) continue;
          for (const membershipId of getWordSetIds(w)) {
            if (!validSetIds.has(membershipId)) continue;
            const tMap = termsBySetId.get(membershipId)!;
            if (!tMap.has(key)) tMap.set(key, w.id);
            const normPhrase = normalizePhraseFormula(key);
            if (normPhrase && !tMap.has(normPhrase)) tMap.set(normPhrase, w.id);
          }
        }

        const shouldWriteAudit = autoFix || deleteOrphans || deleteDeletedSetQuizzes;
        const subQuizzes = await loadMcpQuizzesFromSubcollection(shouldWriteAudit);
        const subMap = new Map(subQuizzes.map((q) => [q.id, q]));
        const mainIndexMap = new Map(workspace.quizBank.map((q, idx) => [q.id, idx]));
        const mergedMap = new Map<string, QuizItem>();
        [...workspace.quizBank, ...subQuizzes].forEach((q) => mergedMap.set(q.id, q));

        const targetQuizzes = Array.from(mergedMap.values()).filter(
          (q) => !scopedSetId || q.setId === scopedSetId
        );

        const exactMatches: Array<{
          quizId: string;
          type: string;
          term: string;
          currentSetId: string;
          currentSetTitle: string;
          suggestedSetId: string;
          suggestedSetTitle: string;
          fixed: boolean;
        }> = [];
        const ambiguousList: Array<{
          quizId: string;
          type: string;
          term: string;
          currentSetId: string;
          currentSetTitle: string;
          candidateSets: Array<{ setId: string; title: string; matchScore?: string }>;
        }> = [];
        const orphanList: Array<{
          quizId: string;
          type: string;
          term: string;
          currentSetId: string;
          currentSetTitle: string;
        }> = [];

        let validCount = 0;
        let autoFixedCount = 0;
        const subItemsToSave: QuizItem[] = [];
        const nextMainBank = [...workspace.quizBank];
        let mainBankModified = false;

        for (const q of targetQuizzes) {
          const isDeletedSet = !validSetIds.has(q.setId);
          const currentSetTerms = termsBySetId.get(q.setId);
          const currentSetTitle = setTitleById.get(q.setId) || '(已刪除單字集)';

          // 所屬單字集已被刪除且設定直接清理殘留題時，直接歸入 orphanList 一併刪除，不亂搬到其他重疊單字集
          if (isDeletedSet && deleteDeletedSetQuizzes) {
            orphanList.push({
              quizId: q.id,
              type: q.type,
              term: q.type === 'word_bank_cloze' ? q.title || '(文意選填)' : q.targetTerm,
              currentSetId: q.setId,
              currentSetTitle,
            });
            continue;
          }

          if (q.type === 'word_bank_cloze') {
            const answerTerms = (q.answers || [])
              .map((a) => {
                const raw = a as unknown;
                if (typeof raw === 'string') {
                  return raw.replace(/^(?:\([A-J]\)\s*|[A-J][\.\)\:]\s*|[A-J]\s+)/, '').trim().toLowerCase();
                }
                const obj = (raw || {}) as Record<string, unknown>;
                return String(obj.term || obj.word || obj.text || '').trim().toLowerCase();
              })
              .filter(Boolean);
            const optTerms =
              answerTerms.length >= 8
                ? answerTerms
                : (q.options || [])
                    .map((o) => {
                      const raw = o as unknown;
                      if (typeof raw === 'string') {
                        return raw.replace(/^(?:\([A-J]\)\s*|[A-J][\.\)\:]\s*|[A-J]\s+)/, '').trim().toLowerCase();
                      }
                      const obj = (raw || {}) as Record<string, unknown>;
                      return String(obj.term || obj.word || obj.text || obj.value || '').trim().toLowerCase();
                    })
                    .filter(Boolean);
            const currentHits = optTerms.filter((t) => Boolean(matchTermInMap(currentSetTerms, t))).length;
            if (!isDeletedSet && optTerms.length > 0 && currentHits >= Math.min(8, optTerms.length)) {
              validCount++;
              continue;
            }
            const scored = Array.from(termsBySetId.entries())
              .filter(([sid]) => sid !== q.setId)
              .map(([sid, tMap]) => ({
                setId: sid,
                title: setTitleById.get(sid) || sid,
                hits: optTerms.filter((t) => Boolean(matchTermInMap(tMap, t))).length,
              }))
              .filter((x) => x.hits >= 6)
              .sort((a, b) => b.hits - a.hits);

            const topHits = scored[0]?.hits || 0;
            const preferredHit = filterCandidateSetId
              ? scored.find(
                  (candidate) =>
                    candidate.setId === filterCandidateSetId &&
                    candidate.hits >= Math.max(8, topHits)
                )
              : preferredSetOrder.length > 0
                ? preferredSetOrder
                    .map((pid) =>
                      scored.find((candidate) => candidate.setId === pid && candidate.hits >= Math.max(8, topHits))
                    )
                    .find(Boolean)
                : undefined;

            if (scored.length === 0) {
              orphanList.push({
                quizId: q.id,
                type: q.type,
                term: q.title || '(文意選填)',
                currentSetId: q.setId,
                currentSetTitle,
              });
            } else if (
              preferredHit ||
              (scored[0].hits >= 8 && (scored.length === 1 || scored[0].hits > scored[1].hits))
            ) {
              const best = preferredHit || scored[0];
              const shouldFixThisQuiz = autoFix && (!filterCandidateSetId || best.setId === filterCandidateSetId);
              if (shouldFixThisQuiz) {
                const updated: QuizItem = { ...q, setId: best.setId };
                if (subMap.has(q.id)) subItemsToSave.push(updated);
                else if (mainIndexMap.has(q.id)) {
                  nextMainBank[mainIndexMap.get(q.id)!] = updated;
                  mainBankModified = true;
                }
                autoFixedCount++;
              }
              exactMatches.push({
                quizId: q.id,
                type: q.type,
                term: q.title || '(文意選填)',
                currentSetId: q.setId,
                currentSetTitle,
                suggestedSetId: best.setId,
                suggestedSetTitle: best.title,
                fixed: autoFix && (!filterCandidateSetId || best.setId === filterCandidateSetId),
              });
            } else {
              ambiguousList.push({
                quizId: q.id,
                type: q.type,
                term: q.title || '(文意選填)',
                currentSetId: q.setId,
                currentSetTitle,
                candidateSets: scored.slice(0, 5).map((x) => ({
                  setId: x.setId,
                  title: x.title,
                  matchScore: `${x.hits}/${optTerms.length}`,
                })),
              });
            }
            continue;
          }

          // Single-sentence quiz (multiple_choice_cloze / letter_hint_cloze)
          const termKey = String(q.targetTerm || '').trim().toLowerCase();
          const baseTerm = 'baseTerm' in q ? String(q.baseTerm || '') : '';
          if (!isDeletedSet && (!termKey || matchTermInMap(currentSetTerms, termKey, baseTerm))) {
            validCount++;
            continue;
          }

          const candidates: Array<{ setId: string; title: string; wordId: string }> = [];
          for (const [sid, tMap] of termsBySetId.entries()) {
            if (sid === q.setId) continue;
            const matchedWordId = matchTermInMap(tMap, termKey, baseTerm);
            if (matchedWordId) {
              candidates.push({
                setId: sid,
                title: setTitleById.get(sid) || sid,
                wordId: matchedWordId,
              });
            }
          }

          const preferredCandidate = filterCandidateSetId
            ? candidates.find((candidate) => candidate.setId === filterCandidateSetId)
            : preferredSetOrder.length > 0
              ? preferredSetOrder
                  .map((pid) => candidates.find((candidate) => candidate.setId === pid))
                  .find(Boolean)
              : undefined;

          if (candidates.length === 0) {
            orphanList.push({
              quizId: q.id,
              type: q.type,
              term: q.targetTerm,
              currentSetId: q.setId,
              currentSetTitle,
            });
          } else if (candidates.length === 1 || preferredCandidate) {
            const best = preferredCandidate || candidates[0];
            const shouldFixThisQuiz = autoFix && (!filterCandidateSetId || best.setId === filterCandidateSetId);
            if (shouldFixThisQuiz) {
              const updated: QuizItem = { ...q, setId: best.setId, wordId: best.wordId };
              if (subMap.has(q.id)) subItemsToSave.push(updated);
              else if (mainIndexMap.has(q.id)) {
                nextMainBank[mainIndexMap.get(q.id)!] = updated;
                mainBankModified = true;
              }
              autoFixedCount++;
            }
            exactMatches.push({
              quizId: q.id,
              type: q.type,
              term: q.targetTerm,
              currentSetId: q.setId,
              currentSetTitle,
              suggestedSetId: best.setId,
              suggestedSetTitle: best.title,
              fixed: autoFix && (!filterCandidateSetId || best.setId === filterCandidateSetId),
            });
          } else {
            ambiguousList.push({
              quizId: q.id,
              type: q.type,
              term: q.targetTerm,
              currentSetId: q.setId,
              currentSetTitle,
              candidateSets: candidates.map(({ setId, title }) => ({ setId, title })),
            });
          }
        }

        let deletedOrphansCount = 0;
        const shouldDeleteOrphans = deleteOrphans || deleteDeletedSetQuizzes;
        const orphanItemsToDelete = filterCandidateSetId
          ? []
          : orphanList.filter((orphan) => deleteOrphans || !validSetIds.has(orphan.currentSetId));
        if (shouldDeleteOrphans && orphanItemsToDelete.length > 0) {
          const orphanIdSet = new Set(orphanItemsToDelete.map((o) => o.quizId));
          const subOrphanIds = orphanItemsToDelete.map((o) => o.quizId).filter((qid) => subMap.has(qid));
          if (subOrphanIds.length > 0) {
            const delRes = await deleteMcpQuizzesFromSubcollection(subOrphanIds);
            if (!delRes.ok) {
              return NextResponse.json(
                {
                  jsonrpc: '2.0',
                  id,
                  result: {
                    isError: true,
                    content: [{ type: 'text', text: `刪除孤兒題失敗: ${delRes.error}` }],
                  },
                },
                { headers: CORS_HEADERS }
              );
            }
          }
          const filteredMain = nextMainBank.filter((q) => !orphanIdSet.has(q.id));
          if (filteredMain.length !== nextMainBank.length) {
            nextMainBank.length = 0;
            nextMainBank.push(...filteredMain);
            mainBankModified = true;
          }
          deletedOrphansCount = orphanItemsToDelete.length;
        }

        if (autoFix && subItemsToSave.length > 0) {
          const subRes = await saveMcpQuizzesToSubcollection(subItemsToSave);
          if (!subRes.ok) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                result: {
                  isError: true,
                  content: [{ type: 'text', text: `自動搬移題目失敗: ${subRes.error}` }],
                },
              },
              { headers: CORS_HEADERS }
            );
          }
        }

        if ((autoFix || shouldDeleteOrphans) && mainBankModified) {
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
                result: {
                  isError: true,
                  content: [{ type: 'text', text: `更新主題庫失敗: ${mainRes.error}` }],
                },
              },
              { headers: CORS_HEADERS }
            );
          }
        }

        const filteredExact = filterCandidateSetId
          ? exactMatches.filter((x) => x.suggestedSetId === filterCandidateSetId)
          : exactMatches;
        const filteredAmbiguous = filterCandidateSetId
          ? ambiguousList.filter((x) =>
              x.candidateSets.some((c) => c.setId === filterCandidateSetId)
            )
          : ambiguousList;
        const filteredOrphans = filterCandidateSetId ? [] : orphanList;
        const auditCategory = typeof args.category === 'string' ? args.category : 'all';
        const auditOffset =
          typeof args.offset === 'number' && args.offset > 0 ? Math.floor(args.offset) : 0;
        const pageOf = <T,>(arr: T[], cat: string) =>
          auditCategory === 'all' || auditCategory === cat
            ? arr.slice(auditOffset, auditOffset + limit)
            : [];

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    autoFix,
                    deleteOrphans,
                    deleteDeletedSetQuizzes,
                    candidateSetId: filterCandidateSetId,
                    totalChecked: targetQuizzes.length,
                    validCount,
                    mismatchedCount:
                      filteredExact.length + filteredAmbiguous.length + filteredOrphans.length,
                    exactMatchCount: filteredExact.length,
                    autoFixedCount,
                    ambiguousCount: filteredAmbiguous.length,
                    orphanCount: filteredOrphans.length,
                    deletedOrphansCount,
                    category: auditCategory,
                    offset: auditOffset,
                    limit,
                    exactMatches: pageOf(filteredExact, 'exact'),
                    ambiguous: pageOf(filteredAmbiguous, 'ambiguous'),
                    orphans: pageOf(filteredOrphans, 'orphan'),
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
