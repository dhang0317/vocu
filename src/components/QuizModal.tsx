'use client';

import React, { useState, useMemo } from 'react';
import {
  X,
  CheckCircle2,
  XCircle,
  Sparkles,
  Send,
  RotateCcw,
  History,
  HelpCircle,
  AlertTriangle,
  Columns2,
} from 'lucide-react';
import { useVocu } from '@/context/VocuContext';
import {
  buildWordBankQuizSession,
  buildLetterHintQuizSession,
  buildMultipleChoiceQuizSession,
  analyzeWordPriority,
} from '@/lib/quizEngine';
import { generateLetterHintMask, checkLetterHintAnswer, isNearMissSpelling } from '@/lib/masking';
import { WeightStatusBadge } from './SetIcon';
import { TranslationChoiceQuiz } from './TranslationChoiceQuiz';
import { FlashcardQuiz } from './FlashcardQuiz';
import { MultipleChoiceExplanation } from './quiz/MultipleChoiceExplanation';
import { ReportIssueButton } from './quiz/ReportIssueButton';
import { WrongItemsModal, WrongReviewItem } from './quiz/WrongItemsModal';

export function QuizModal() {
  const {
    activeQuiz,
    startQuiz,
    closeQuiz,
    wordSets,
    words,
    practiceLogs,
    quizBank,
    settings,
    updateSettings,
    recordQuizSubmission,
    setActiveTab,
  } = useVocu();

  const renderRatingBar = (questionHash: string) => {
    const isArchived = (settings.questionRatings?.[questionHash] ?? 0) >= 4;
    return (
      <div className="pt-2.5 mt-2.5 border-t border-white/10 flex items-center justify-end">
        <button
          type="button"
          onClick={() =>
            updateSettings({
              questionRatings: {
                ...(settings.questionRatings || {}),
                [questionHash]: isArchived ? 0 : 5,
              },
            })
          }
          className={`px-3.5 py-1.5 rounded-xl text-xs font-semibold border transition cursor-pointer ${
            isArchived
              ? 'bg-[#5F9E7F]/20 border-[#5F9E7F] text-[#5F9E7F]'
              : 'bg-[#000000] border-white/15 text-zinc-300 hover:border-[#5F9E7F]/60 hover:text-white'
          }`}
        >
          {isArchived ? '✓ 已封存（之後不再出現）' : '封存此題（之後不再出現）'}
        </button>
      </div>
    );
  };

  const [sessionSeed, setSessionSeed] = useState(0);
  const [isSubmitted, setIsSubmitted] = useState(false);

  // 文意選填 (Word Bank Cloze) 狀態：blankNumber (1..10) -> optionLetter ('A'..'J')
  const [activeBlankNumber, setActiveBlankNumber] = useState<number>(1);
  const [wordBankSelections, setWordBankSelections] = useState<Record<number, string>>({});

  // 文意字彙 (Letter Hint Cloze) 狀態：quiz.id -> 使用者輸入字串
  const [letterHintInputs, setLetterHintInputs] = useState<Record<string, string>>({});
  const [lhCorrectionInputs, setLhCorrectionInputs] = useState<Record<string, string>>({});

  // 單句克漏字 (Multiple Choice Cloze) 狀態：quiz.id -> 'A' | 'B' | 'C' | 'D'
  const [mcSelections, setMcSelections] = useState<Record<string, 'A' | 'B' | 'C' | 'D'>>({});
  const [mcCurrentIndex, setMcCurrentIndex] = useState(0);
  const [mcViewMode, setMcViewMode] = useState<'single' | 'double' | 'feed'>('single');
  const [mcPairIndices, setMcPairIndices] = useState<[number, number]>([0, 1]);
  const [mcFeedDismissed, setMcFeedDismissed] = useState<Record<string, boolean>>({});
  const mcFeedTimersRef = React.useRef<Record<string, ReturnType<typeof setTimeout>>>({});

  // 文意字彙 (Letter Hint Cloze) 單題即時批改狀態
  const [lhCurrentIndex, setLhCurrentIndex] = useState(0);
  const [lhSubmittedMap, setLhSubmittedMap] = useState<Record<string, boolean>>({});
  const [showWrongModal, setShowWrongModal] = useState(false);

  // 每次開啟新的測驗場次時，強制重置所有作答與交卷狀態
  React.useEffect(() => {
    setIsSubmitted(false);
    setActiveBlankNumber(1);
    setWordBankSelections({});
    setLetterHintInputs({});
    setMcSelections({});
    setMcCurrentIndex(0);
    setLhCurrentIndex(0);
    setLhSubmittedMap({});
  }, [activeQuiz]);

  // 組題：根據 activeQuiz 與 sessionSeed 執行「防重複 + 弱點加權」演算法
  const sessionData = useMemo(() => {
    if (
      !activeQuiz ||
      activeQuiz.questionType === 'zh_to_en_choice' ||
      activeQuiz.questionType === 'en_to_zh_choice' ||
      activeQuiz.questionType === 'flashcard'
    ) {
      return null;
    }
    // Reference sessionSeed so clicking "根據最新記錄重新組題" re-runs the engine with updated PracticeLog
    void sessionSeed;
    const scopeIds = new Set<string>([activeQuiz.setId]);
    for (const ws of wordSets) if (ws.parentId === activeQuiz.setId) scopeIds.add(ws.id);

    if (activeQuiz.questionType === 'word_bank_cloze') {
      const wbSession = buildWordBankQuizSession({
        setId: activeQuiz.setId,
        setIds: scopeIds,
        words,
        logs: practiceLogs,
        quizBank,
        settings,
      });
      return {
        type: 'word_bank_cloze' as const,
        ...wbSession,
      };
    } else if (activeQuiz.questionType === 'multiple_choice_cloze') {
      const mcSession = buildMultipleChoiceQuizSession({
        setId: activeQuiz.setId,
        setIds: scopeIds,
        words,
        logs: practiceLogs,
        quizBank,
        settings,
        questionCount: 9999,
        complexity: settings.sentenceComplexity ?? 'all',
      });
      return {
        type: 'multiple_choice_cloze' as const,
        ...mcSession,
      };
    } else {
      const lhSession = buildLetterHintQuizSession({
        setId: activeQuiz.setId,
        setIds: scopeIds,
        words,
        logs: practiceLogs,
        quizBank,
        settings,
        questionCount: 9999,
        complexity: settings.sentenceComplexity ?? 'all',
      });
      return {
        type: 'letter_hint_cloze' as const,
        ...lhSession,
      };
    }
    // Only rebuild session when activeQuiz changes or user clicks "重新出題" (sessionSeed)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeQuiz, sessionSeed]);

  if (!activeQuiz) return null;

  if (
    activeQuiz.questionType === 'zh_to_en_choice' ||
    activeQuiz.questionType === 'en_to_zh_choice'
  ) {
    return (
      <TranslationChoiceQuiz
        key={`${(activeQuiz.setIds || [activeQuiz.setId]).join(',')}-${activeQuiz.questionType}-${sessionSeed}`}
        mode={activeQuiz.questionType}
        setId={activeQuiz.setId}
        setIds={activeQuiz.setIds}
        words={words}
        onClose={closeQuiz}
        onRecord={recordQuizSubmission}
      />
    );
  }

  if (activeQuiz.questionType === 'flashcard') {
    return (
      <FlashcardQuiz
        key={`${(activeQuiz.setIds || [activeQuiz.setId]).join(',')}-flashcard-${sessionSeed}`}
        setId={activeQuiz.setId}
        setIds={activeQuiz.setIds}
        words={words}
        quizBank={quizBank}
        onClose={closeQuiz}
      />
    );
  }

  if (!sessionData) return null;

  const currentSet = wordSets.find((s) => s.id === activeQuiz.setId);

  // ==========================================================
  // 題型一：文意選填 (Word Bank Cloze) 互動與交卷邏輯
  // ==========================================================
  if (sessionData.type === 'word_bank_cloze') {
    const { quiz, selectionSummary } = sessionData;

    if (!quiz) {
      return null;
    }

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
                      setSessionSeed((s) => s + 1);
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

  // ==========================================================
  // 題型三：單句克漏字 (四選一 Multiple Choice Cloze) — 答一題對一次答案
  // ==========================================================
  if (sessionData.type === 'multiple_choice_cloze') {
    const { questions, selectionSummary } = sessionData;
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
          className={`w-full mx-auto space-y-4 [@media(max-height:800px)]:space-y-2 ${
            mcViewMode === 'double' ? 'max-w-[1200px]' : 'max-w-[760px]'
          }`}
        >
          <div data-no-advance="true" className="flex items-center justify-end gap-2">
            <div className="inline-flex items-center rounded-full border border-white/15 bg-[#000000] p-0.5 text-xs font-semibold">
              <button
                type="button"
                onClick={() => setMcViewMode('single')}
                className={`px-2.5 py-1 rounded-full transition cursor-pointer ${
                  mcViewMode === 'single' ? 'bg-zinc-100 text-[#000000]' : 'text-zinc-300 hover:text-white'
                }`}
              >
                單題
              </button>
              <button
                type="button"
                onClick={() => setMcViewMode('double')}
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full transition cursor-pointer ${
                  mcViewMode === 'double' ? 'bg-zinc-100 text-[#000000]' : 'text-zinc-300 hover:text-white'
                }`}
              >
                <Columns2 className="w-3 h-3" />
                <span>雙題</span>
              </button>
              <button
                type="button"
                onClick={() => setMcViewMode('feed')}
                className={`px-2.5 py-1 rounded-full transition cursor-pointer ${
                  mcViewMode === 'feed' ? 'bg-zinc-100 text-[#000000]' : 'text-zinc-300 hover:text-white'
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
              className="px-2.5 py-1 rounded-full text-xs font-semibold bg-[#C46D5E]/20 text-[#DF9486] hover:bg-[#C46D5E]/30 transition cursor-pointer"
            >
              ✗ {wrongMcCount}
            </button>
            <span className="px-2.5 py-1 rounded-full text-xs font-semibold bg-[#5F9E7F]/20 text-[#8CC4A7]">
              ✓ {correctMcCount}
            </span>
            <button
              onClick={closeQuiz}
              className="p-2 rounded-xl bg-[#000000] hover:bg-white/10 text-zinc-300 hover:text-white border border-white/10 transition cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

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
                                  ? 'border-[#5F9E7F] text-[#8CC4A7]'
                                  : 'border-[#C46D5E] text-[#DF9486]'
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
                          optStyle = 'bg-[#5F9E7F]/20 border-[#5F9E7F]/50 text-[#8CC4A7] font-semibold';
                        } else if (isSelected && !isCorrectOpt) {
                          optStyle = 'bg-[#C46D5E]/20 border-[#C46D5E]/50 text-[#DF9486] font-semibold';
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
                  <div className="bg-[#000000] border border-[#5F9E7F]/40 rounded-2xl p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                    <div>
                      <span className="text-xs font-semibold uppercase tracking-wider text-[#5F9E7F]">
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
                        <History className="w-3.5 h-3.5 text-[#5F9E7F]" />
                        <span>前往單字庫</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setIsSubmitted(false);
                          setMcSelections({});
                          setMcCurrentIndex(0);
                          setSessionSeed((s) => s + 1);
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

  // ==========================================================
  // 題型二：文意字彙 (首尾字母提示拼字填空) 互動與交卷邏輯
  // ==========================================================
  const { questions, selectionSummary } = sessionData;

  if (questions.length === 0) {
    const setQuizzes = quizBank.filter(
      (q) => activeQuiz.setId === 'all' || q.setId === activeQuiz.setId || wordSets.some((ws) => ws.id === q.setId && ws.parentId === activeQuiz.setId)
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
            className="px-2.5 py-1 rounded-full text-xs font-semibold bg-[#C46D5E]/20 text-[#DF9486] hover:bg-[#C46D5E]/30 transition cursor-pointer"
          >
            × {wrongLhCount}
          </button>
          <span className="px-2.5 py-1 rounded-full text-xs font-bold bg-[#5F9E7F]/20 text-[#5F9E7F]">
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
                      ? 'border-[#5F9E7F]/50'
                      : 'border-[#C46D5E]/50'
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
                  <span className="inline-block mx-1.5 px-3 py-0.5 rounded-lg bg-[#000000] border border-[#5F9E7F]/40 text-[#5F9E7F] font-mono font-bold">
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
                        ? 'border-white/15 focus:border-[#5F9E7F]'
                        : isCorrect
                          ? 'border-[#5F9E7F] text-[#5F9E7F]'
                          : 'border-[#C46D5E] text-[#C46D5E]'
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
                        <span className="text-[#5F9E7F]">
                          ✓ 拼字正確！正確拼字：{q.targetTerm}
                        </span>
                      ) : isNearMissSpelling(userVal, q.targetTerm || '', q.baseTerm) ? (
                        <span className="text-[#FBBF24]">
                          ≈ 差一點就對了！正確拼字：{q.targetTerm}
                        </span>
                      ) : (
                        <span className="text-[#C46D5E]">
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
                              <span className="font-bold text-[#5F9E7F]">✓ 訂正完成！按 Enter 進入下一題</span>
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
                                ? 'border-[#5F9E7F] text-[#5F9E7F]'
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
                <div className="bg-[#000000] border border-[#5F9E7F]/40 rounded-2xl p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                  <div>
                    <span className="text-xs font-semibold uppercase tracking-wider text-[#5F9E7F]">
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
                      <History className="w-3.5 h-3.5 text-[#5F9E7F]" />
                      <span>前往單字庫</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setLetterHintInputs({});
                        setLhSubmittedMap({});
                        setLhCurrentIndex(0);
                        setSessionSeed((s) => s + 1);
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
