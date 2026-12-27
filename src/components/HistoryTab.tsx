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
} from 'lucide-react';
import { useVocu } from '@/context/VocuContext';
import { analyzeWordPriority, formatRelativeTime } from '@/lib/quizEngine';
import { sanitizeDefinition } from '@/lib/textUtils';
import { WeightStatusBadge } from './SetIcon';
import { WordWeightStatus } from '@/types/vocu';

export function HistoryTab() {
  const { wordSets, words, practiceLogs, settings, startQuiz, deduplicateWords, addWord } = useVocu();

  const [viewMode, setViewMode] = useState<'timeline' | 'word_weights'>('word_weights');
  const [logFilter, setLogFilter] = useState<'all' | 'wrong_only' | 'high_error'>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | WordWeightStatus>('all');
  const [selectedSetFilter, setSelectedSetFilter] = useState<string>('all');
  const [query, setQuery] = useState('');
  const [libraryMode, setLibraryMode] = useState<'words' | 'sentences'>('words');
  const [limit, setLimit] = useState(60);
  const [copiedMcp, setCopiedMcp] = useState(false);
  const [dedupMessage, setDedupMessage] = useState<string | null>(null);
  const [showAddForm, setShowAddForm] = useState(false);
  const [newTerm, setNewTerm] = useState('');
  const [newPos, setNewPos] = useState('n.');
  const [newDef, setNewDef] = useState('');
  const [newSetId, setNewSetId] = useState('');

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

  // 計算每個單字目前的系統權重狀態
  const analyzedWords = useMemo(() => {
    return words.map((w) => ({
      word: w,
      analysis: analyzeWordPriority(w, practiceLogs, settings.cooldownThreshold),
      set: setMap.get(w.setId),
    }));
  }, [words, practiceLogs, settings.cooldownThreshold, setMap]);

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
    return analyzedWords
      .filter((item) => {
        if (isSentenceEntry(item.word.term) !== (libraryMode === 'sentences')) return false;
        if (allowedSetIds && !allowedSetIds.has(item.word.setId)) return false;
        if (statusFilter !== 'all' && item.analysis.status !== statusFilter) return false;
        const q = query.trim().toLowerCase();
        if (q && !item.word.term.toLowerCase().includes(q) && !item.word.definition.toLowerCase().includes(q)) return false;
        return true;
      })
      .sort((a, b) => a.analysis.priorityTier - b.analysis.priorityTier);
  }, [analyzedWords, libraryMode, selectedSetFilter, childSetIdsByParent, statusFilter, query]);

  const totalAttempts = practiceLogs.length;
  const correctAttempts = practiceLogs.filter((l) => l.isCorrect).length;
  const accuracyRate =
    totalAttempts > 0 ? Math.round((correctAttempts / totalAttempts) * 100) : 0;

  const shown = filteredAnalyzedWords.slice(0, limit);
  const pillBase = 'px-3 py-1.5 rounded-full text-xs font-medium border transition cursor-pointer whitespace-nowrap';
  const pill = (active: boolean) =>
    `${pillBase} ${active ? 'bg-white text-[#000000] border-white font-semibold' : 'bg-[#000000] text-zinc-300 border-white/10 hover:border-white/30'}`;

  return (
    <div className="space-y-5 pb-24">
      <div className="bg-[#000000] border border-white/10 rounded-2xl px-4 py-3 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 min-w-0">
          <Terminal className="w-4 h-4 text-zinc-400 shrink-0" />
          <span className="text-xs text-zinc-400 shrink-0">MCP 網址</span>
          <code className="text-xs text-zinc-300 truncate select-all">{liveMcpUrl}</code>
        </div>
        <button
          onClick={handleCopyMcp}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white text-[#000000] font-semibold text-xs cursor-pointer shrink-0"
        >
          {copiedMcp ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
          {copiedMcp ? '已複製' : '複製'}
        </button>
      </div>

      <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-2.5">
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
          <p className="text-xs text-zinc-400 mt-0.5">
            共 {words.length} 筆・{wordSets.length} 個單字集・符合 {filteredAnalyzedWords.length} 筆
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0 flex-wrap">
          <button
            type="button"
            onClick={() => {
              setNewSetId(selectedSetFilter !== 'all' ? selectedSetFilter : wordSets[0]?.id || '');
              setShowAddForm((v) => !v);
            }}
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-white text-[#000000] hover:bg-zinc-200 text-xs font-bold cursor-pointer whitespace-nowrap shrink-0"
          >
            <Plus className="w-3.5 h-3.5" />
            新增單字
          </button>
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
            <Download className="w-3.5 h-3.5" />
            匯出 JSON
          </button>
          <button
            type="button"
            onClick={() => {
              const targetSet = selectedSetFilter === 'all' ? undefined : selectedSetFilter;
              const label = targetSet ? setMap.get(targetSet)?.title || '此單字集' : '所有單字集';
              if (!window.confirm(`確定要去除「${label}」內的重複單字嗎？`)) return;
              const removed = deduplicateWords(targetSet);
              setDedupMessage(removed > 0 ? `已移除 ${removed} 個重複單字` : '沒有找到重複單字');
              setTimeout(() => setDedupMessage(null), 3500);
            }}
            className="px-3 py-1.5 rounded-xl bg-[#000000] border border-white/10 hover:border-white/30 text-xs font-medium text-zinc-200 cursor-pointer whitespace-nowrap shrink-0"
          >
            去除重複
          </button>
        </div>
      </div>

      {showAddForm && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const t = newTerm.trim();
            const d = newDef.trim();
            const target = newSetId || wordSets[0]?.id;
            if (!t || !d || !target) return;
            addWord({
              setId: target,
              term: t,
              pos: newPos.trim() || 'n.',
              definition: sanitizeDefinition(d),
            });
            setNewTerm('');
            setNewDef('');
            setShowAddForm(false);
            setDedupMessage(`已新增「${t}」`);
            setTimeout(() => setDedupMessage(null), 3000);
          }}
          className="bg-[#000000] border border-white/15 rounded-2xl p-4 space-y-3"
        >
          <div className="flex items-center justify-between">
            <span className="text-sm font-bold text-white">新增單字</span>
            <button
              type="button"
              onClick={() => setShowAddForm(false)}
              className="p-1 rounded-lg text-zinc-400 hover:text-white cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-2.5">
            <input
              value={newTerm}
              onChange={(e) => setNewTerm(e.target.value)}
              placeholder="英文單字或片語"
              required
              className="sm:col-span-2 bg-[#000000] border border-white/10 rounded-xl px-3 py-2 text-sm text-white placeholder:text-zinc-500 outline-none focus:border-white/30"
            />
            <input
              value={newPos}
              onChange={(e) => setNewPos(e.target.value)}
              placeholder="詞性 (n. / v. / adj.)"
              className="bg-[#000000] border border-white/10 rounded-xl px-3 py-2 text-sm text-white placeholder:text-zinc-500 outline-none focus:border-white/30"
            />
            <select
              value={newSetId}
              onChange={(e) => setNewSetId(e.target.value)}
              className="bg-[#000000] border border-white/10 rounded-xl px-3 py-2 text-sm text-white outline-none focus:border-white/30"
            >
              {wordSets.map((s) => (
                <option key={s.id} value={s.id}>{s.title}</option>
              ))}
            </select>
          </div>
          <div className="flex gap-2.5">
            <input
              value={newDef}
              onChange={(e) => setNewDef(e.target.value)}
              placeholder="中文釋義"
              required
              className="flex-1 bg-[#000000] border border-white/10 rounded-xl px-3 py-2 text-sm text-white placeholder:text-zinc-500 outline-none focus:border-white/30"
            />
            <button
              type="submit"
              className="px-4 py-2 rounded-xl bg-white hover:bg-zinc-200 text-[#000000] text-sm font-bold cursor-pointer shrink-0"
            >
              新增
            </button>
          </div>
        </form>
      )}

      {dedupMessage && (
        <div className="rounded-xl bg-[#000000] border border-white/15 px-3.5 py-2 text-xs text-zinc-200">
          {dedupMessage}
        </div>
      )}

      <div className="relative">
        <Search className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2" />
        <input
          value={query}
          onChange={(e) => { setQuery(e.target.value); setLimit(60); }}
          placeholder="搜尋單字或中文"
          className="w-full bg-[#000000] border border-white/10 rounded-xl pl-10 pr-4 py-2.5 text-sm text-white placeholder:text-zinc-500 outline-none focus:border-white/30"
        />
      </div>

      <div className="flex gap-2 overflow-x-auto pb-1 -mx-1 px-1">
        <button type="button" onClick={() => { setSelectedSetFilter('all'); setLimit(60); }} className={pill(selectedSetFilter === 'all')}>
          全部 ({words.length})
        </button>
        {wordSets
          .filter((s) => (setCountMap.get(s.id) || 0) > 0 || selectedSetFilter === s.id)
          .map((s) => (
            <button key={s.id} type="button" onClick={() => { setSelectedSetFilter(s.id); setLimit(60); }} className={pill(selectedSetFilter === s.id)}>
              {s.title} ({setCountMap.get(s.id) || 0})
            </button>
          ))}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {shown.map(({ word, set }) => {
          const stats = wordStatsMap.get(word.id);
          const inlineEx = extractInlineExample(word.definition);
          const hasStats = stats && stats.ok + stats.ng > 0;
          return (
            <div key={word.id} className="bg-[#000000] border border-white/10 rounded-2xl p-4 flex flex-col gap-2">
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
                      <>
                        <Layers className="w-3 h-3 shrink-0" />
                        <span className="truncate">{set.title}</span>
                      </>
                    )}
                  </div>
                  {hasStats && (
                    <div className="inline-flex items-center gap-2 shrink-0">
                      <span className="text-[#8CC4A7]">✓ {stats.ok}</span>
                      <span className="text-[#DF9486]">× {stats.ng}</span>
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
