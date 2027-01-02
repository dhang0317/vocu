'use client';

import { showDarkToast } from '@/lib/toast';
import React, { useState } from 'react';
import { Flag, Check } from 'lucide-react';
import { reportQuizIssue } from '@/lib/firestoreSync';
import { ReportIssueModal } from './ReportIssueModal';

/** 通用「回報」按鈕：把題目問題寫入 reported_issues，之後由 MCP 讀取修正。 */
export function ReportIssueButton({
  id,
  setId,
  type,
  targetTerm,
  sentence,
  isCorrect,
  userAnswer,
  correctAnswer,
  className = '',
}: {
  id: string;
  setId: string;
  type: string;
  targetTerm?: string;
  sentence?: string;
  isCorrect?: boolean;
  userAnswer?: string;
  correctAnswer?: string;
  className?: string;
}) {
  const [state, setState] = useState<'idle' | 'saving' | 'done'>('idle');
  const [open, setOpen] = useState(false);

  const onClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (state !== 'idle') return;
    setOpen(true);
  };

  const handleSubmit = async (note: string) => {
    setState('saving');
    const payload: Parameters<typeof reportQuizIssue>[0] = {
      questionHash: id,
      quizId: id,
      setId,
      type,
      targetTerm,
      sentence,
      note,
    };
    if (isCorrect !== undefined) payload.isCorrect = isCorrect;
    if (userAnswer !== undefined) payload.userAnswer = userAnswer;
    if (correctAnswer !== undefined) payload.correctAnswer = correctAnswer;
    const res = await reportQuizIssue(payload);
    if (!res.ok) {
      showDarkToast(`回報失敗：${res.error || '未知錯誤'}`);
    }
    setState(res.ok ? 'done' : 'idle');
    setOpen(false);
  };

  return (
    <>
      <button
        type="button"
        onClick={onClick}
        disabled={state !== 'idle'}
        title="回報此題問題給 MCP"
        className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-[11px] font-medium text-zinc-300 transition cursor-pointer disabled:cursor-default disabled:opacity-80 ${className}`}
      >
        {state === 'done' ? (
          <>
            <Check className="w-3 h-3 text-[#34D399]" />
            <span className="text-[#34D399]">已回報</span>
          </>
        ) : (
          <>
            <Flag className="w-3 h-3" />
            <span>{state === 'saving' ? '送出中' : '回報'}</span>
          </>
        )}
      </button>
      <ReportIssueModal
        open={open}
        submitting={state === 'saving'}
        onCancel={() => setOpen(false)}
        onSubmit={handleSubmit}
      />
    </>
  );
}
