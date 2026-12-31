'use client';

import React, { useState, useMemo } from 'react';
import {
  CheckCircle2,
  XCircle,
  RotateCcw,
  Filter,
  Clock,
  FileText,
  Type,
  Layers,
  Copy,
  Check,
  Terminal,
  Search,
  Download,
  Volume2,
  Plus,
  X,
  ChevronDown,
} from 'lucide-react';
import { useVocu } from '@/context/VocuContext';
import { analyzeWordPriority, formatRelativeTime } from '@/lib/quizEngine';
import { sanitizeDefinition } from '@/lib/textUtils';
import { WeightStatusBadge } from './SetIcon';
import { ImportControl } from './ImportControl';
import { WordWeightStatus } from '@/types/vocu';

export function HistoryTab() {
  const { wordSets, words, quizBank, practiceLogs, settings, startQuiz, deduplicateWords } = useVocu();

  const [viewMode, setViewMode] = useState<'timeline' | 'word_weights'>('word_weights');
  const [logFilter, setLogFilter] = useState<'all' | 'wrong_only' | 'high_error'>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | WordWeightStatus>('all');
  const [selectedSetFilter, setSelectedSetFilter] = useState<string>('all');
  const [query, setQuery] = useState('');
  const [libraryMode, setLibraryMode] = useState<'words' | 'sentences'>('words');
  const [limit, setLimit] = useState(60);
  const [copiedMcp, setCopiedMcp] = useState(false);
  const [dedupMessage, setDedupMessage] = useState<string | null>(null);
  const [dedupConfirm, setDedupConfirm] = useState<{ targetSet?: string; label: string } | null>(null);
  const [setPickerOpen, setSetPickerOpen] = useState(false);
  const [setPickerQuery, setSetPickerQuery] = useState('');
  const [sortMode, setSortMode] = useState<'priority' | 'az' | 'wrong' | 'recent'>('priority');

  const speakWord = (text: string) => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    try {
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.lang = 'en-US';
      u.rate = 0.95;
      window.speechSynthesis.speak(u);
    } catch {}
  };

  const wordStatsMap = useMemo(() => {
    const map = new Map<string, { ok: number; ng: number }>();
    for (const log of practiceLogs) {
      const cur = map.get(log.wordId) || { ok: 0, ng: 0 };
      if (log.isCorrect) cur.ok += 1;
      else cur.ng += 1;
      map.set(log.wordId, cur);
    }
    return map;
  }, [practiceLogs]);

  const extractInlineExample = (raw: string): string => {
    const cleaned = sanitizeDefinition(raw || '');
    const m = cleaned.match(
      /^[\s\S]+?\s+([A-Z][a-zA-Z0-9\s,'";:\-()]+[?.!])(?:\s+[\s\S]+)?$/
    );
    return m ? m[1].trim() : '';
  };

  const liveMcpUrl =
    typeof window !== 'undefined'
      ? `${window.location.origin}/api/mcp`
      : settings.mcpServerUrl;

  const handleCopyMcp = async () => {
    try {
      await navigator.clipboard.writeText(liveMcpUrl);
    } catch {}
    setCopiedMcp(true);
    setTimeout(() => setCopiedMcp(false), 2000);
  };

  const wordMap = useMemo(() => new Map(words.map((w) => [w.id, w])), [words]);
  const setMap = useMemo(() => new Map(wordSets.map((s) => [s.id, s])), [wordSets]);

  const logsByWordId = useMemo(() => {
    const map = new Map<string, typeof practiceLogs>();
    for (const log of practiceLogs) {
      const list = map.get(log.wordId);
      if (list) list.push(log);
      else map.set(log.wordId, [log]);
    }
    return map;
  }, [practiceLogs]);

  // 計算每個單字目前的系統權重狀態（O(N + M)，避免對 29k 單字重複掃描整份 practiceLogs）
  const analyzedWords = useMemo(() => {
    const empty: typeof practiceLogs = [];
    return words.map((w) => ({
      word: w,
      analysis: analyzeWordPriority(w, logsByWordId.get(w.id) || empty, settings.cooldownThreshold),
      set: setMap.get(w.setId),
    }));
  }, [words, logsByWordId, settings.cooldownThreshold, setMap]);

  const weaknessWordsCount = useMemo(
    () => analyzedWords.filter((item) => item.analysis.status === 'weakness').length,
    [analyzedWords]
  );

  // 過濾作答歷史時間軸
  const filteredLogs = useMemo(() => {
    const sorted = [...practiceLogs].sort(
      (a, b) => new Date(b.answeredAt).getTime() - new Date(a.answeredAt).getTime()
    );

    return sorted.filter((log) => {
      if (selectedSetFilter !== 'all' && log.setId !== selectedSetFilter) return false;
      if (logFilter === 'wrong_only') return !log.isCorrect;
      if (logFilter === 'high_error') {
        const w = wordMap.get(log.wordId);
        return !log.isCorrect || (w ? w.wrongCount >= 2 : false);
      }
      return true;
    });
  }, [practiceLogs, selectedSetFilter, logFilter, wordMap]);

  const childSetIdsByParent = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const s of wordSets) {
      if (s.parentId) {
        const list = map.get(s.parentId) || [];
        list.push(s.id);
        map.set(s.parentId, list);
      }
    }
    return map;
  }, [wordSets]);

  const setCountMap = useMemo(() => {
    const direct = new Map<string, number>();
    for (const w of words) {
      direct.set(w.setId, (direct.get(w.setId) || 0) + 1);
    }
    const total = new Map<string, number>();
    for (const s of wordSets) {
      let c = direct.get(s.id) || 0;
      const children = childSetIdsByParent.get(s.id) || [];
      for (const cid of children) c += direct.get(cid) || 0;
      total.set(s.id, c);
    }
    return total;
  }, [words, wordSets, childSetIdsByParent]);

  // 過濾單字權重列表
  const filteredAnalyzedWords = useMemo(() => {
    const allowedSetIds =
      selectedSetFilter === 'all'
        ? null
        : new Set([
            selectedSetFilter,
            ...(childSetIdsByParent.get(selectedSetFilter) || []),
          ]);
    const isSentenceEntry = (term: string) => {
      const t = (term || '').trim();
      return /[.?!]$/.test(t) || t.split(/\s+/).length >= 6;
    };
    const q = query.trim().toLowerCase();
    return analyzedWords
      .filter((item) => {
        if (isSentenceEntry(item.word.term) !== (libraryMode === 'sentences')) return false;
        if (allowedSetIds && !allowedSetIds.has(item.word.setId)) return false;
        if (statusFilter !== 'all' && item.analysis.status !== statusFilter) return false;
        if (q && !item.word.term.toLowerCase().includes(q) && !item.word.definition.toLowerCase().includes(q)) return false;
        return true;
      })
      .sort((a, b) => {
        if (q) {
          const score = (w: typeof a.word) => {
            const t = w.term.toLowerCase();
            if (t === q) return 0;
            if (t.startsWith(q)) return 1;
            if (t.includes(q)) return 2;
            return 3;
          };
          const diff = score(a.word) - score(b.word);
          if (diff !== 0) return diff;
          if (a.word.term.length !== b.word.term.length) {
            return a.word.term.length - b.word.term.length;
          }
        }
        return a.analysis.priorityTier - b.analysis.priorityTier;
      });
  }, [analyzedWords, libraryMode, selectedSetFilter, childSetIdsByParent, statusFilter, query]);

  const uniqueWordCount = useMemo(() => {
    const seen = new Set<string>();
    for (const w of words) {
      const k = String(w.term || '').trim().toLowerCase();
      if (k) seen.add(k);
    }
    return seen.size;
  }, [words]);

  const totalAttempts = practiceLogs.length;
  const correctAttempts = practiceLogs.filter((l) => l.isCorrect).length;
  const accuracyRate =
    totalAttempts > 0 ? Math.round((correctAttempts / totalAttempts) * 100) : 0;

  const shown = filteredAnalyzedWords.slice(0, limit);
  const pillBase = 'px-3 py-1.5 rounded-full text-xs font-medium border transition cursor-pointer whitespace-nowrap shrink-0';
  const pill = (active: boolean) =>
    `${pillBase} ${active ? 'bg-white text-[#000000] border-white font-semibold' : 'bg-[#000000] text-zinc-300 border-white/10 hover:border-white/30'}`;

  return (
    <div className="space-y-4 pb-24">
      <div className="flex flex-col lg:flex-row lg:items-end lg:justify-between gap-3">
        <div>
          <div className="flex items-center gap-2.5">
            <h2 className="text-lg font-bold text-white">
              {libraryMode === 'sentences' ? '句子庫' : '單字庫'}
            </h2>
            <div className="inline-flex items-center rounded-full border border-white/15 bg-[#000000] p-0.5 text-[11px] font-semibold">
              <button
                type="button"
                onClick={() => setLibraryMode('words')}
                className={`px-2.5 py-0.5 rounded-full transition cursor-pointer ${
                  libraryMode === 'words' ? 'bg-white text-[#000000]' : 'text-zinc-400 hover:text-white'
                }`}
              >
                單字
              </button>
              <button
                type="button"
                onClick={() => setLibraryMode('sentences')}
                className={`px-2.5 py-0.5 rounded-full transition cursor-pointer ${
                  libraryMode === 'sentences' ? 'bg-white text-[#000000]' : 'text-zinc-400 hover:text-white'
                }`}
              >
                句子
              </button>
            </div>
          </div>
          <p className="text-xs text-zinc-400 mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 tabular-nums">
            <span>共 <b className="text-zinc-200 font-semibold">{words.length.toLocaleString()}</b> 筆</span>
            <span className="text-zinc-600">·</span>
            <span>不重複 <b className="text-zinc-200 font-semibold">{uniqueWordCount.toLocaleString()}</b> 字</span>
            <span className="text-zinc-600">·</span>
            <span><b className="text-zinc-200 font-semibold">{wordSets.length.toLocaleString()}</b> 個單字集</span>
            <span className="text-zinc-600">·</span>
            <span>符合 <b className="text-zinc-200 font-semibold">{filteredAnalyzedWords.length.toLocaleString()}</b> 筆</span>
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0 flex-wrap">
          <ImportControl defaultSetId={selectedSetFilter !== 'all' ? selectedSetFilter : undefined} />
          <button
            type="button"
            onClick={() => {
              const dateStr = new Date().toISOString().slice(0, 10);
              const isAll = selectedSetFilter === 'all';
              const targetSets = isAll
                ? wordSets
                : wordSets.filter((s) => s.id === selectedSetFilter);
              const targetWords = isAll
                ? words
                : words.filter((w) => w.setId === selectedSetFilter);
              const safeTitle = isAll
                ? 'backup'
                : (setMap.get(selectedSetFilter)?.title || 'set').replace(/[\\/:*?"<>|]/g, '_');
              const payload = {
                exportedAt: new Date().toISOString(),
                wordCount: targetWords.length,
                wordSetCount: targetSets.length,
                wordSets: targetSets,
                words: targetWords,
              };
              const blob = new Blob([JSON.stringify(payload, null, 2)], {
                type: 'application/json',
              });
              const url = URL.createObjectURL(blob);
              const a = document.createElement('a');
              a.href = url;
              a.download = `vocu-${safeTitle}-${dateStr}.json`;
              document.body.appendChild(a);
              a.click();
              document.body.removeChild(a);
              URL.revokeObjectURL(url);
              setDedupMessage(`已匯出 ${targetWords.length} 個單字`);
              setTimeout(() => setDedupMessage(null), 3500);
            }}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#000000] border border-white/10 hover:border-white/30 text-xs font-medium text-zinc-200 cursor-pointer whitespace-nowrap shrink-0"
          >
            匯出 JSON
          </button>
          <button
            type="button"
            onClick={() => {
              const dateStr = new Date().toISOString().slice(0, 10);
              const isAll = selectedSetFilter === 'all';
              const targetWords = isAll
                ? words
                : words.filter((w) => w.setId === selectedSetFilter);
              const safeTitle = isAll
                ? 'backup'
                : (setMap.get(selectedSetFilter)?.title || 'set').replace(/[\\/:*?"<>|]/g, '_');
              const lines = targetWords.map((w) =>
                `${w.term}${w.pos ? ` (${w.pos})` : ''} - ${w.definition}`
              );
              const blob = new Blob([lines.join('\n')], {
                type: 'text/plain;charset=utf-8',
              });
              const url = URL.createObjectURL(blob);
              const a = document.createElement('a');
              a.href = url;
              a.download = `vocu-${safeTitle}-${dateStr}.txt`;
              document.body.appendChild(a);
              a.click();
              document.body.removeChild(a);
              URL.revokeObjectURL(url);
              setDedupMessage(`已匯出 ${targetWords.length} 個單字 (TXT)`);
              setTimeout(() => setDedupMessage(null), 3500);
            }}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#000000] border border-white/10 hover:border-white/30 text-xs font-medium text-zinc-200 cursor-pointer whitespace-nowrap shrink-0"
          >
            匯出 TXT
          </button>
          <button
            type="button"
            onClick={() => {
              try {
                const dateStr = new Date().toISOString().slice(0, 10);
                const isAll = selectedSetFilter === 'all';
                const targetSets = isAll
                  ? wordSets
                  : wordSets.filter((s) => s.id === selectedSetFilter);
                const targetQuizzes = isAll
                  ? quizBank
                  : quizBank.filter((q) => q.setId === selectedSetFilter);
                if (targetQuizzes.length === 0) {
                  setDedupMessage('目前篩選範圍沒有題目可匯出');
                  setTimeout(() => setDedupMessage(null), 3500);
                  return;
                }
                const safeTitle = isAll
                  ? 'backup'
                  : (setMap.get(selectedSetFilter)?.title || 'set').replace(/[\\/:*?"<>|]/g, '_');
                const payload = {
                  exportedAt: new Date().toISOString(),
                  quizCount: targetQuizzes.length,
                  wordSetCount: targetSets.length,
                  wordSets: targetSets,
                  quizzes: targetQuizzes,
                };
                const blob = new Blob([JSON.stringify(payload, null, 2)], {
                  type: 'application/json;charset=utf-8',
                });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = `vocu-quizzes-${safeTitle}-${dateStr}.json`;
                a.style.display = 'none';
                document.body.appendChild(a);
                a.click();
                setTimeout(() => {
                  document.body.removeChild(a);
                  URL.revokeObjectURL(url);
                }, 5000);
                setDedupMessage(`已匯出 ${targetQuizzes.length} 題`);
                setTimeout(() => setDedupMessage(null), 3500);
              } catch (err) {
                console.error('Export quizzes failed:', err);
                setDedupMessage(`匯出失敗：${err instanceof Error ? err.message : '未知錯誤'}`);
                setTimeout(() => setDedupMessage(null), 5000);
              }
            }}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#000000] border border-white/10 hover:border-white/30 text-xs font-medium text-zinc-200 cursor-pointer whitespace-nowrap shrink-0"
          >
            匯出題目
          </button>
          <button
            type="button"
            onClick={() => {
              const targetSet = selectedSetFilter === 'all' ? undefined : selectedSetFilter;
              const label = targetSet ? setMap.get(targetSet)?.title || '此單字集' : '所有單字集';
              setDedupConfirm({ targetSet, label });
            }}
            className="px-3 py-1.5 rounded-xl bg-[#000000] border border-white/10 hover:border-white/30 text-xs font-medium text-zinc-200 cursor-pointer whitespace-nowrap shrink-0"
          >
            去除重複
          </button>
        </div>
      </div>

      {dedupConfirm && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 px-4"
          onClick={() => setDedupConfirm(null)}
        >
          <div
            className="w-full max-w-sm rounded-2xl border border-white/15 bg-[#000000] p-5 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <p className="text-sm font-medium text-white leading-relaxed">
              確定要去除「{dedupConfirm.label}」內的重複單字嗎？
            </p>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setDedupConfirm(null)}
                className="px-4 py-2 rounded-xl border border-white/15 bg-[#000000] text-xs font-medium text-zinc-300 hover:border-white/30 hover:text-white cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => {
                  const { targetSet } = dedupConfirm;
                  setDedupConfirm(null);
                  const removed = deduplicateWords(targetSet);
                  setDedupMessage(removed > 0 ? `已移除 ${removed} 個重複單字` : '沒有找到重複單字');
                  setTimeout(() => setDedupMessage(null), 3500);
                }}
                className="px-4 py-2 rounded-xl bg-white text-[#000000] hover:bg-zinc-200 text-xs font-bold cursor-pointer"
              >
                確定去除
              </button>
            </div>
          </div>
        </div>
      )}

      {dedupMessage && (
        <div className="rounded-xl bg-[#000000] border border-white/15 px-3.5 py-2 text-xs text-zinc-200">
          {dedupMessage}
        </div>
      )}

      <div className="flex flex-col sm:flex-row gap-2">
        <input
          value={query}
          onChange={(e) => { setQuery(e.target.value); setLimit(60); }}
          placeholder="搜尋單字或中文"
          className="flex-1 min-w-0 bg-[#000000] border border-white/10 rounded-xl px-4 py-2.5 text-sm text-white placeholder:text-zinc-500 outline-none focus:border-white/30"
        />
        <button
          type="button"
          onClick={() => {
            setSetPickerQuery('');
            setSetPickerOpen(true);
          }}
          className="sm:w-56 shrink-0 flex items-center justify-between gap-2 bg-[#000000] border border-white/10 hover:border-white/30 rounded-xl px-3.5 py-2.5 text-sm text-zinc-200 outline-none cursor-pointer transition-colors"
        >
          <span className="truncate">
            {selectedSetFilter === 'all'
              ? `全部單字集 (${words.length.toLocaleString()})`
              : `${setMap.get(selectedSetFilter)?.title || '單字集'} (${(setCountMap.get(selectedSetFilter) || 0).toLocaleString()})`}
          </span>
          <ChevronDown className="w-4 h-4 text-zinc-400 shrink-0" />
        </button>
      </div>

      <div className="flex items-center gap-1.5 flex-wrap">
        <span className="text-[11px] text-zinc-500 mr-1">排序</span>
        {([
          ['priority', '智慧'],
          ['wrong', '錯題'],
          ['recent', '最近'],
          ['az', 'A–Z'],
        ] as const).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => { setSortMode(key); setLimit(60); }}
            className={`px-2.5 py-1 rounded-full text-xs border transition-colors cursor-pointer ${
              sortMode === key
                ? 'bg-white text-[#000000] border-white font-semibold'
                : 'bg-[#000000] text-zinc-400 border-white/10 hover:border-white/30 hover:text-white'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {setPickerOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 px-4 py-6"
          onClick={() => setSetPickerOpen(false)}
        >
          <div
            className="w-full max-w-md max-h-[80vh] flex flex-col rounded-2xl border border-white/15 bg-[#121212] overflow-hidden shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-white/10">
              <h3 className="text-sm font-semibold text-white">選擇單字集</h3>
              <button
                type="button"
                onClick={() => setSetPickerOpen(false)}
                className="p-1 rounded-lg text-zinc-400 hover:text-white hover:bg-white/5 cursor-pointer"
                aria-label="關閉"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-3 border-b border-white/10">
              <div className="relative">
                <Search className="w-4 h-4 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  value={setPickerQuery}
                  onChange={(e) => setSetPickerQuery(e.target.value)}
                  placeholder="搜尋單字集名稱..."
                  autoFocus
                  className="w-full bg-[#000000] border border-white/10 focus:border-white/30 rounded-xl pl-9 pr-3 py-2 text-sm text-white placeholder:text-zinc-500 outline-none"
                />
              </div>
            </div>
            <div className="flex-1 overflow-y-auto p-2 space-y-0.5">
              {(!setPickerQuery.trim() || '全部單字集'.includes(setPickerQuery.trim())) && (
                <button
                  type="button"
                  onClick={() => {
                    setSelectedSetFilter('all');
                    setLimit(60);
                    setSetPickerOpen(false);
                  }}
                  className={`w-full flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl text-sm text-left transition-colors cursor-pointer ${
                    selectedSetFilter === 'all'
                      ? 'bg-white text-[#000000] font-semibold'
                      : 'text-zinc-200 hover:bg-white/5'
                  }`}
                >
                  <span className="truncate">全部單字集</span>
                  <span className="flex items-center gap-1.5 shrink-0 tabular-nums text-xs opacity-75">
                    {words.length.toLocaleString()}
                    {selectedSetFilter === 'all' && <Check className="w-4 h-4" />}
                  </span>
                </button>
              )}
              {wordSets
                .filter((s) => (setCountMap.get(s.id) || 0) > 0 || selectedSetFilter === s.id)
                .filter((s) => {
                  const q = setPickerQuery.trim().toLowerCase();
                  return !q || s.title.toLowerCase().includes(q);
                })
                .map((s) => {
                  const active = selectedSetFilter === s.id;
                  return (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => {
                        setSelectedSetFilter(s.id);
                        setLimit(60);
                        setSetPickerOpen(false);
                      }}
                      className={`w-full flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl text-sm text-left transition-colors cursor-pointer ${
                        active
                          ? 'bg-white text-[#000000] font-semibold'
                          : 'text-zinc-200 hover:bg-white/5'
                      }`}
                    >
                      <span className="truncate">{s.title}</span>
                      <span className="flex items-center gap-1.5 shrink-0 tabular-nums text-xs opacity-75">
                        {(setCountMap.get(s.id) || 0).toLocaleString()}
                        {active && <Check className="w-4 h-4" />}
                      </span>
                    </button>
                  );
                })}
            </div>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        {shown.map(({ word, set }) => {
          const stats = wordStatsMap.get(word.id);
          const inlineEx = extractInlineExample(word.definition);
          const hasStats = stats && stats.ok + stats.ng > 0;
          return (
            <div key={word.id} className="bg-[#000000] border border-white/10 hover:border-white/25 hover:bg-zinc-950/60 transition-colors rounded-2xl p-3.5 flex flex-col gap-1.5">
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-baseline gap-2 flex-wrap min-w-0">
                  <span className="text-base font-bold text-white break-words">{word.term}</span>
                  {word.pos && <span className="text-xs text-zinc-500">{word.pos}</span>}
                </div>
                <button
                  type="button"
                  onClick={() => speakWord(word.term)}
                  title="朗讀發音"
                  className="p-1.5 rounded-lg text-zinc-400 hover:text-white hover:bg-white/5 transition cursor-pointer shrink-0"
                >
                  <Volume2 className="w-4 h-4" />
                </button>
              </div>
              <p className="text-sm text-zinc-300 leading-relaxed">{sanitizeDefinition(word.definition, { stripExample: true })}</p>
              {inlineEx && (
                <p className="text-xs text-zinc-400 italic leading-relaxed line-clamp-2 border-l-2 border-white/10 pl-2.5">
                  {inlineEx}
                </p>
              )}
              {(set && selectedSetFilter === 'all') || hasStats ? (
                <div className="flex items-center justify-between gap-2 mt-1 text-[11px] text-zinc-500">
                  <div className="inline-flex items-center gap-1 min-w-0 truncate">
                    {set && selectedSetFilter === 'all' && (
                      <span className="truncate">{set.title}</span>
                    )}
                  </div>
                  {hasStats && (
                    <div className="inline-flex items-center gap-2 shrink-0">
                      <span className="text-[#34D399]">✓ {stats.ok}</span>
                      <span className="text-[#F87171]">× {stats.ng}</span>
                    </div>
                  )}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>

      {filteredAnalyzedWords.length === 0 && (
        <p className="text-center text-sm text-zinc-500 py-10">找不到符合的單字</p>
      )}

      {filteredAnalyzedWords.length > limit && (
        <button
          onClick={() => setLimit((l) => l + 120)}
          className="w-full py-3 rounded-xl bg-[#000000] border border-white/10 text-sm text-zinc-300 cursor-pointer hover:border-white/30"
        >
          顯示更多（還有 {filteredAnalyzedWords.length - limit} 個）
        </button>
      )}
    </div>
  );
}
