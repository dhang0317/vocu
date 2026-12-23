'use client';

import React from 'react';
import { MultipleChoiceClozeQuiz, WordItem } from '@/types/vocu';
import { cleanSentenceTranslation, sanitizeDefinition } from '@/lib/textUtils';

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

  return (
    <div
      onClick={onDismissFeed}
      className={`mt-2 p-4 [@media(max-height:800px)]:p-3 rounded-xl bg-[#222225] border border-white/10 space-y-2 ${
        isFeedMode ? 'cursor-pointer hover:border-white/25' : ''
      }`}
    >
      <div className="flex items-center justify-between gap-2 text-sm sm:text-base font-semibold">
        <div>
          {isCorrect ? (
            <span className="text-[#8CC4A7]">
              ✓ 答對！正確答案：{q.correctLabel}. {q.targetTerm}
            </span>
          ) : (
            <span className="text-[#DF9486]">
              ✗ 答錯，正確答案：{q.correctLabel}. {q.targetTerm}
            </span>
          )}
        </div>
        {showFeedDismissHint && (
          <span className="text-xs font-normal text-zinc-400">
            5 秒後收起（點擊立即下一題）
          </span>
        )}
      </div>

      <div className="space-y-2">
        {cleanedExp && (
          <p className="text-sm sm:text-base text-zinc-200 leading-relaxed">
            {cleanedExp}
          </p>
        )}
        <p className="text-xs sm:text-sm text-zinc-300 leading-relaxed">
          選項釋義：
          {optionGlosses.map((g, idx) => (
            <span
              key={g.label}
              className={g.isCorrectOpt ? 'text-[#8CC4A7] font-medium' : ''}
            >
              {idx > 0 ? '；' : ''}
              {g.label}. {g.term}
              {g.definition
                ? `（${g.pos ? `${g.pos} ` : ''}${g.definition}）`
                : ''}
            </span>
          ))}
        </p>
      </div>
    </div>
  );
}
