'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { QuestionType, WordItem } from '@/types/vocu';
import { ReportIssueButton } from './quiz/ReportIssueButton';
import { useVocu } from '@/context/VocuContext';
import { WrongItemsModal, WrongReviewItem } from './quiz/WrongItemsModal';

type Mode = 'zh_to_en_choice' | 'en_to_zh_choice';
type Entry = {
  wordId: string;
  setId: string;
  questionType: QuestionType;
  questionHash: string;
  userAnswer: string;
  isCorrect: boolean;
};

interface Question {
  word: WordItem;
  prompt: string;
  promptSub: string;
  options: { label: string; text: string; isCorrect: boolean }[];
}

const LABELS = ['A', 'B', 'C', 'D'];
const shuffle = <T,>(arr: T[]) => {
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
};

function cleanZhDefinition(def: string, term: string): string {
  // 移除含英文或搭配詞的括號補充（如「（搭配：consolidate market share 鞏固市占率）」）
  let cleaned = def
    .replace(/[（(][^）)]*(?:搭配|例|e\.g\.|ex\.)[^）)]*[）)]/gi, '')
    .replace(/[（(][^）)]*[a-zA-Z]{2,}[^）)]*[）)]/g, '')
    .trim();
  const escaped = term.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (escaped) {
    cleaned = cleaned.replace(new RegExp(escaped, 'gi'), '___').trim();
  }
  return cleaned || def.trim();
}

function buildQuestions(mode: Mode, setId: string, words: WordItem[], childIds: Set<string> = new Set()): Question[] {
  const valid = words.filter((w) => w.term?.trim() && w.definition?.trim());
  const rawPool = setId === 'all' ? valid : valid.filter((w) => w.setId === setId || childIds.has(w.setId));
  const seenTerms = new Set<string>();
  const pool = rawPool.filter((w) => {
    const key = w.term.trim().toLowerCase();
    if (seenTerms.has(key)) return false;
    seenTerms.add(key);
    return true;
  });

  // 延遲計算顯示文字（只對實際被抽到的單字跑正則），避免每次開測驗掃描全部 19k+ 字
  const textById = new Map<string, string>();
  const getText = (w: WordItem) => {
    const cached = textById.get(w.id);
    if (cached !== undefined) return cached;
    const val =
      mode === 'zh_to_en_choice' ? w.term.trim() : cleanZhDefinition(w.definition, w.term);
    textById.set(w.id, val);
    return val;
  };
  const bySet = new Map<string, WordItem[]>();
  const bySetPos = new Map<string, WordItem[]>();
  for (const w of valid) {
    const sList = bySet.get(w.setId);
    if (sList) sList.push(w);
    else bySet.set(w.setId, [w]);

    const spKey = `${w.setId}::${w.pos || ''}`;
    const spList = bySetPos.get(spKey);
    if (spList) spList.push(w);
    else bySetPos.set(spKey, [w]);
  }

  const pickFrom = (
    bucket: WordItem[] | undefined,
    excludeId: string,
    seen: Set<string>,
    out: string[]
  ) => {
    if (!bucket || bucket.length === 0 || out.length >= 3) return;
    const attempts = Math.min(bucket.length * 2, 24);
    for (let i = 0; i < attempts && out.length < 3; i++) {
      const candidate = bucket[Math.floor(Math.random() * bucket.length)];
      if (candidate.id === excludeId) continue;
      const t = getText(candidate);
      if (!t || seen.has(t)) continue;
      seen.add(t);
      out.push(t);
    }
  };

  return shuffle(pool)
    .map((word): Question | null => {
      const correct = getText(word);
      const seen = new Set([correct]);
      const distractors: string[] = [];

      pickFrom(bySetPos.get(`${word.setId}::${word.pos || ''}`), word.id, seen, distractors);
      pickFrom(bySet.get(word.setId), word.id, seen, distractors);
      pickFrom(valid, word.id, seen, distractors);

      if (distractors.length < 3) return null;
      const options = shuffle([
        { text: correct, isCorrect: true },
        ...distractors.map((t) => ({ text: t, isCorrect: false })),
      ]).map((o, i) => ({ ...o, label: LABELS[i] }));
      return {
        word,
        prompt:
          mode === 'zh_to_en_choice'
            ? cleanZhDefinition(word.definition, word.term)
            : word.term.trim(),
        promptSub: word.pos,
        options,
      };
    })
    .filter((q): q is Question => q !== null);
}

export function TranslationChoiceQuiz({
  mode,
  setId,
  words,
  onClose,
  onRecord,
}: {
  mode: Mode;
  setId: string;
  words: WordItem[];
  onClose: () => void;
  onRecord: (entries: Entry[]) => void;
}) {
  const { wordSets } = useVocu();
  const [round, setRound] = useState(1);
  // 每輪開始時重新洗牌組題，避免作答中因單字權重更新造成題目跳動
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const questions = useMemo(() => buildQuestions(mode, setId, words, new Set(wordSets.filter((x) => x.parentId === setId).map((x) => x.id))), [mode, setId, round]);
  const [index, setIndex] = useState(0);
  const [chosen, setChosen] = useState<Record<number, string>>({});
  const [totalCorrect, setTotalCorrect] = useState(0);
  const [totalWrong, setTotalWrong] = useState(0);
  const [wrongItems, setWrongItems] = useState<WrongReviewItem[]>([]);
  const [showWrongModal, setShowWrongModal] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  if (questions.length === 0) {
    return (
      <div className="fixed inset-0 z-50 bg-[#000000] flex items-center justify-center p-4">
        <div className="max-w-md w-full border border-white/10 rounded-2xl p-8 text-center space-y-4">
          <p className="text-sm text-zinc-300">此單字集的單字數不足（至少需要 4 個不同單字）。</p>
          <button onClick={onClose} className="px-4 py-2.5 rounded-xl bg-white text-[#000000] text-xs font-bold cursor-pointer">
            返回
          </button>
        </div>
      </div>
    );
  }

  const q = questions[index];
  const picked = chosen[index];

  const clearPendingTimer = () => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const advanceFrom = (fromIndex: number) => {
    if (fromIndex + 1 >= questions.length) {
      setRound((r) => r + 1);
      setIndex(0);
      setChosen({});
    } else {
      setIndex((i) => (i === fromIndex ? fromIndex + 1 : i));
    }
  };

  const goNext = () => {
    clearPendingTimer();
    advanceFrom(index);
  };

  const select = (label: string) => {
    if (picked) return;
    const opt = q.options.find((o) => o.label === label)!;
    const currentIndex = index;
    setChosen((p) => ({ ...p, [currentIndex]: label }));
    if (opt.isCorrect) {
      setTotalCorrect((c) => c + 1);
    } else {
      setTotalWrong((w) => w + 1);
      const correctOpt = q.options.find((o) => o.isCorrect);
      setWrongItems((prev) => [
        {
          id: `${mode}-${q.word.id}-${Date.now()}`,
          prompt: q.promptSub ? `${q.prompt} (${q.promptSub})` : q.prompt,
          userAnswer: `${label}. ${opt.text}`,
          correctAnswer: correctOpt ? `${correctOpt.label}. ${correctOpt.text}` : q.word.term,
        },
        ...prev,
      ]);
    }
    onRecord([
      {
        wordId: q.word.id,
        setId: q.word.setId,
        questionType: mode,
        questionHash: `${mode}-${q.word.id}`,
        userAnswer: `${label}. ${opt.text}`,
        isCorrect: opt.isCorrect,
      },
    ]);
    clearPendingTimer();
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      advanceFrom(currentIndex);
    }, 1000);
  };

  return (
    <div
      onClick={() => {
        if (picked) goNext();
      }}
      className={`fixed inset-0 z-50 bg-[#000000] overflow-y-auto pt-3 sm:pt-5 px-4 pb-10 ${
        picked ? 'cursor-pointer' : ''
      }`}
    >
      <div className="w-full max-w-[760px] mx-auto space-y-4">
        <div className="flex items-center justify-end gap-2">
          {q && (
            <ReportIssueButton
              id={`${mode}-${q.word.id}`}
              setId={q.word.setId}
              type={mode}
              targetTerm={q.word.term}
              sentence={q.word.definition}
            />
          )}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              clearPendingTimer();
              setShowWrongModal(true);
            }}
            title="查看本次錯題"
            className="px-2.5 py-1 rounded-full text-xs font-semibold bg-[#C46D5E]/20 text-[#DF9486] hover:bg-[#C46D5E]/30 transition cursor-pointer"
          >
            ✗ {totalWrong}
          </button>
          <span className="px-2.5 py-1 rounded-full text-xs font-semibold bg-[#5F9E7F]/20 text-[#8CC4A7]">✓ {totalCorrect}</span>
          <button
            onClick={(e) => {
              e.stopPropagation();
              onClose();
            }}
            className="p-2 rounded-xl hover:bg-white/10 text-zinc-400 hover:text-white border border-white/10 cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="w-full h-2 rounded-full overflow-hidden border border-white/10">
          <div className="h-full bg-white transition-all" style={{ width: `${Math.round(((index + 1) / questions.length) * 100)}%` }} />
        </div>

        {q ? (
          <div className="border border-white/10 rounded-2xl p-6 space-y-5">
            <div className="text-center py-4">
              <div className="text-3xl sm:text-4xl font-bold text-white leading-snug">{q.prompt}</div>
              {q.promptSub && <div className="text-sm sm:text-base text-zinc-500 mt-1.5">{q.promptSub}</div>}
            </div>
            <div className="space-y-2.5">
              {q.options.map((opt) => {
                let style = 'border-white/10 text-zinc-200 hover:border-[#5F9E7F]/60 hover:bg-white/[0.03]';
                if (picked) {
                  if (opt.isCorrect) style = 'border-[#5F9E7F] text-[#5F9E7F] font-bold';
                  else if (picked === opt.label) style = 'border-[#C46D5E] text-[#C46D5E] font-bold';
                  else style = 'border-white/10 text-zinc-500';
                }
                return (
                  <button
                    key={opt.label}
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (picked) goNext();
                      else select(opt.label);
                    }}
                    className={`w-full text-left px-4 py-3.5 rounded-xl border text-lg sm:text-xl transition flex items-center gap-3 cursor-pointer ${style}`}
                  >
                    <span className="font-mono font-bold w-6 shrink-0">{opt.label}.</span>
                    <span>{opt.text}</span>
                  </button>
                );
              })}
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                disabled={!picked}
                onClick={goNext}
                className="px-6 py-2.5 rounded-xl bg-white text-[#000000] text-sm sm:text-base font-bold disabled:opacity-40 cursor-pointer"
              >
                下一題
              </button>
            </div>
          </div>
        ) : null}
      </div>
      {showWrongModal && (
        <WrongItemsModal items={wrongItems} onClose={() => setShowWrongModal(false)} />
      )}
    </div>
  );
}
