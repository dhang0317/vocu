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
} from 'lucide-react';
import { useVocu } from '@/context/VocuContext';
import { analyzeWordPriority, formatRelativeTime } from '@/lib/quizEngine';
import { sanitizeDefinition } from '@/lib/textUtils';
import { WeightStatusBadge } from './SetIcon';
import { WordWeightStatus } from '@/types/vocu';

export function HistoryTab() {
  const { wordSets, words, practiceLogs, settings, startQuiz, deduplicateWords } = useVocu();

  const [viewMode, setViewMode] = useState<'timeline' | 'word_weights'>('word_weights');
  const [logFilter, setLogFilter] = useState<'all' | 'wrong_only' | 'high_error'>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | WordWeightStatus>('all');
  const [selectedSetFilter, setSelectedSetFilter] = useState<string>('all');
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(60);
  const [copiedMcp, setCopiedMcp] = useState(false);
  const [dedupMessage, setDedupMessage] = useState<string | null>(null);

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

  // 過濾單字權重列表
  const filteredAnalyzedWords = useMemo(() => {
    return analyzedWords
      .filter((item) => {
        if (selectedSetFilter !== 'all' && item.word.setId !== selectedSetFilter) return false;
        if (statusFilter !== 'all' && item.analysis.status !== statusFilter) return false;
        const q = query.trim().toLowerCase();
        if (q && !item.word.term.toLowerCase().includes(q) && !item.word.definition.toLowerCase().includes(q)) return false;
        return true;
      })
      .sort((a, b) => a.analysis.priorityTier - b.analysis.priorityTier);
  }, [analyzedWords, selectedSetFilter, statusFilter, query]);

  const totalAttempts = practiceLogs.length;
  const correctAttempts = practiceLogs.filter((l) => l.isCorrect).length;
  const accuracyRate =
    totalAttempts > 0 ? Math.round((correctAttempts / totalAttempts) * 100) : 0;

  const shown = filteredAnalyzedWords.slice(0, limit);
  const pillBase = 'px-3 py-1.5 rounded-full text-xs font-medium border transition cursor-pointer whitespace-nowrap';
  const pill = (active: boolean) =>
    `${pillBase} ${active ? 'bg-white text-[#1a1a1c] border-white font-semibold' : 'bg-[#222225] text-zinc-300 border-white/10 hover:border-white/30'}`;

  return (
    <div className="space-y-5 pb-24">
      <div className="bg-[#222225] border border-white/10 rounded-2xl px-4 py-3 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 min-w-0">
          <Terminal className="w-4 h-4 text-zinc-400 shrink-0" />
          <span className="text-xs text-zinc-400 shrink-0">MCP 網址</span>
          <code className="text-xs text-zinc-300 truncate select-all">{liveMcpUrl}</code>
        </div>
        <button
          onClick={handleCopyMcp}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white text-[#1a1a1c] font-semibold text-xs cursor-pointer shrink-0"
        >
          {copiedMcp ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
          {copiedMcp ? '已複製' : '複製'}
        </button>
      </div>

      <div className="flex items-end justify-between gap-3">
        <div>
          <h2 className="text-lg font-bold text-white">單字庫</h2>
          <p className="text-xs text-zinc-400 mt-0.5">
            共 {words.length} 個單字・{wordSets.length} 個單字集
            {filteredAnalyzedWords.length !== words.length && `・符合 ${filteredAnalyzedWords.length} 個`}
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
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
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#222225] border border-white/10 hover:border-white/30 text-xs font-medium text-zinc-200 cursor-pointer whitespace-nowrap shrink-0"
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
            className="px-3 py-1.5 rounded-xl bg-[#222225] border border-white/10 hover:border-white/30 text-xs font-medium text-zinc-200 cursor-pointer whitespace-nowrap shrink-0"
          >
            去除重複
          </button>
        </div>
      </div>

      {dedupMessage && (
        <div className="rounded-xl bg-[#222225] border border-white/15 px-3.5 py-2 text-xs text-zinc-200">
          {dedupMessage}
        </div>
      )}

      <div className="relative">
        <Search className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2" />
        <input
          value={query}
          onChange={(e) => { setQuery(e.target.value); setLimit(60); }}
          placeholder="搜尋單字或中文"
          className="w-full bg-[#222225] border border-white/10 rounded-xl pl-10 pr-4 py-2.5 text-sm text-white placeholder:text-zinc-500 outline-none focus:border-white/30"
        />
      </div>

      <div className="flex gap-2 overflow-x-auto pb-1 -mx-1 px-1">
        <button type="button" onClick={() => { setSelectedSetFilter('all'); setLimit(60); }} className={pill(selectedSetFilter === 'all')}>
          全部
        </button>
        {wordSets.map((s) => (
          <button key={s.id} type="button" onClick={() => { setSelectedSetFilter(s.id); setLimit(60); }} className={pill(selectedSetFilter === s.id)}>
            {s.title}
          </button>
        ))}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {shown.map(({ word, set }) => (
          <div key={word.id} className="bg-[#222225] border border-white/10 rounded-2xl p-4 flex flex-col gap-2">
            <div className="flex items-baseline gap-2 flex-wrap">
              <span className="text-base font-bold text-white">{word.term}</span>
              {word.pos && <span className="text-xs text-zinc-500">{word.pos}</span>}
            </div>
            <p className="text-sm text-zinc-300 leading-relaxed">{sanitizeDefinition(word.definition, { stripExample: true })}</p>
            {set && selectedSetFilter === 'all' && (
              <div className="inline-flex items-center gap-1 text-[11px] text-zinc-500 mt-1">
                <Layers className="w-3 h-3" />
                {set.title}
              </div>
            )}
          </div>
        ))}
      </div>

      {filteredAnalyzedWords.length === 0 && (
        <p className="text-center text-sm text-zinc-500 py-10">找不到符合的單字</p>
      )}

      {filteredAnalyzedWords.length > limit && (
        <button
          onClick={() => setLimit((l) => l + 120)}
          className="w-full py-3 rounded-xl bg-[#222225] border border-white/10 text-sm text-zinc-300 cursor-pointer hover:border-white/30"
        >
          顯示更多（還有 {filteredAnalyzedWords.length - limit} 個）
        </button>
      )}
    </div>
  );
}
