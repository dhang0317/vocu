'use client';

import React, { useState } from 'react';
import {
  X,
  CheckCircle2,
  XCircle,
  Send,
  RotateCcw,
  History,
  HelpCircle,
} from 'lucide-react';
import { WordBankClozeQuiz as WordBankClozeQuizItem } from '@/types/vocu';
import { useVocu } from '@/context/VocuContext';
import { analyzeWordPriority } from '@/lib/quizEngine';
import { WeightStatusBadge } from '../SetIcon';
import { ReportIssueButton } from './ReportIssueButton';

interface Props {
  quiz: WordBankClozeQuizItem;
  closeQuiz: () => void;
  recordQuizSubmission: (
    entries: Array<{
      wordId: string;
      setId: string;
      questionType: 'word_bank_cloze';
      questionHash: string;
      userAnswer: string;
      isCorrect: boolean;
      sentence?: string;
      targetTerm?: string;
      correctAnswer?: string;
    }>
  ) => void;
  setActiveTab: (tab: 'home' | 'vocab' | 'history' | 'profile') => void;
  onRestart: () => void;
  renderRatingBar: (questionHash: string) => React.ReactNode;
}

export function WordBankClozeQuiz({
  quiz,
  closeQuiz,
  recordQuizSubmission,
  setActiveTab,
  onRestart,
  renderRatingBar,
}: Props) {
  const { words, practiceLogs, settings } = useVocu();
  const [isSubmitted, setIsSubmitted] = useState(false);
  const [activeBlankNumber, setActiveBlankNumber] = useState<number>(1);
  const [wordBankSelections, setWordBankSelections] = useState<Record<number, string>>({});

    const filledCount = Object.keys(wordBankSelections).length;

    // 反向索引：哪一個選項字母已被用於第幾格
    const optionUsedInBlank: Record<string, number> = {};
    Object.entries(wordBankSelections).forEach(([blankStr, letter]) => {
      optionUsedInBlank[letter] = Number(blankStr);
    });

    const handleBlankClick = (blankNum: number) => {
      if (isSubmitted) return;
      // 點擊已填空格且目前已是高亮格，或直接點擊已填空格：可取消並重新聚焦該格
      if (wordBankSelections[blankNum]) {
        const next = { ...wordBankSelections };
        delete next[blankNum];
        setWordBankSelections(next);
        setActiveBlankNumber(blankNum);
      } else {
        setActiveBlankNumber(blankNum);
      }
    };

    const handleOptionClick = (letter: string) => {
      if (isSubmitted) return;

      // 若該選項已被使用於某格，先從舊格移除
      const nextSelections = { ...wordBankSelections };
      const existingBlank = optionUsedInBlank[letter];
      if (existingBlank) {
        delete nextSelections[existingBlank];
      }

      // 填入目前高亮的空格
      nextSelections[activeBlankNumber] = letter;
      setWordBankSelections(nextSelections);

      // 自動跳至下一個尚未填寫的空格 (1 ~ 10)
      for (let offset = 1; offset <= 10; offset++) {
        const candidateBlank = ((activeBlankNumber - 1 + offset) % 10) + 1;
        if (!nextSelections[candidateBlank]) {
          setActiveBlankNumber(candidateBlank);
          return;
        }
      }
    };

    const handleSubmitWordBank = () => {
      if (isSubmitted) return;
      setIsSubmitted(true);

      // 將 10 個單字的作答結果分別寫入作答紀錄
      const optionByLetter = new Map(quiz.options.map((o) => [o.letter, o]));
      const entries = quiz.answers.map((ans) => {
        const chosenLetter = wordBankSelections[ans.blankNumber] || '';
        const chosenOpt = optionByLetter.get(chosenLetter);
        const correctOpt = optionByLetter.get(ans.optionLetter);
        const isCorrect = Boolean(chosenLetter && chosenLetter === ans.optionLetter);
        return {
          wordId: ans.wordId,
          setId: quiz.setId,
          questionType: 'word_bank_cloze' as const,
          questionHash: quiz.questionHash,
          userAnswer: chosenOpt
            ? `(${chosenLetter}) ${chosenOpt.term}`
            : '(未填答)',
          isCorrect,
          sentence: quiz.passage,
          targetTerm: correctOpt?.term || '',
          correctAnswer: correctOpt ? `(${ans.optionLetter}) ${correctOpt.term}` : ans.optionLetter,
        };
      });

      recordQuizSubmission(entries);
    };

    // 切割文章中的 `(1) ______` ~ `(10) ______` 為互動空格按鈕
    const renderInteractivePassage = () => {
      const regex = /\((\d+)\)\s*______/g;
      const parts: React.ReactNode[] = [];
      let lastIndex = 0;
      let match: RegExpExecArray | null;

      const optionByLetter = new Map(quiz.options.map((o) => [o.letter, o]));
      const answerByBlank = new Map(quiz.answers.map((a) => [a.blankNumber, a]));

      while ((match = regex.exec(quiz.passage)) !== null) {
        if (match.index > lastIndex) {
          parts.push(
            <span key={`txt-${lastIndex}`}>
              {quiz.passage.slice(lastIndex, match.index)}
            </span>
          );
        }

        const blankNum = Number(match[1]);
        const chosenLetter = wordBankSelections[blankNum];
        const chosenOpt = chosenLetter ? optionByLetter.get(chosenLetter) : null;
        const isCurrentActive = !isSubmitted && activeBlankNumber === blankNum;
        const ansInfo = answerByBlank.get(blankNum);
        const isCorrect = isSubmitted && chosenLetter === ansInfo?.optionLetter;

        let buttonStyle =
          'border-zinc-500 text-zinc-300 hover:border-zinc-300';
        if (isCurrentActive) {
          buttonStyle =
            'border-[#5F9E7F] bg-[#5F9E7F]/15 text-[#8CC4A7] rounded-t-md';
        } else if (!isSubmitted && chosenOpt) {
          buttonStyle =
            'border-[#5F9E7F] bg-[#5F9E7F]/20 text-[#8CC4A7] font-semibold rounded-t-md';
        } else if (isSubmitted) {
          buttonStyle = isCorrect
            ? 'border-[#5F9E7F] bg-[#5F9E7F]/18 text-[#8CC4A7] font-semibold rounded-t-md'
            : 'border-[#C46D5E] bg-[#C46D5E]/18 text-[#DF9486] font-semibold rounded-t-md';
        }

        parts.push(
          <button
            key={`blank-${blankNum}`}
            id={`cloze-blank-${blankNum}`}
            type="button"
            onClick={() => handleBlankClick(blankNum)}
            title={
              !isSubmitted && chosenOpt
                ? '點擊以取消此格並重新選擇'
                : `第 (${blankNum}) 格`
            }
            className={`inline-flex items-baseline justify-center gap-1 mx-1 px-1.5 py-0.5 min-w-[3.1em] border-b-2 text-[15px] sm:text-base transition-colors cursor-pointer align-baseline leading-snug ${buttonStyle}`}
          >
            <span className="text-[11px] opacity-80">({blankNum})</span>
            {chosenOpt ? (
              <span>
                {chosenLetter}. {chosenOpt.term}
              </span>
            ) : (
              <span className="w-4 inline-block">&nbsp;</span>
            )}
            {isSubmitted && !isCorrect && ansInfo && (
              <span className="text-xs text-[#8CC4A7] font-medium ml-0.5">
                → {ansInfo.optionLetter}. {ansInfo.term}
              </span>
            )}
          </button>
        );

        lastIndex = regex.lastIndex;
      }

      if (lastIndex < quiz.passage.length) {
        parts.push(
          <span key={`txt-end`}>{quiz.passage.slice(lastIndex)}</span>
        );
      }

      return parts;
    };

    const correctCount = isSubmitted
      ? quiz.answers.filter(
          (a) => wordBankSelections[a.blankNumber] === a.optionLetter
        ).length
      : 0;

    return (
      <div className="fixed inset-0 z-50 bg-[#000000] overflow-y-auto">
        <div className="max-w-[850px] mx-auto px-3 sm:px-4 py-4 sm:py-8 space-y-4 sm:space-y-6">
          {/* Top Bar */}
          <div className="flex items-center justify-end gap-2">
            <ReportIssueButton
              id={quiz.questionHash || quiz.id}
              setId={quiz.setId}
              type="word_bank_cloze"
              sentence={quiz.passage}
            />
            <button
              onClick={closeQuiz}
              className="p-2 rounded-xl bg-[#000000] hover:bg-white/10 text-zinc-300 hover:text-white border border-white/10 transition cursor-pointer"
              title="離開測驗"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          {/* 互動短文區 */}
          <div className="bg-[#000000] border border-white/10 rounded-2xl p-4 sm:p-6 text-[15px] sm:text-lg text-zinc-100 leading-[1.95] sm:leading-[2.1]">
            {renderInteractivePassage()}
          </div>

          {/* (A) ~ (J) 選項池膠囊 (作答中常駐於底部且不顯示中文釋義，全部交卷後才公佈) */}
          <div
            className={`${
              isSubmitted
                ? 'bg-[#000000] border border-white/10 rounded-2xl p-4 sm:p-6'
                : 'sticky bottom-0 z-20 -mx-3 sm:mx-0 px-3 sm:px-5 py-3 sm:py-4 bg-[#000000]/95 backdrop-blur-md border-t sm:border border-white/15 sm:rounded-2xl shadow-[0_-8px_24px_rgba(0,0,0,0.35)]'
            } space-y-2.5 sm:space-y-3`}
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs sm:text-sm font-semibold text-zinc-100">
                選項池 (A)～(J)
              </h3>
              <span className="text-[11px] text-zinc-400">
                {isSubmitted ? '交卷後已解鎖釋義' : `已填 ${filledCount} / 10`}
              </span>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-5 gap-1.5 sm:gap-2">
              {quiz.options.map((opt) => {
                const usedInBlank = optionUsedInBlank[opt.letter];
                const isUsed = Boolean(usedInBlank);

                return (
                  <button
                    key={opt.letter}
                    id={`wordbank-option-${opt.letter}`}
                    type="button"
                    disabled={isSubmitted}
                    onClick={() => handleOptionClick(opt.letter)}
                    className={`px-2.5 py-2 sm:p-2.5 rounded-xl border text-left transition-all relative ${
                      isSubmitted
                        ? 'bg-[#000000] border-white/10 opacity-90 cursor-default'
                        : isUsed
                          ? 'bg-[#000000]/40 border-white/5 opacity-45 hover:opacity-80 cursor-pointer'
                          : 'bg-[#000000] border-white/12 hover:bg-[#5F9E7F]/15 hover:border-[#5F9E7F]/60 cursor-pointer'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="text-[11px] font-semibold text-zinc-400 shrink-0">
                          {opt.letter}.
                        </span>
                        <span className="text-sm sm:text-[15px] font-medium text-zinc-100 truncate">
                          {opt.term}
                        </span>
                      </div>
                      {isUsed && (
                        <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded-full bg-[#5F9E7F]/20 text-[#8CC4A7] shrink-0">
                          {usedInBlank}
                        </span>
                      )}
                    </div>
                    {isSubmitted && (
                      <div className="text-[11px] text-zinc-300 mt-1 truncate">
                        {opt.pos} {opt.definition}
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {/* 交卷按鈕 或 交卷後的完整逐題解析與重新組題按鈕 */}
          {!isSubmitted ? (
            <div className="flex items-center justify-end gap-3">
              <button
                type="button"
                onClick={closeQuiz}
                className="px-5 py-3.5 rounded-2xl bg-[#000000] border border-white/10 text-xs font-semibold text-zinc-300 hover:text-white cursor-pointer"
              >
                暫停離開
              </button>
              <button
                id="submit-wordbank-quiz-btn"
                type="button"
                onClick={handleSubmitWordBank}
                className="flex-1 sm:flex-initial px-8 py-3.5 rounded-2xl bg-white hover:bg-zinc-200 text-[#000000] font-bold text-sm shadow-lg shadow-[#5F9E7F]/10 inline-flex items-center justify-center gap-2 transition cursor-pointer"
              >
                <Send className="w-4 h-4" />
                <span>
                  交卷並看解析（已填 {filledCount}/10 格）
                </span>
              </button>
            </div>
          ) : (
            <div className="bg-[#000000] border border-[#5F9E7F]/40 rounded-2xl p-6 space-y-5">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-white/10">
                <div>
                  <span className="text-xs font-semibold uppercase tracking-wider text-[#5F9E7F]">
                    QUIZ RESULTS & EXPLANATIONS
                  </span>
                  <h3 className="text-xl font-bold text-white mt-0.5">
                    作答結果：{correctCount} / 10 題正確（
                    {Math.round((correctCount / 10) * 100)}%）
                  </h3>
                  <p className="text-xs text-zinc-400 mt-0.5">
                    這 10 個單字的對錯結果與題幹雜湊 ({quiz.questionHash}) 已寫入作答紀錄，系統已即時更新各單字權重
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    onClick={() => {
                      closeQuiz();
                      setActiveTab('history');
                    }}
                    className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-[#000000] hover:bg-white/5 border border-white/15 text-xs font-semibold text-white transition cursor-pointer"
                  >
                    <History className="w-3.5 h-3.5 text-[#5F9E7F]" />
                    <span>前往單字庫</span>
                  </button>
                  <button
                    id="retest-after-submit-btn"
                    onClick={() => {
                      setIsSubmitted(false);
                      setWordBankSelections({});
                      setActiveBlankNumber(1);
                      onRestart();
                    }}
                    className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-white hover:bg-zinc-200 text-[#000000] text-xs font-bold transition cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5 stroke-[2.5]" />
                    <span>依最新結果重新出題</span>
                  </button>
                </div>
              </div>

              {/* 10 格逐格批改與中文解析 */}
              <div className="space-y-3">
                {quiz.answers.map((ans) => {
                  const userLetter = wordBankSelections[ans.blankNumber];
                  const userOpt = quiz.options.find(
                    (o) => o.letter === userLetter
                  );
                  const correctOpt = quiz.options.find(
                    (o) => o.letter === ans.optionLetter
                  );
                  const isCorrect = userLetter === ans.optionLetter;
                  const updatedWord = words.find((w) => w.id === ans.wordId);
                  const updatedPriority = updatedWord
                    ? analyzeWordPriority(
                        updatedWord,
                        practiceLogs,
                        settings.cooldownThreshold
                      )
                    : null;

                  return (
                    <div
                      key={ans.blankNumber}
                      className={`p-4 rounded-xl border ${
                        isCorrect
                          ? 'bg-[#000000] border-[#5F9E7F]/30'
                          : 'bg-[#000000] border-[#C46D5E]/40'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-mono font-bold px-2 py-0.5 rounded bg-white/10 text-white">
                            第 ({ans.blankNumber}) 格
                          </span>
                          {isCorrect ? (
                            <span className="inline-flex items-center gap-1 text-xs font-bold text-[#5F9E7F]">
                              <CheckCircle2 className="w-4 h-4" />
                              答對：({ans.optionLetter}) {ans.term}
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-xs font-bold text-[#C46D5E]">
                              <XCircle className="w-4 h-4" />
                              你的答案：
                              {userOpt
                                ? `(${userLetter}) ${userOpt.term}`
                                : '(未作答)'}{' '}
                              → 正解：({ans.optionLetter}) {ans.term}
                            </span>
                          )}
                          {correctOpt && (
                            <span className="text-xs text-zinc-400">
                              ({correctOpt.pos} {correctOpt.definition})
                            </span>
                          )}
                        </div>

                        {updatedPriority && (
                          <div className="flex items-center gap-1.5">
                            <span className="text-[11px] text-zinc-500">
                              更新後狀態：
                            </span>
                            <WeightStatusBadge status={updatedPriority.status} />
                          </div>
                        )}
                      </div>
                      <p className="text-sm sm:text-base text-zinc-300 leading-relaxed">
                        {ans.explanation}
                      </p>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    );
}


