'use client';

import { showDarkToast } from '@/lib/toast';
import React, { useState } from 'react';
import { Flag, Check } from 'lucide-react';
import { MultipleChoiceClozeQuiz, WordItem } from '@/types/vocu';
import { cleanSentenceTranslation, sanitizeDefinition } from '@/lib/textUtils';
import { reportQuizIssue } from '@/lib/firestoreSync';
import { ReportIssueModal } from './ReportIssueModal';

interface MultipleChoiceExplanationProps {
  question: MultipleChoiceClozeQuiz;
  isCorrect: boolean;
  words: WordItem[];
  showFeedDismissHint?: boolean;
  isFeedMode?: boolean;
  onDismissFeed?: () => void;
}

export function MultipleChoiceExplanation({
  question: q,
  isCorrect,
  words,
  showFeedDismissHint = false,
  isFeedMode = false,
  onDismissFeed,
}: MultipleChoiceExplanationProps) {
  const [reportState, setReportState] = useState<'idle' | 'saving' | 'done'>('idle');
  const [reportOpen, setReportOpen] = useState(false);
  const cleanedExp = cleanSentenceTranslation(q.explanation || '');

  const optionGlosses = q.options.map((o) => {
    const matched = words.find(
      (w) => w.term.trim().toLowerCase() === o.term.trim().toLowerCase()
    );
    const rawDef = sanitizeDefinition(matched?.definition || '');
    const exMatch = rawDef.match(
      /^([\s\S]+?)\s+([A-Z][a-zA-Z0-9\s,'";:\-()]+[?.!])(?:\s+([\s\S]+))?$/
    );
    const cleanDef = exMatch ? exMatch[1].trim() : rawDef;
    return {
      label: o.label,
      term: o.term,
      pos: matched?.pos || '',
      definition: cleanDef,
      isCorrectOpt: o.label === q.correctLabel,
    };
  });

  const handleReport = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (reportState !== 'idle') return;
    setReportOpen(true);
  };

  const submitReport = async (note: string) => {
    setReportState('saving');
    const res = await reportQuizIssue({
      questionHash: q.questionHash || q.id,
      quizId: q.id,
      setId: q.setId,
      type: q.type,
      targetTerm: q.targetTerm,
      sentence: q.sentence,
      note,
      isCorrect,
      correctAnswer: `${q.correctLabel}. ${q.targetTerm}`,
    });
    if (!res.ok) {
      showDarkToast(`回報失敗：${res.error || '未知錯誤'}`);
    }
    setReportState(res.ok ? 'done' : 'idle');
    setReportOpen(false);
  };

  return (
    <div
      onClick={onDismissFeed}
      className={`mt-2 p-4 [@media(max-height:800px)]:p-3 rounded-xl bg-[#000000] border border-white/10 space-y-2 ${
        isFeedMode ? 'cursor-pointer hover:border-white/25' : ''
      }`}
    >
      <div className="flex items-center justify-between gap-2 text-sm sm:text-base font-semibold">
        <div>
          {isCorrect ? (
            <span className="text-[#34D399]">
              ✓ {q.correctLabel}. {q.targetTerm}
            </span>
          ) : (
            <span className="text-[#F87171]">
              × {q.correctLabel}. {q.targetTerm}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {showFeedDismissHint && (
            <span className="text-xs font-normal text-zinc-400 hidden sm:inline">
              5 秒後收起（點擊立即下一題）
            </span>
          )}
          <button
            type="button"
            onClick={handleReport}
            disabled={reportState !== 'idle'}
            title="回報此題問題給 MCP"
            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-[11px] font-medium text-zinc-300 transition cursor-pointer disabled:cursor-default disabled:opacity-80"
          >
            {reportState === 'done' ? (
              <>
                <Check className="w-3 h-3 text-[#34D399]" />
                <span className="text-[#34D399]">已回報</span>
              </>
            ) : (
              <>
                <Flag className="w-3 h-3" />
                <span>{reportState === 'saving' ? '送出中' : '回報'}</span>
              </>
            )}
          </button>
        </div>
      </div>

      <div className="space-y-2.5">
        {cleanedExp && (
          <p className="text-sm sm:text-base text-zinc-200 leading-relaxed">
            {cleanedExp.replace(/^(?:原句中譯|中譯|翻譯|例句翻譯)\s*[：:]\s*/, '')}
          </p>
        )}
        <div className="space-y-1 pt-2 border-t border-white/10">
          <div className="space-y-1 text-xs sm:text-sm text-zinc-300 leading-relaxed">
            {optionGlosses.map((g) => (
              <div
                key={g.label}
                className={`flex items-baseline gap-2 ${
                  g.isCorrectOpt ? 'text-[#34D399] font-medium' : 'text-zinc-300'
                }`}
              >
                <span className="shrink-0 font-semibold w-4">{g.label}.</span>
                <span className="min-w-0 break-words">
                  <span className={g.isCorrectOpt ? 'text-[#34D399] font-semibold' : 'text-zinc-100 font-medium'}>
                    {g.term}
                  </span>
                  {g.pos && (
                    <span className={g.isCorrectOpt ? 'text-[#34D399]/70 text-[11px] ml-1.5' : 'text-zinc-500 text-[11px] ml-1.5'}>
                      {g.pos}
                    </span>
                  )}
                  {g.definition && (
                    <span className={g.isCorrectOpt ? 'text-[#34D399]/90 ml-1.5' : 'text-zinc-300 ml-1.5'}>
                      {g.definition
                        .replace(/\s*[（(]\s*[＊*]?\s*[a-zA-Z][a-zA-Z\s;,，；\-']*\s*[）)]/g, '')
                        .replace(/\s*\(\s*([^)]+?)\s*\)\s*/g, '（$1）')
                        .replace(/\s*[,，]\s*/g, '；')
                        .replace(/[；;]{2,}/g, '；')
                        .replace(/^\s*[；;]+|[；;]+\s*$/g, '')
                        .trim()}
                    </span>
                  )}
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>
      <ReportIssueModal
        open={reportOpen}
        submitting={reportState === 'saving'}
        onCancel={() => setReportOpen(false)}
        onSubmit={submitReport}
      />
    </div>
  );
}
