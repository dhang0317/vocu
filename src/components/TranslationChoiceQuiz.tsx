'use client';

import { wordBelongsToSet, getWordSetIds } from '@/lib/wordMembership';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { X, Volume2, VolumeX } from 'lucide-react';
import { QuestionType, WordItem } from '@/types/vocu';
import { ReportIssueButton } from './quiz/ReportIssueButton';
import { useVocu } from '@/context/VocuContext';
import { WrongItemsModal, WrongReviewItem } from './quiz/WrongItemsModal';
import { sanitizeDefinition, sanitizeTermAndPos } from '@/lib/textUtils';

type Mode = 'zh_to_en_choice' | 'en_to_zh_choice';
type Entry = {
  wordId: string;
  setId: string;
  questionType: QuestionType;
  questionHash: string;
  userAnswer: string;
  isCorrect: boolean;
  sentence?: string;
  targetTerm?: string;
  correctAnswer?: string;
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
  // 移除含英文或搭配詞的括號補充，並透過 sanitizeDefinition 清掉分級標籤（如初級／中級）與混入條目
  let cleaned = sanitizeDefinition(def, { stripExample: true })
    .replace(/[（(][^）)]*(?:搭配|例|e\.g\.|ex\.)[^）)]*[）)]/gi, '')
    .replace(/[（(][^）)]*[a-zA-Z]{2,}[^）)]*[）)]/g, '')
    .trim();
  const escaped = term.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (escaped) {
    cleaned = cleaned.replace(new RegExp(escaped, 'gi'), '___').trim();
  }
  return cleaned || sanitizeDefinition(def, { stripExample: true });
}

function buildQuestions(mode: Mode, setId: string, words: WordItem[], childIds: Set<string> = new Set()): Question[] {
  const valid = words.filter((w) => w.term?.trim() && w.definition?.trim());
  const rawPool = setId === 'all' ? valid : valid.filter((w) => getWordSetIds(w).some((id) => id === setId || childIds.has(id)));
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
    const cleaned = sanitizeTermAndPos(w.term, w.pos);
    const val =
      mode === 'zh_to_en_choice'
        ? cleaned.term
        : cleanZhDefinition(w.definition, cleaned.term);
    textById.set(w.id, val);
    return val;
  };
  const bySet = new Map<string, WordItem[]>();
  const bySetPos = new Map<string, WordItem[]>();
  for (const w of valid) {
    for (const membershipId of getWordSetIds(w)) {
      const sList = bySet.get(membershipId);
      if (sList) { if (!sList.some((item) => item.id === w.id)) sList.push(w); }
      else bySet.set(membershipId, [w]);

      const spKey = `${membershipId}::${w.pos || ''}`;
      const spList = bySetPos.get(spKey);
      if (spList) { if (!spList.some((item) => item.id === w.id)) spList.push(w); }
      else bySetPos.set(spKey, [w]);
    }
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
      const cleaned = sanitizeTermAndPos(word.term, word.pos);
      const correct = getText(word);
      const seen = new Set([correct]);
      const distractors: string[] = [];

      const wordSetId = getWordSetIds(word).find((membershipId) => membershipId === setId || childIds.has(membershipId)) || word.setId;
      pickFrom(bySetPos.get(`${wordSetId}::${word.pos || ''}`), word.id, seen, distractors);
      pickFrom(bySet.get(wordSetId), word.id, seen, distractors);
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
            ? cleanZhDefinition(word.definition, cleaned.term)
            : cleaned.term,
        promptSub: cleaned.pos,
        options,
      };
    })
    .filter((q): q is Question => q !== null);
}

export function TranslationChoiceQuiz({
  mode,
  setId,
  setIds,
  words,
  onClose,
  onRecord,
}: {
  mode: Mode;
  setId: string;
  setIds?: string[];
  words: WordItem[];
  onClose: () => void;
  onRecord: (entries: Entry[]) => void;
}) {
  const { wordSets } = useVocu();
  const [round, setRound] = useState(1);
  // 每輪開始時重新洗牌組題，避免作答中因單字權重更新造成題目跳動
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const questions = useMemo(() => {
    const baseIds = setIds && setIds.length > 0 ? setIds : [setId];
    const scope = new Set<string>(baseIds);
    for (const x of wordSets) {
      if (x.parentId && scope.has(x.parentId)) scope.add(x.id);
    }
    return buildQuestions(mode, setId, words, scope);
  }, [mode, setId, round]);
  const [index, setIndex] = useState(0);
  const [chosen, setChosen] = useState<Record<number, string>>({});
  const [totalCorrect, setTotalCorrect] = useState(0);
  const [totalWrong, setTotalWrong] = useState(0);
  const [autoPronounce, setAutoPronounce] = useState(false);
  const [wrongItems, setWrongItems] = useState<WrongReviewItem[]>([]);
  const [showWrongModal, setShowWrongModal] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!autoPronounce || typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    const current = questions[index];
    if (!current) return;
    try {
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(current.word.term);
      u.lang = 'en-US';
      window.speechSynthesis.speak(u);
    } catch {}
  }, [autoPronounce, index, questions]);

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
    const correctOpt = q.options.find((o) => o.isCorrect);
    const currentIndex = index;
    setChosen((p) => ({ ...p, [currentIndex]: label }));
    if (opt.isCorrect) {
      setTotalCorrect((c) => c + 1);
    } else {
      setTotalWrong((w) => w + 1);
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
        setId: setId === 'all' ? (getWordSetIds(q.word)[0] || q.word.setId) : setId,
        questionType: mode,
        questionHash: `${mode}-${q.word.id}`,
        userAnswer: `${label}. ${opt.text}`,
        isCorrect: opt.isCorrect,
        sentence: q.prompt,
        targetTerm: q.word.term,
        correctAnswer: correctOpt ? `${correctOpt.label}. ${correctOpt.text}` : q.word.term,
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
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            {q && (wordSets.find((s) => s.id === setId)?.title || wordSets.find((s) => s.id === (getWordSetIds(q.word)[0] || q.word.setId))?.title) && (
              <span className="truncate px-2.5 py-1 rounded-lg bg-white/5 border border-white/10 text-xs text-zinc-300">
                {wordSets.find((s) => s.id === setId)?.title || wordSets.find((s) => s.id === (getWordSetIds(q.word)[0] || q.word.setId))?.title}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0">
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
            className="px-2.5 py-1 rounded-full text-xs font-semibold bg-[#000000] text-[#F87171] hover:bg-white/10 transition cursor-pointer"
          >
            ✗ {totalWrong}
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setAutoPronounce((prev) => {
                const next = !prev;
                if (next && q && typeof window !== 'undefined' && 'speechSynthesis' in window) {
                  try {
                    window.speechSynthesis.cancel();
                    const u = new SpeechSynthesisUtterance(q.word.term);
                    u.lang = 'en-US';
                    window.speechSynthesis.speak(u);
                  } catch {}
                }
                return next;
              });
            }}
            title={autoPronounce ? '關閉自動發音' : '開啟自動發音'}
            className={`p-1.5 rounded-full border transition cursor-pointer ${
              autoPronounce
                ? 'bg-white text-[#000000] border-white'
                : 'bg-[#000000] text-zinc-400 border-white/10 hover:text-white'
            }`}
          >
            {autoPronounce ? <Volume2 className="w-3.5 h-3.5" /> : <VolumeX className="w-3.5 h-3.5" />}
          </button>
          <span className="px-2.5 py-1 rounded-full text-xs font-semibold bg-[#000000] text-[#34D399]">✓ {totalCorrect}</span>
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
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 sm:gap-3">
              {q.options.map((opt) => {
                let style = 'bg-white/[0.06] border-white/25 text-zinc-100 hover:bg-white/[0.12] hover:border-white/40';
                if (picked) {
                  if (opt.isCorrect) style = 'bg-[#000000] border-[#10B981]/50 text-[#34D399] font-bold';
                  else if (picked === opt.label) style = 'bg-[#000000] border-[#EF4444]/50 text-[#F87171] font-bold';
                  else style = 'bg-[#000000] border-white/10 text-zinc-400';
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
