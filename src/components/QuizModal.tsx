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
import { WordBankClozeQuiz } from './quiz/WordBankClozeQuiz';
import { MultipleChoiceClozeQuiz } from './quiz/MultipleChoiceClozeQuiz';
import { LetterHintClozeQuiz } from './quiz/LetterHintClozeQuiz';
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
    isCloudReady,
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
              ? 'bg-[#000000] border-[#10B981] text-[#10B981]'
              : 'bg-[#000000] border-white/15 text-zinc-300 hover:border-[#10B981]/60 hover:text-white'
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

  // 每次開啟新的測驗場次時，強制重置所有作答與交卷狀態。
  // This reset is intentionally synchronous with the active quiz identity change.
  /* eslint-disable react-hooks/set-state-in-effect */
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
  /* eslint-enable react-hooks/set-state-in-effect */

  // 組題：根據 activeQuiz 與 sessionSeed 執行「防重複 + 弱點加權」演算法
  const sessionData = useMemo(() => {
    if (
      !isCloudReady ||
      !activeQuiz ||
      activeQuiz.questionType === 'zh_to_en_choice' ||
      activeQuiz.questionType === 'en_to_zh_choice' ||
      activeQuiz.questionType === 'flashcard'
    ) {
      return null;
    }
    // Reference sessionSeed so clicking "根據最新記錄重新組題" re-runs the engine with updated PracticeLog
    void sessionSeed;
    const scopeIds = new Set<string>(
      [activeQuiz.setId, ...(activeQuiz.setIds || [])].filter((id) => Boolean(id))
    );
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
  }, [activeQuiz, sessionSeed, isCloudReady]);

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

  if (!sessionData) {
    return (
      <div className="fixed inset-0 z-50 bg-[#000000] flex items-center justify-center p-4">
        <div className="flex flex-col items-center gap-4 text-center">
          <div
            className="w-8 h-8 rounded-full border-2 border-white/20 border-t-white animate-spin"
            role="status"
            aria-label="正在載入題庫"
          />
          <p className="text-sm text-zinc-300">正在載入所選單字集的題庫…</p>
        </div>
      </div>
    );
  }

  const currentSet = wordSets.find((s) => s.id === activeQuiz.setId);

  // ==========================================================
  // 題型一：文意選填 (Word Bank Cloze) 互動與交卷邏輯
  // ==========================================================
  if (sessionData.type === 'word_bank_cloze') {
    const { quiz, unavailableReason } = sessionData;
    if (!quiz) {
      return (
        <div className="fixed inset-0 z-50 bg-[#000000] flex items-center justify-center p-4">
          <div className="max-w-md w-full bg-[#000000] border border-white/10 rounded-2xl p-8 text-center space-y-4">
            <div className="w-12 h-12 rounded-2xl bg-[#FBBF24]/15 text-[#FBBF24] flex items-center justify-center mx-auto">
              <AlertTriangle className="w-6 h-6" />
            </div>
            <h3 className="text-lg font-bold text-white">目前沒有可作答的文意選填題目</h3>
            <p className="text-xs text-zinc-400 leading-relaxed">
              {unavailableReason || '此單字集目前沒有可用的文意選填短文。'}
            </p>
            <button
              type="button"
              onClick={closeQuiz}
              className="w-full px-4 py-2.5 rounded-xl bg-[#000000] border border-white/10 text-xs font-semibold text-zinc-300 hover:text-white cursor-pointer"
            >
              關閉
            </button>
          </div>
        </div>
      );
    }
    return (
      <WordBankClozeQuiz
        key={`${quiz.id}-${sessionSeed}`}
        quiz={quiz}
        closeQuiz={closeQuiz}
        recordQuizSubmission={recordQuizSubmission}
        setActiveTab={setActiveTab}
        onRestart={() => setSessionSeed((s) => s + 1)}
        renderRatingBar={renderRatingBar}
      />
    );
  }
  // ==========================================================
  // 題型三：單句克漏字 (四選一 Multiple Choice Cloze) — 答一題對一次答案
  // ==========================================================
  if (sessionData.type === 'multiple_choice_cloze') {
    const { questions } = sessionData;
    if (questions.length === 0) {
      return (
        <div className="fixed inset-0 z-50 bg-[#000000] flex items-center justify-center p-4">
          <div className="max-w-md w-full bg-[#000000] border border-white/10 rounded-2xl p-8 text-center space-y-4">
            <div className="w-12 h-12 rounded-2xl bg-[#FBBF24]/15 text-[#FBBF24] flex items-center justify-center mx-auto">
              <AlertTriangle className="w-6 h-6" />
            </div>
            <h3 className="text-lg font-bold text-white">目前沒有可作答的單句克漏字題目</h3>
            <p className="text-xs text-zinc-400 leading-relaxed">
              此單字集目前沒有符合條件的單句克漏字題目。請先新增題目，或切換其他測驗題型。
            </p>
            <button
              type="button"
              onClick={closeQuiz}
              className="w-full px-4 py-2.5 rounded-xl bg-[#000000] border border-white/10 text-xs font-semibold text-zinc-300 hover:text-white cursor-pointer"
            >
              關閉
            </button>
          </div>
        </div>
      );
    }
    return (
      <MultipleChoiceClozeQuiz
        key={`${(activeQuiz.setIds || [activeQuiz.setId]).join(',')}-mc-${sessionSeed}`}
        questions={questions}
        onRestart={() => setSessionSeed((s) => s + 1)}
        renderRatingBar={renderRatingBar}
      />
    );
  }

  // ==========================================================
  // 題型二：文意字彙 (首尾字母提示拼字填空) 互動與交卷邏輯
  // ==========================================================
  const { questions } = sessionData;
  return (
    <LetterHintClozeQuiz
      key={`${(activeQuiz.setIds || [activeQuiz.setId]).join(',')}-lh-${sessionSeed}`}
      questions={questions}
      onRestart={() => setSessionSeed((s) => s + 1)}
      renderRatingBar={renderRatingBar}
    />
  );
}
