'use client';

import React, { useState, useRef } from 'react';
import {
  X,
  RotateCcw,
  History,
  Columns2,
} from 'lucide-react';
import { MultipleChoiceClozeQuiz as MultipleChoiceClozeQuizItem } from '@/types/vocu';
import { useVocu } from '@/context/VocuContext';
import { MultipleChoiceExplanation } from './MultipleChoiceExplanation';
import { WrongItemsModal, WrongReviewItem } from './WrongItemsModal';

interface Props {
  questions: MultipleChoiceClozeQuizItem[];
  onRestart: () => void;
  renderRatingBar: (questionHash: string) => React.ReactNode;
}

export function MultipleChoiceClozeQuiz({
  questions,
  onRestart,
  renderRatingBar,
}: Props) {
  const {
    wordSets,
    words,
    settings,
    updateSettings,
    closeQuiz,
    recordQuizSubmission,
    setActiveTab,
  } = useVocu();

  const [isSubmitted, setIsSubmitted] = useState(false);
  const [mcSelections, setMcSelections] = useState<Record<string, 'A' | 'B' | 'C' | 'D'>>({});
  const [mcCurrentIndex, setMcCurrentIndex] = useState(0);
  const [mcViewMode, setMcViewMode] = useState<'single' | 'double' | 'feed'>('single');
  const [mcPairIndices, setMcPairIndices] = useState<[number, number]>([0, 1]);
  const [mcFeedDismissed, setMcFeedDismissed] = useState<Record<string, boolean>>({});
  const mcFeedTimersRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const [showWrongModal, setShowWrongModal] = useState(false);
    const answeredMcCount = questions.filter((_, idx) => Boolean(mcSelections[String(idx)])).length;
    const correctMcCount = questions.filter(
      (q, idx) => Boolean(mcSelections[String(idx)]) && mcSelections[String(idx)] === q.correctLabel
    ).length;
    const wrongMcCount = answeredMcCount - correctMcCount;
    const allMcAnswered = questions.length > 0 && answeredMcCount === questions.length;

    const handleSelectMcOption = (
      idx: number,
      q: (typeof questions)[number],
      label: 'A' | 'B' | 'C' | 'D'
    ) => {
      const key = String(idx);
      if (mcSelections[key]) return; // 已作答鎖定
      setMcSelections((prev) => ({ ...prev, [key]: label }));

      const chosenOpt = q.options.find((o) => o.label === label);
      const isCorrect = label === q.correctLabel;
      if (isCorrect) {
        updateSettings({
          questionRatings: {
            ...(settings.questionRatings || {}),
            [q.questionHash]: 5,
          },
        });
      }
      const dismissFeedQuestion = (qIndex: number) => {
        const k = String(qIndex);
        if (mcFeedTimersRef.current[k]) {
          clearTimeout(mcFeedTimersRef.current[k]);
          delete mcFeedTimersRef.current[k];
        }
        setMcFeedDismissed((prev) => ({ ...prev, [k]: true }));
      };

      if (mcViewMode === 'feed') {
        if (mcFeedTimersRef.current[key]) clearTimeout(mcFeedTimersRef.current[key]);
        mcFeedTimersRef.current[key] = setTimeout(() => {
          dismissFeedQuestion(idx);
        }, 5000);
      }

      recordQuizSubmission([
        {
          wordId: q.wordId,
          setId: q.setId,
          questionType: 'multiple_choice_cloze',
          questionHash: q.questionHash,
          userAnswer: chosenOpt ? `${chosenOpt.label}. ${chosenOpt.term}` : label,
          isCorrect,
          sentence: q.sentence,
          targetTerm: q.targetTerm,
          correctAnswer: `${q.correctLabel}. ${q.targetTerm}`,
        },
      ]);
    };

    const isCurrentMcAnswered = Boolean(mcSelections[String(mcCurrentIndex)]);
    const hasNextMcQuestion = mcCurrentIndex < questions.length - 1;

    return (
      <div
        onClick={(e) => {
          if (mcViewMode !== 'single' || !isCurrentMcAnswered || !hasNextMcQuestion) return;
          if ((e.target as HTMLElement)?.closest('[data-no-advance="true"]')) return;
          setMcCurrentIndex(Math.min(questions.length - 1, mcCurrentIndex + 1));
        }}
        className={`fixed inset-0 z-50 bg-[#000000] overflow-y-auto pt-3 sm:pt-5 px-4 pb-28 ${
          mcViewMode === 'single' && isCurrentMcAnswered && hasNextMcQuestion ? 'cursor-pointer' : ''
        }`}
      >
        <div
          data-no-advance="true"
          className="sticky top-0 z-20 w-full max-w-[1200px] mx-auto flex items-center justify-end gap-2 py-2 bg-[#000000]/90 backdrop-blur-md"
        >
          <div className="segmented-control inline-flex items-center rounded-full border border-white/15 bg-[#000000] p-0.5 text-xs font-semibold">
            <div className="segmented-indicator bg-zinc-100!" aria-hidden="true" />
            <button
              type="button"
              data-active={mcViewMode === 'single' ? 'true' : undefined}
              onClick={() => setMcViewMode('single')}
              className={`px-2.5 py-1 rounded-full transition-colors duration-200 cursor-pointer ${
                mcViewMode === 'single' ? 'text-[#000000]' : 'text-zinc-300 hover:text-white'
              }`}
            >
              單題
            </button>
            <button
              type="button"
              data-active={mcViewMode === 'double' ? 'true' : undefined}
              onClick={() => setMcViewMode('double')}
              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full transition-colors duration-200 cursor-pointer ${
                mcViewMode === 'double' ? 'text-[#000000]' : 'text-zinc-300 hover:text-white'
              }`}
            >
              <span>雙題</span>
            </button>
            <button
              type="button"
              data-active={mcViewMode === 'feed' ? 'true' : undefined}
              onClick={() => setMcViewMode('feed')}
              className={`px-2.5 py-1 rounded-full transition-colors duration-200 cursor-pointer ${
                mcViewMode === 'feed' ? 'text-[#000000]' : 'text-zinc-300 hover:text-white'
              }`}
            >
              瀑布流
            </button>
          </div>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setShowWrongModal(true);
            }}
            title="查看本次錯題"
            className="px-2.5 py-1 rounded-full text-xs font-semibold bg-[#000000] text-[#F87171] hover:bg-white/10 transition cursor-pointer"
          >
            ✗ {wrongMcCount}
          </button>
          <span className="px-2.5 py-1 rounded-full text-xs font-semibold bg-[#000000] text-[#34D399]">
            ✓ {correctMcCount}
          </span>
          <button
            onClick={closeQuiz}
            className="p-2 rounded-xl bg-[#000000] hover:bg-white/10 text-zinc-300 hover:text-white border border-white/10 transition cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div
          className={`w-full mx-auto space-y-4 [@media(max-height:800px)]:space-y-2 mt-2 ${
            mcViewMode === 'double' ? 'max-w-[1200px]' : 'max-w-[760px]'
          }`}
        >

          {/* 進度條 */}
          <div className="w-full h-2 rounded-full bg-[#000000] overflow-hidden border border-white/10">
            <div
              className="h-full bg-white transition-all duration-300"
              style={{
                width: `${questions.length > 0 ? Math.round(((mcCurrentIndex + 1) / questions.length) * 100) : 0}%`,
              }}
            />
          </div>

          {(() => {
            const visibleIndices =
              mcViewMode === 'feed'
                ? questions
                    .map((_, i) => i)
                    .filter((i) => !mcFeedDismissed[String(i)])
                    .slice(0, 15)
                : mcViewMode === 'double'
                  ? Array.from(new Set(mcPairIndices)).filter((idx) => idx < questions.length)
                  : [mcCurrentIndex];
            const maxVisibleIdx = Math.max(...visibleIndices, 0);
            const hasMoreQuestions = maxVisibleIdx + 1 < questions.length;
            const isAllVisibleAnswered = visibleIndices.every((idx) =>
              Boolean(mcSelections[String(idx)])
            );
            const isLastQuestion = !hasMoreQuestions;

            return (
              <div className="space-y-4">
                <div
                  className={
                    mcViewMode === 'double'
                      ? 'grid grid-cols-1 md:grid-cols-2 gap-4 items-start'
                      : 'space-y-4'
                  }
                >
                  {visibleIndices.map((qIdx) => {
                    const q = questions[qIdx];
                    if (!q) return null;
                    const chosenLabel = mcSelections[String(qIdx)];
                    const isAnswered = Boolean(chosenLabel);
                    const isCorrect = isAnswered && chosenLabel === q.correctLabel;
                    const parts = (q.sentence || '').split('{{BLANK}}');

                    return (
                      <div
                        key={q.id}
                        className="bg-[#000000] border border-white/10 rounded-2xl p-6 space-y-4 [@media(max-height:800px)]:p-4 [@media(max-height:800px)]:space-y-2.5 transition"
                      >
                        <div className="flex items-center justify-between gap-2 text-sm text-zinc-300">
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="font-semibold text-zinc-100 shrink-0">
                              第 {qIdx + 1} / {questions.length} 題
                            </span>
                            {wordSets.find((s) => s.id === q.setId)?.title && (
                              <span className="truncate px-2 py-0.5 rounded-md bg-white/5 border border-white/10 text-[11px] text-zinc-400">
                                {wordSets.find((s) => s.id === q.setId)?.title}
                              </span>
                            )}
                          </div>
                          <span className="text-xs text-zinc-400 shrink-0">{q.questionHash}</span>
                        </div>

                  <p className="text-xl sm:text-2xl [@media(max-height:800px)]:text-lg [@media(max-height:800px)]:leading-snug text-zinc-100 leading-relaxed">
                    {parts.map((part, pIdx) => (
                      <React.Fragment key={pIdx}>
                        {part}
                        {pIdx < parts.length - 1 && (
                          <span
                            className={`inline-block align-baseline mx-1.5 px-1.5 min-w-[4.5em] text-center border-b-2 font-semibold leading-tight transition-colors ${
                              !isAnswered
                                ? 'border-zinc-400 text-zinc-100'
                                : isCorrect
                                  ? 'border-[#10B981] text-[#34D399]'
                                  : 'border-[#EF4444] text-[#F87171]'
                            }`}
                          >
                            {chosenLabel
                              ? q.options.find((o) => o.label === chosenLabel)?.term || '\u00A0'
                              : '\u00A0'}
                          </span>
                        )}
                      </React.Fragment>
                    ))}
                  </p>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 sm:gap-3 [@media(max-height:800px)]:gap-1.5">
                    {q.options.map((opt) => {
                      const isSelected = chosenLabel === opt.label;
                      const isCorrectOpt = q.correctLabel === opt.label;

                      let optStyle =
                        'bg-white/[0.06] border-white/25 text-zinc-100 hover:bg-white/[0.12] hover:border-white/40';
                      if (isAnswered) {
                        if (isCorrectOpt) {
                          optStyle = 'bg-[#000000] border-[#10B981]/50 text-[#34D399] font-semibold';
                        } else if (isSelected && !isCorrectOpt) {
                          optStyle = 'bg-[#000000] border-[#EF4444]/50 text-[#F87171] font-semibold';
                        } else {
                          optStyle = 'bg-[#000000] border-white/10 text-zinc-400';
                        }
                      }

                      return (
                        <button
                          key={opt.label}
                          type="button"
                          disabled={isAnswered && mcViewMode !== 'single'}
                          onClick={(e) => {
                            if (isAnswered && mcViewMode === 'single') {
                              if (isAllVisibleAnswered && !isLastQuestion) {
                                e.stopPropagation();
                                setMcCurrentIndex(Math.min(questions.length - 1, mcCurrentIndex + 1));
                              }
                              return;
                            }
                            e.stopPropagation();
                            handleSelectMcOption(qIdx, q, opt.label);
                          }}
                          className={`w-full text-left px-4 py-3.5 [@media(max-height:800px)]:py-2 rounded-xl border text-lg sm:text-xl [@media(max-height:800px)]:text-base transition flex items-center gap-3 ${
                            isAnswered && mcViewMode !== 'single' ? 'cursor-default' : 'cursor-pointer'
                          } ${optStyle}`}
                        >
                          <span className="w-6 shrink-0">{opt.label}.</span>
                          <span className="flex-1">{opt.term}</span>
                        </button>
                      );
                    })}
                  </div>

                  {isAnswered && (
                    <MultipleChoiceExplanation
                      question={q}
                      isCorrect={isCorrect}
                      words={words}
                      isFeedMode={mcViewMode === 'feed'}
                      showFeedDismissHint={mcViewMode === 'feed' && !mcFeedDismissed[String(qIdx)]}
                      onDismissFeed={() => {
                        if (mcViewMode === 'feed') {
                          const k = String(qIdx);
                          if (mcFeedTimersRef.current[k]) {
                            clearTimeout(mcFeedTimersRef.current[k]);
                            delete mcFeedTimersRef.current[k];
                          }
                          setMcFeedDismissed((prev) => ({ ...prev, [k]: true }));
                        }
                      }}
                    />
                  )}
                      {mcViewMode === 'double' && (qIdx > 0 || (isAnswered && hasMoreQuestions)) && (
                        <div className="flex items-center gap-2">
                          {qIdx > 0 && (
                            <button
                              type="button"
                              onClick={() => {
                                setMcPairIndices((prev) =>
                                  prev[0] === qIdx ? [qIdx - 1, prev[1]] : [prev[0], qIdx - 1]
                                );
                              }}
                              className="px-4 py-2.5 rounded-xl bg-[#000000] border border-white/15 hover:border-white/40 text-zinc-300 hover:text-white font-semibold text-xs transition cursor-pointer"
                            >
                              ← 上一題
                            </button>
                          )}
                          {isAnswered && hasMoreQuestions && (
                            <button
                              type="button"
                              onClick={() => {
                                const nextIdx = maxVisibleIdx + 1;
                                if (nextIdx < questions.length) {
                                  setMcPairIndices((prev) =>
                                    prev[0] === qIdx ? [nextIdx, prev[1]] : [prev[0], nextIdx]
                                  );
                                }
                              }}
                              className="flex-1 py-2.5 rounded-xl bg-white hover:bg-zinc-200 text-[#000000] font-bold text-xs transition cursor-pointer"
                            >
                              下一題（第 {maxVisibleIdx + 2} 題）→
                            </button>
                          )}
                        </div>
                      )}
                      </div>
                    );
                  })}
                </div>

                {/* 單題模式底部導覽：上一題 / 下一題（固定於畫面底部，長題目也看得到） */}
                {mcViewMode === 'single' && (mcCurrentIndex > 0 || (isAllVisibleAnswered && !isLastQuestion)) && (
                  <div className="fixed bottom-0 inset-x-0 z-30 bg-[#000000] border-t border-white/10 px-4 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))]">
                    <div className="max-w-[760px] mx-auto flex items-center gap-3">
                    {mcCurrentIndex > 0 && (
                      <button
                        type="button"
                        data-no-advance="true"
                        onClick={() => setMcCurrentIndex(Math.max(0, mcCurrentIndex - 1))}
                        className="px-5 py-3.5 rounded-2xl bg-[#000000] border border-white/15 hover:border-white/40 text-zinc-300 hover:text-white font-semibold text-sm transition cursor-pointer"
                      >
                        ← 上一題
                      </button>
                    )}
                    {isAllVisibleAnswered && !isLastQuestion && (
                      <button
                        type="button"
                        onClick={() => {
                          setMcCurrentIndex(Math.min(questions.length - 1, mcCurrentIndex + 1));
                        }}
                        className="flex-1 py-3.5 rounded-2xl bg-white hover:bg-zinc-200 text-[#000000] font-bold text-sm transition cursor-pointer"
                      >
                        下一題（{mcCurrentIndex + 2} / {questions.length}）→
                      </button>
                    )}
                    </div>
                  </div>
                )}

                {allMcAnswered && isLastQuestion && (
                  <div className="bg-[#000000] border border-[#10B981]/40 rounded-2xl p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                    <div>
                      <span className="text-xs font-semibold uppercase tracking-wider text-[#10B981]">
                        SESSION COMPLETED
                      </span>
                      <h3 className="text-xl font-bold text-white mt-0.5">
                        本回合成績：{correctMcCount} / {questions.length} 題正確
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
                          setIsSubmitted(false);
                          setMcSelections({});
                          setMcCurrentIndex(0);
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
                const chosen = mcSelections[String(idx)];
                if (!chosen || chosen === q.correctLabel) return null;
                const chosenOpt = q.options.find((o) => o.label === chosen);
                return {
                  id: q.id,
                  prompt: (q.sentence || '').replace('{{BLANK}}', '____'),
                  userAnswer: chosenOpt ? `${chosen}. ${chosenOpt.term}` : chosen,
                  correctAnswer: `${q.correctLabel}. ${q.targetTerm}`,
                };
              })
              .filter((x): x is WrongReviewItem => x !== null)}
            onClose={() => setShowWrongModal(false)}
          />
        )}
      </div>
    );

}
