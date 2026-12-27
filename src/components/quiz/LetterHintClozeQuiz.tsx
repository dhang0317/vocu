'use client';

import React, { useState } from 'react';
import {
  X,
  RotateCcw,
  History,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  HelpCircle,
} from 'lucide-react';
import { LetterHintClozeQuiz as LetterHintClozeQuizItem } from '@/types/vocu';
import { useVocu } from '@/context/VocuContext';
import { generateLetterHintMask, checkLetterHintAnswer, isNearMissSpelling } from '@/lib/masking';
import { ReportIssueButton } from './ReportIssueButton';
import { WrongItemsModal, WrongReviewItem } from './WrongItemsModal';

interface Props {
  questions: LetterHintClozeQuizItem[];
  onRestart: () => void;
  renderRatingBar: (questionHash: string) => React.ReactNode;
}

export function LetterHintClozeQuiz({
  questions,
  onRestart,
  renderRatingBar,
}: Props) {
  const {
    wordSets,
    quizBank,
    activeQuiz,
    settings,
    updateSettings,
    closeQuiz,
    recordQuizSubmission,
    setActiveTab,
  } = useVocu();

  const [isSubmitted, setIsSubmitted] = useState(false);
  const [letterHintInputs, setLetterHintInputs] = useState<Record<string, string>>({});
  const [lhCorrectionInputs, setLhCorrectionInputs] = useState<Record<string, string>>({});
  const [lhCurrentIndex, setLhCurrentIndex] = useState(0);
  const [lhSubmittedMap, setLhSubmittedMap] = useState<Record<string, boolean>>({});
  const [showWrongModal, setShowWrongModal] = useState(false);

  if (questions.length === 0) {
    const setQuizzes = quizBank.filter(
      (q) => !activeQuiz || activeQuiz.setId === 'all' || q.setId === activeQuiz.setId || wordSets.some((ws) => ws.id === q.setId && ws.parentId === activeQuiz.setId)
    );
    const mcCount = setQuizzes.filter((q) => q.type === 'multiple_choice_cloze').length;
    const wbCount = setQuizzes.filter((q) => q.type === 'word_bank_cloze').length;
    const lhCount = setQuizzes.filter((q) => q.type === 'letter_hint_cloze').length;

    return (
      <div className="fixed inset-0 z-50 bg-[#000000] flex items-center justify-center p-4">
        <div className="max-w-md w-full bg-[#000000] border border-white/10 rounded-2xl p-8 text-center space-y-4">
          <div className="w-12 h-12 rounded-2xl bg-[#FBBF24]/15 text-[#FBBF24] flex items-center justify-center mx-auto">
            <AlertTriangle className="w-6 h-6" />
          </div>
          <h3 className="text-lg font-bold text-white">此題型目前沒有可抽題目</h3>
          <p className="text-xs text-zinc-400 leading-relaxed">
            此單字集目前共有 {setQuizzes.length} 題（文意字彙 {lhCount} 題、單句克漏字 {mcCount} 題、文意選填 {wbCount} 題）。
          </p>
          <div className="flex flex-col gap-2 pt-2">
            {mcCount > 0 && (
              <button
                onClick={() => {
                  closeQuiz();
                  setTimeout(() => {
                    setActiveTab('home');
                  }, 50);
                }}
                className="w-full px-4 py-2.5 rounded-xl bg-white hover:bg-zinc-200 text-[#000000] text-xs font-bold cursor-pointer"
              >
                返回首頁切換為「單句克漏字 ({mcCount} 題)」
              </button>
            )}
            <button
              onClick={closeQuiz}
              className="w-full px-4 py-2.5 rounded-xl bg-[#000000] border border-white/10 text-xs font-semibold text-zinc-300 hover:text-white cursor-pointer"
            >
              關閉
            </button>
          </div>
        </div>
      </div>
    );
  }

  const answeredLhCount = questions.filter((_, idx) => Boolean(lhSubmittedMap[String(idx)])).length;
  const correctLhCount = questions.filter((q, idx) => {
    if (!lhSubmittedMap[String(idx)]) return false;
    return checkLetterHintAnswer(letterHintInputs[String(idx)] || '', q.targetTerm || '', q.baseTerm);
  }).length;
  const wrongLhCount = answeredLhCount - correctLhCount;
  const allLhAnswered = questions.length > 0 && answeredLhCount === questions.length;

  const handleSubmitSingleLh = (idx: number, q: (typeof questions)[number]) => {
    const key = String(idx);
    if (lhSubmittedMap[key]) return;
    const userAns = (letterHintInputs[key] || '').trim();
    const isCorrect = checkLetterHintAnswer(userAns, q.targetTerm || '', q.baseTerm);

    setLhSubmittedMap((prev) => ({ ...prev, [key]: true }));
    if (isCorrect) {
      updateSettings({
        questionRatings: {
          ...(settings.questionRatings || {}),
          [q.questionHash]: 5,
        },
      });
    }
    recordQuizSubmission([
      {
        wordId: q.wordId,
        setId: q.setId,
        questionType: 'letter_hint_cloze',
        questionHash: q.questionHash,
        userAnswer: userAns || '(未填答)',
        isCorrect,
        sentence: q.sentence,
        targetTerm: q.targetTerm,
        correctAnswer: q.targetTerm,
      },
    ]);
  };

  return (
    <div className="fixed inset-0 z-50 bg-[#000000] overflow-hidden touch-none pt-10 sm:pt-16 px-4">
      <div className="w-full max-w-[760px] mx-auto space-y-4">
        {/* Minimal Top Bar (Unified with Multiple Choice) */}
        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={() => setShowWrongModal(true)}
            title="查看本次錯題"
            className="px-2.5 py-1 rounded-full text-xs font-semibold bg-[#EF4444]/20 text-[#F87171] hover:bg-[#EF4444]/30 transition cursor-pointer"
          >
            × {wrongLhCount}
          </button>
          <span className="px-2.5 py-1 rounded-full text-xs font-bold bg-[#10B981]/20 text-[#10B981]">
            ✓ {correctLhCount}
          </span>
          <button
            onClick={closeQuiz}
            className="p-2 rounded-xl bg-[#000000] hover:bg-white/10 text-zinc-400 hover:text-white border border-white/10 transition cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* 進度條 */}
        <div className="w-full h-2 rounded-full bg-[#000000] overflow-hidden border border-white/10">
          <div
            className="h-full bg-white transition-all duration-300"
            style={{
              width: `${questions.length > 0 ? Math.round(((lhCurrentIndex + 1) / questions.length) * 100) : 0}%`,
            }}
          />
        </div>

        {(() => {
          const q = questions[lhCurrentIndex];
          if (!q) return null;
          const key = String(lhCurrentIndex);
          const isQuestionSubmitted = Boolean(lhSubmittedMap[key]);
          const maskedHint = generateLetterHintMask(q.targetTerm);
          const isMultiWord = (q.targetTerm || '').trim().includes(' ');
          const userVal = letterHintInputs[key] || '';
          const isCorrect =
            isQuestionSubmitted &&
            checkLetterHintAnswer(userVal, q.targetTerm || '', q.baseTerm);

          const cleanSentence = (q.sentence || '')
            .replace(/[a-zA-Z]*\{\{BLANK\}\}[a-zA-Z]*/g, '{{BLANK}}')
            .replace(/[a-zA-Z]*_{3,}[a-zA-Z]*/g, '{{BLANK}}');
          const parts = cleanSentence.split('{{BLANK}}');
          const isLastQuestion = lhCurrentIndex >= questions.length - 1;

          return (
            <div className="space-y-4">
              <div
                key={q.id}
                className={`bg-[#000000] border rounded-2xl p-6 space-y-4 [@media(max-height:800px)]:p-4 [@media(max-height:800px)]:space-y-2.5 transition ${
                  !isQuestionSubmitted
                    ? 'border-white/10'
                    : isCorrect
                      ? 'border-[#10B981]/50'
                      : 'border-[#EF4444]/50'
                }`}
              >
                <div className="flex items-center justify-between gap-2 text-sm text-zinc-400">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="font-bold text-white shrink-0">
                      第 {lhCurrentIndex + 1} / {questions.length} 題
                    </span>
                    {wordSets.find((s) => s.id === q.setId)?.title && (
                      <span className="truncate px-2 py-0.5 rounded-md bg-white/5 border border-white/10 text-[11px] text-zinc-400">
                        {wordSets.find((s) => s.id === q.setId)?.title}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <ReportIssueButton
                      id={q.questionHash || q.id}
                      setId={q.setId}
                      type="letter_hint_cloze"
                      targetTerm={q.targetTerm}
                      sentence={q.sentence}
                    />
                    <span className="text-xs sm:text-sm px-2.5 py-0.5 rounded-md bg-white/5 text-zinc-400">
                      {q.pos} {isMultiWord ? '多字片語' : '單字'}
                    </span>
                  </div>
                </div>

                <p className="text-xl sm:text-2xl [@media(max-height:800px)]:text-lg [@media(max-height:800px)]:leading-snug text-zinc-100 leading-relaxed">
                  {parts[0]}
                  <span className="inline-block mx-1.5 px-3 py-0.5 rounded-lg bg-[#000000] border border-[#10B981]/40 text-[#10B981] font-mono font-bold">
                    {maskedHint}
                  </span>
                  {parts[1]}
                </p>

                <div className="flex flex-col sm:flex-row gap-2.5">
                  <input
                    id={`letter-hint-input-${lhCurrentIndex + 1}`}
                    type="text"
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    disabled={isQuestionSubmitted}
                    value={userVal}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        if (!isQuestionSubmitted && userVal.trim()) {
                          handleSubmitSingleLh(lhCurrentIndex, q);
                        }
                      }
                    }}
                    onChange={(e) =>
                      setLetterHintInputs((prev) => ({
                        ...prev,
                        [key]: e.target.value,
                      }))
                    }
                    placeholder={isMultiWord ? '輸入完整多字片語' : '輸入完整單字拼字'}
                    className={`flex-1 px-4 py-3 rounded-xl bg-[#000000] border text-base sm:text-lg font-mono text-white focus:outline-none transition ${
                      !isQuestionSubmitted
                        ? 'border-white/15 focus:border-[#10B981]'
                        : isCorrect
                          ? 'border-[#10B981] text-[#10B981]'
                          : 'border-[#EF4444] text-[#EF4444]'
                    }`}
                  />
                  {!isQuestionSubmitted && (
                    <button
                      type="button"
                      onClick={() => handleSubmitSingleLh(lhCurrentIndex, q)}
                      className="px-6 py-3 rounded-xl bg-white hover:bg-zinc-200 text-[#000000] text-base font-bold transition cursor-pointer shrink-0"
                    >
                      確認答案
                    </button>
                  )}
                </div>

                {isQuestionSubmitted && (
                  <div className="mt-2 p-4 [@media(max-height:800px)]:p-3 rounded-xl bg-[#000000] border border-white/10 space-y-2">
                    <div className="flex flex-wrap items-center gap-2.5 text-sm sm:text-base font-bold">
                      {isCorrect ? (
                        <span className="text-[#10B981]">
                          ✓ 拼字正確！正確拼字：{q.targetTerm}
                        </span>
                      ) : isNearMissSpelling(userVal, q.targetTerm || '', q.baseTerm) ? (
                        <span className="text-[#FBBF24]">
                          ≈ 差一點就對了！正確拼字：{q.targetTerm}
                        </span>
                      ) : (
                        <span className="text-[#EF4444]">
                          × 答錯，正確拼字：{q.targetTerm}
                        </span>
                      )}
                      {q.chineseHint && (
                        <span className="text-zinc-400 font-normal">
                          （{q.pos} {q.chineseHint}）
                        </span>
                      )}
                    </div>
                    {q.explanation && (
                      <p className="text-sm sm:text-base text-zinc-300 leading-relaxed">{q.explanation}</p>
                    )}

                    {!isCorrect && (() => {
                      const correctionVal = lhCorrectionInputs[key] || '';
                      const isCorrected = checkLetterHintAnswer(
                        correctionVal,
                        q.targetTerm || '',
                        q.baseTerm
                      );
                      return (
                        <div className="pt-2 border-t border-white/10 space-y-2">
                          <div className="flex items-center justify-between text-xs sm:text-sm">
                            <span className="font-semibold text-zinc-300">訂正練習</span>
                            {isCorrected ? (
                              <span className="font-bold text-[#10B981]">✓ 訂正完成！按 Enter 進入下一題</span>
                            ) : (
                              <span className="text-zinc-500">照著重新輸入一次正確拼字</span>
                            )}
                          </div>
                          <input
                            type="text"
                            autoFocus
                            autoComplete="off"
                            autoCorrect="off"
                            autoCapitalize="none"
                            spellCheck={false}
                            value={correctionVal}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' && isCorrected && !isLastQuestion) {
                                e.preventDefault();
                                setLhCurrentIndex((i) => i + 1);
                              }
                            }}
                            onChange={(e) =>
                              setLhCorrectionInputs((prev) => ({
                                ...prev,
                                [key]: e.target.value,
                              }))
                            }
                            placeholder={`請輸入正確拼字：${q.targetTerm}`}
                            className={`w-full px-3.5 py-2.5 rounded-xl bg-[#000000] border text-base sm:text-lg font-mono focus:outline-none transition ${
                              isCorrected
                                ? 'border-[#10B981] text-[#10B981]'
                                : 'border-white/20 text-white focus:border-white/50'
                            }`}
                          />
                        </div>
                      );
                    })()}
                  </div>
                )}
              </div>

              {isQuestionSubmitted && !isLastQuestion && (
                <button
                  type="button"
                  onClick={() => setLhCurrentIndex((i) => i + 1)}
                  className="w-full py-3.5 rounded-2xl bg-white hover:bg-zinc-200 text-[#000000] font-bold text-sm transition cursor-pointer"
                >
                  下一題（{lhCurrentIndex + 2} / {questions.length}）→
                </button>
              )}

              {allLhAnswered && isLastQuestion && (
                <div className="bg-[#000000] border border-[#10B981]/40 rounded-2xl p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                  <div>
                    <span className="text-xs font-semibold uppercase tracking-wider text-[#10B981]">
                      SESSION COMPLETED
                    </span>
                    <h3 className="text-xl font-bold text-white mt-0.5">
                      本回合成績：{correctLhCount} / {questions.length} 題正確
                    </h3>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        closeQuiz();
                        setActiveTab('history');
                      }}
                      className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-[#000000] border border-white/15 text-xs font-semibold text-white cursor-pointer"
                    >
                      <History className="w-3.5 h-3.5 text-[#10B981]" />
                      <span>前往單字庫</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setLetterHintInputs({});
                        setLhSubmittedMap({});
                        setLhCurrentIndex(0);
                        onRestart();
                      }}
                      className="inline-flex items-center gap-1.5 px-5 py-2.5 rounded-xl bg-white hover:bg-zinc-200 text-[#000000] text-xs font-bold cursor-pointer"
                    >
                      <RotateCcw className="w-3.5 h-3.5 stroke-[2.5]" />
                      <span>依最新結果重新出題</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })()}
      </div>
      {showWrongModal && (
        <WrongItemsModal
          items={questions
            .map((q, idx): WrongReviewItem | null => {
              if (!lhSubmittedMap[String(idx)]) return null;
              const typed = (letterHintInputs[String(idx)] || '').trim();
              const isOk = typed.toLowerCase() === String(q.targetTerm || '').trim().toLowerCase();
              if (isOk) return null;
              return {
                id: q.id,
                prompt: (q.sentence || '').replace(/\{\{BLANK\}\}/g, '____'),
                userAnswer: typed || '(未填寫)',
                correctAnswer: q.targetTerm,
                detail: q.chineseHint ? `中文提示：${q.chineseHint}` : undefined,
              };
            })
            .filter((x): x is WrongReviewItem => x !== null)}
          onClose={() => setShowWrongModal(false)}
        />
      )}
    </div>
  );

}
