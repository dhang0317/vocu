'use client';

import { wordBelongsToSet, getWordSetIds } from '@/lib/wordMembership';
import { sanitizeDefinition, sanitizeTermAndPos } from '@/lib/textUtils';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { X, Shuffle, Volume2, Play, Pause, Star } from 'lucide-react';
import { QuizItem, WordItem } from '@/types/vocu';
import { cleanSentenceTranslation } from '@/lib/textUtils';
import { ReportIssueButton } from './quiz/ReportIssueButton';
import {
  lookupEnglishDictionary,
  type DictionaryEntryResult,
} from '@/lib/dictionaryApi';
import { useVocu } from '@/context/VocuContext';

const shuffle = <T,>(arr: T[]) => [...arr].sort(() => Math.random() - 0.5);

export function FlashcardQuiz({
  setId,
  setIds,
  words,
  quizBank,
  onClose,
}: {
  setId: string;
  setIds?: string[];
  words: WordItem[];
  quizBank: QuizItem[];
  onClose: () => void;
}) {
  const { wordSets } = useVocu();
  const setTitleMap = useMemo(
    () => new Map(wordSets.map((s) => [s.id, s.title])),
    [wordSets]
  );
  const [shuffleSeed, setShuffleSeed] = useState(0);
  const [starredOnly, setStarredOnly] = useState(false);
  const [starredIds, setStarredIds] = useState<Set<string>>(() => {
    if (typeof window === 'undefined') return new Set();
    try {
      const raw = window.localStorage.getItem('vocu_flashcard_stars');
      if (!raw) return new Set();
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? new Set(parsed.map(String)) : new Set();
    } catch {
      return new Set();
    }
  });

  const toggleStar = useCallback((wordId: string) => {
    setStarredIds((prev) => {
      const next = new Set(prev);
      if (next.has(wordId)) next.delete(wordId);
      else next.add(wordId);
      try {
        window.localStorage.setItem('vocu_flashcard_stars', JSON.stringify(Array.from(next)));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);

  const baseDeck = useMemo(() => {
    const valid = words.filter((w) => w.term?.trim() && w.definition?.trim());
    const baseIds = setIds && setIds.length > 0 ? setIds : [setId];
    const targetSetIds = new Set<string>(baseIds);
    for (const s of wordSets) {
      if (s.parentId && targetSetIds.has(s.parentId)) targetSetIds.add(s.id);
    }
    const rawPool = setId === 'all' ? valid : valid.filter((w) => getWordSetIds(w).some((id) => targetSetIds.has(id)));
    const seen = new Set<string>();
    const unique = rawPool.filter((w) => {
      const key = w.term.trim().toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return shuffle(unique);
  }, [setId, setIds, words, wordSets, shuffleSeed]);

  const starredInDeckCount = useMemo(
    () => baseDeck.filter((w) => starredIds.has(w.id)).length,
    [baseDeck, starredIds]
  );

  const deck = useMemo(
    () => (starredOnly ? baseDeck.filter((w) => starredIds.has(w.id)) : baseDeck),
    [baseDeck, starredOnly, starredIds]
  );

  const [index, setIndex] = useState(0);
  const [flipped, setFlipped] = useState(false);
  const [autoPlay, setAutoPlay] = useState(false);
  const [displayMode, setDisplayMode] = useState<'en' | 'zh' | 'both'>('en');
  const [dictResult, setDictResult] = useState<DictionaryEntryResult | null>(null);
  const [dictStatus, setDictStatus] = useState<'idle' | 'loading' | 'loaded' | 'empty'>('idle');
  const [dictTerm, setDictTerm] = useState<string>('');

  const cleanFlashcardTranslation = (raw: string): string =>
    cleanSentenceTranslation(raw, { stripPrefix: true });

  // 為每個單字從「當前單字集」的題庫找出對應例句與純中文翻譯，避免跨單字集混用例句
  const exampleByWord = useMemo(() => {
    const map = new Map<string, { sentence: string; translation: string; priority: number }>();
    for (const q of quizBank) {
      if (q.type === 'word_bank_cloze') continue;
      if (setId !== 'all' && q.setId !== setId) continue;
      const targetTerm = typeof q.targetTerm === 'string' ? q.targetTerm : '';
      const baseTerm =
        q.type === 'letter_hint_cloze' && typeof q.baseTerm === 'string' ? q.baseTerm : '';
      const keys = [targetTerm, baseTerm]
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean);
      if (keys.length === 0) continue;

      const rawSentenceStr = typeof q.sentence === 'string' ? q.sentence : '';
      const rawSentence = rawSentenceStr
        .replace(/^\s*[\[【][^\]】]*文意選填[^\]】]*[\]】]\s*/u, '')
        .replace(/[a-zA-Z]*\{\{BLANK\}\}[a-zA-Z]*/g, targetTerm)
        .replace(/[a-zA-Z]*_{3,}[a-zA-Z]*/g, targetTerm)
        .replace(/\s*\(\d+\)\s*/g, ' ')
        .replace(/\s{2,}/g, ' ')
        .trim();
      if (!rawSentence) continue;

      const translation =
        typeof q.explanation === 'string' ? cleanFlashcardTranslation(q.explanation) : '';
      const priority = q.type === 'letter_hint_cloze' ? 2 : 1;

      for (const key of keys) {
        const existing = map.get(key);
        if (!existing || priority > existing.priority) {
          map.set(key, { sentence: rawSentence, translation, priority });
        }
      }
    }
    return map;
  }, [quizBank, setId]);

  const goPrev = () => {
    if (index <= 0) return;
    setFlipped(false);
    setIndex((i) => i - 1);
  };

  const goNext = () => {
    if (deck.length === 0) return;
    setFlipped(false);
    setIndex((i) => (i + 1 >= deck.length ? 0 : i + 1));
  };

  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const didSwipeRef = useRef(false);

  const autoTimerRef = useRef<number | null>(null);

  const scheduleAutoAdvance = useCallback(
    (delayMs: number) => {
      if (autoTimerRef.current !== null) {
        window.clearTimeout(autoTimerRef.current);
        autoTimerRef.current = null;
      }
      if (!autoPlay || deck.length === 0) return;
      const advance = () => {
        setFlipped(false);
        setIndex((i) => (i + 1 >= deck.length ? 0 : i + 1));
        autoTimerRef.current = window.setTimeout(advance, 1000);
      };
      autoTimerRef.current = window.setTimeout(advance, delayMs);
    },
    [autoPlay, deck.length]
  );

  const pauseAutoBriefly = useCallback(() => {
    if (!autoPlay || deck.length === 0) return;
    scheduleAutoAdvance(2000);
  }, [autoPlay, deck.length, scheduleAutoAdvance]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === ' ' || e.key === 'Enter') {
        e.preventDefault();
        pauseAutoBriefly();
        setFlipped((f) => !f);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        pauseAutoBriefly();
        setFlipped(false);
        setIndex((i) => (i > 0 ? i - 1 : i));
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        pauseAutoBriefly();
        setFlipped(false);
        setIndex((i) => (deck.length > 0 ? (i + 1 >= deck.length ? 0 : i + 1) : 0));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [deck.length, pauseAutoBriefly]);

  useEffect(() => {
    if (!autoPlay || deck.length === 0) {
      if (autoTimerRef.current !== null) {
        window.clearTimeout(autoTimerRef.current);
        autoTimerRef.current = null;
      }
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        try {
          window.speechSynthesis.cancel();
        } catch {
          // ignore
        }
      }
      return;
    }

    const current = deck[Math.min(index, deck.length - 1)];
    const { term: cleanTerm } = sanitizeTermAndPos(current?.term || '', current?.pos);
    const speakText = (cleanTerm || current?.term || '').trim();
    const fallbackMs = Math.max(2000, Math.min(5000, 1400 + speakText.length * 110));
    let cancelled = false;
    let advanced = false;

    const advanceAfterPause = (pauseMs: number) => {
      if (cancelled || advanced) return;
      advanced = true;
      if (autoTimerRef.current !== null) {
        window.clearTimeout(autoTimerRef.current);
      }
      autoTimerRef.current = window.setTimeout(() => {
        if (cancelled) return;
        setFlipped(false);
        setIndex((i) => (i + 1 >= deck.length ? 0 : i + 1));
      }, pauseMs);
    };

    // 保底計時：若瀏覽器未觸發 onend，也能依單字長度正常換頁
    autoTimerRef.current = window.setTimeout(() => {
      advanceAfterPause(400);
    }, fallbackMs);

    if (speakText && typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
        const utter = new SpeechSynthesisUtterance(speakText);
        utter.lang = 'en-US';
        utter.onend = () => advanceAfterPause(800);
        utter.onerror = () => advanceAfterPause(1200);
        window.speechSynthesis.speak(utter);
      } catch {
        advanceAfterPause(1800);
      }
    }

    return () => {
      cancelled = true;
      if (autoTimerRef.current !== null) {
        window.clearTimeout(autoTimerRef.current);
        autoTimerRef.current = null;
      }
    };
  }, [autoPlay, deck, index]);

  // 自動播放期間請求 Screen Wake Lock，盡可能保持螢幕恆亮
  useEffect(() => {
    if (!autoPlay || typeof navigator === 'undefined' || !('wakeLock' in navigator)) return;
    let sentinel: WakeLockSentinel | null = null;
    let cancelled = false;

    const requestLock = async () => {
      try {
        const nav = navigator as Navigator & {
          wakeLock?: { request: (type: 'screen') => Promise<WakeLockSentinel> };
        };
        if (!nav.wakeLock) return;
        const lock = await nav.wakeLock.request('screen');
        if (cancelled) {
          lock.release().catch(() => {});
          return;
        }
        sentinel = lock;
      } catch {
        // Ignore wake lock errors (e.g., strict OS battery saver or unsupported browser)
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        requestLock();
      }
    };

    requestLock();
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (sentinel) {
        sentinel.release().catch(() => {});
        sentinel = null;
      }
    };
  }, [autoPlay]);

  const speak = (text: string) => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = 'en-US';
      window.speechSynthesis.speak(utter);
    } catch {
      // ignore speech errors
    }
  };

  if (deck.length === 0) {
    return (
      <div className="fixed inset-0 z-50 bg-[#000000] flex items-center justify-center p-4">
        <div className="max-w-md w-full border border-white/10 rounded-2xl p-8 text-center space-y-4">
          <p className="text-base text-zinc-300">
            {starredOnly
              ? '目前還沒有標記星星的單字。'
              : '此單字集目前沒有可供練習的單字。'}
          </p>
          <div className="flex items-center justify-center gap-2">
            {starredOnly && (
              <button
                type="button"
                onClick={() => {
                  setStarredOnly(false);
                  setIndex(0);
                  setFlipped(false);
                }}
                className="px-5 py-2.5 rounded-xl border border-white/15 text-zinc-200 hover:bg-white/10 text-sm font-medium cursor-pointer"
              >
                顯示全部
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="px-5 py-2.5 rounded-xl bg-white text-[#000000] text-sm font-bold cursor-pointer"
            >
              返回
            </button>
          </div>
        </div>
      </div>
    );
  }

  const word = deck[Math.min(index, deck.length - 1)];
  const example = exampleByWord.get(word.term.trim().toLowerCase());

  return (
    <div
      onPointerDown={pauseAutoBriefly}
      onTouchStart={pauseAutoBriefly}
      onWheel={pauseAutoBriefly}
      className="fixed inset-0 z-50 bg-[#000000] overflow-y-auto pt-4 sm:pt-6 px-4 pb-10 flex flex-col"
    >
      <div className="w-full max-w-[760px] mx-auto flex-1 flex flex-col justify-between gap-5">
        {/* Top Bar */}
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs sm:text-base font-semibold text-zinc-300 whitespace-nowrap shrink-0 tabular-nums">
            {index + 1} / {deck.length}
          </span>
          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            <div className="segmented-control inline-flex items-center rounded-xl border border-white/10 bg-[#222225] p-0.5 text-xs sm:text-sm font-medium shrink-0">
              <div className="segmented-indicator rounded-lg! bg-zinc-100!" aria-hidden="true" />
              {([
                ['en', '英', '隱藏中文（點擊翻看）'],
                ['zh', '中', '隱藏英文（點擊翻看）'],
                ['both', '全', '同時顯示英文與中文'],
              ] as const).map(([key, label, title]) => (
                <button
                  key={key}
                  type="button"
                  title={title}
                  data-active={displayMode === key ? 'true' : undefined}
                  onClick={() => {
                    setDisplayMode(key);
                    setFlipped(false);
                  }}
                  className={`px-2 sm:px-2.5 py-1.5 rounded-lg transition-colors duration-200 cursor-pointer whitespace-nowrap ${
                    displayMode === key
                      ? 'text-[#000000] font-semibold'
                      : 'text-zinc-300 hover:text-white'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => {
                setStarredOnly((on) => !on);
                setIndex(0);
                setFlipped(false);
              }}
              title={starredOnly ? '切換為顯示全部單字' : '只看標記星星的單字'}
              className={`inline-flex items-center gap-1 px-2.5 sm:px-3 py-1.5 sm:py-2 rounded-xl border text-xs sm:text-sm font-medium cursor-pointer transition whitespace-nowrap shrink-0 ${
                starredOnly
                  ? 'bg-[#000000] border-amber-400 text-amber-400 font-bold'
                  : 'hover:bg-white/10 text-zinc-300 hover:text-white border-white/10'
              }`}
            >
              <Star className={`w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0 ${starredOnly ? 'fill-amber-400' : ''}`} />
              <span>{starredInDeckCount}</span>
            </button>
            <button
              type="button"
              onClick={() => setAutoPlay((on) => !on)}
              title={autoPlay ? '暫停自動換卡' : '自動換卡（約 1 秒一張）'}
              className={`inline-flex items-center gap-1 px-2.5 sm:px-3 py-1.5 sm:py-2 rounded-xl border text-xs sm:text-sm font-medium cursor-pointer transition whitespace-nowrap shrink-0 ${
                autoPlay
                  ? 'bg-white text-[#000000] border-white hover:bg-zinc-200 font-bold'
                  : 'hover:bg-white/10 text-zinc-300 hover:text-white border-white/10'
              }`}
            >
              {autoPlay ? <Pause className="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0" /> : <Play className="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0" />}
              <span>{autoPlay ? '暫停' : '自動'}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setShuffleSeed((s) => s + 1);
                setIndex(0);
                setFlipped(false);
              }}
              title="重新洗牌"
              className="inline-flex items-center gap-1 px-2.5 sm:px-3 py-1.5 sm:py-2 rounded-xl hover:bg-white/10 text-zinc-300 hover:text-white border border-white/10 text-xs sm:text-sm font-medium cursor-pointer transition whitespace-nowrap shrink-0"
            >
              <Shuffle className="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0" />
              <span className="hidden xs:inline sm:inline">洗牌</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-2 rounded-xl hover:bg-white/10 text-zinc-400 hover:text-white border border-white/10 cursor-pointer transition"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Draggable Progress Bar */}
        <div className="relative w-full h-5 flex items-center select-none touch-none">
          <div className="w-full h-1.5 rounded-full bg-white/10 overflow-hidden pointer-events-none">
            <div
              className="h-full bg-white rounded-full transition-[width] duration-75"
              style={{
                width: `${deck.length > 1 ? Math.round((index / (deck.length - 1)) * 100) : 100}%`,
              }}
            />
          </div>
          <div
            className="w-3.5 h-3.5 rounded-full bg-white shadow-md shadow-black/50 absolute top-1/2 -translate-y-1/2 -translate-x-1/2 pointer-events-none transition-[left] duration-75"
            style={{
              left: `${deck.length > 1 ? (index / (deck.length - 1)) * 100 : 100}%`,
            }}
          />
          <input
            type="range"
            min={0}
            max={Math.max(0, deck.length - 1)}
            value={index}
            aria-label="拖曳切換單字進度"
            onChange={(e) => {
              const nextIdx = Number(e.target.value);
              if (Number.isFinite(nextIdx)) {
                setIndex(nextIdx);
                setFlipped(false);
              }
            }}
            className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
          />
        </div>

        {/* Flashcard Body */}
        <div
          role="button"
          tabIndex={0}
          onTouchStart={(e) => {
            const t = e.touches[0];
            if (t) {
              touchStartRef.current = { x: t.clientX, y: t.clientY };
              didSwipeRef.current = false;
            }
          }}
          onTouchEnd={(e) => {
            const start = touchStartRef.current;
            const t = e.changedTouches[0];
            touchStartRef.current = null;
            if (!start || !t) return;
            const dx = t.clientX - start.x;
            const dy = t.clientY - start.y;
            if (Math.abs(dx) >= 50 && Math.abs(dx) > Math.abs(dy) * 1.2) {
              didSwipeRef.current = true;
              if (dx < 0) goNext();
              else goPrev();
            }
          }}
          onClick={() => {
            if (didSwipeRef.current) {
              didSwipeRef.current = false;
              return;
            }
            setFlipped((f) => !f);
          }}
          className="flex-1 min-h-[340px] sm:min-h-[400px] border border-white/15 hover:border-white/30 rounded-3xl p-6 sm:p-10 pt-16 sm:pt-24 bg-[#000000] flex flex-col items-center justify-start text-center cursor-pointer transition select-none relative"
        >
          {(setTitleMap.get(setId) || setIds?.map((id) => setTitleMap.get(id)).find(Boolean) || setTitleMap.get(getWordSetIds(word)[0] || word.setId)) && (
            <span className="absolute top-5 left-5 max-w-[calc(100%-5.5rem)] truncate px-2.5 py-1 rounded-lg bg-white/5 border border-white/10 text-xs text-zinc-400">
              {(setTitleMap.get(setId) || setIds?.map((id) => setTitleMap.get(id)).find(Boolean) || setTitleMap.get(getWordSetIds(word)[0] || word.setId))}
            </span>
          )}
          <div className="absolute bottom-4 right-4" onClick={(e) => e.stopPropagation()}>
            <ReportIssueButton
              id={`flashcard-${word.id}`}
              setId={word.setId}
              type="flashcard"
              targetTerm={word.term}
              sentence={word.definition}
            />
          </div>
          <div className="absolute top-5 right-5 flex items-center gap-2">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                toggleStar(word.id);
              }}
              title={starredIds.has(word.id) ? '取消星星標記' : '標記星星'}
              className={`p-2.5 rounded-xl border transition cursor-pointer ${
                starredIds.has(word.id)
                  ? 'border-amber-400/70 text-amber-400 bg-[#000000]'
                  : 'border-white/10 hover:border-white/30 text-zinc-400 hover:text-white'
              }`}
            >
              <Star className={`w-5 h-5 ${starredIds.has(word.id) ? 'fill-amber-400' : ''}`} />
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                speak(word.term);
              }}
              title="發音"
              className="p-2.5 rounded-xl border border-white/10 hover:border-white/30 text-zinc-400 hover:text-white transition cursor-pointer"
            >
              <Volume2 className="w-5 h-5" />
            </button>
          </div>

          {(() => {
            const { term: cleanTerm, pos: displayPos } = sanitizeTermAndPos(
              word.term || '',
              word.pos
            );

            const rawDef = sanitizeDefinition(word.definition || '');
            // 若釋義內嵌英文例句（如「不貴的 The hotel is clean... 這家飯店...」），自動拆出純釋義與例句
            const splitMatch = rawDef.match(
              /^([\s\S]+?)\s+([A-Z][a-zA-Z0-9\s,'";:\-()]+[?.!])(?:\s+([\s\S]+))?$/
            );
            const cleanDef = splitMatch ? splitMatch[1].trim() : rawDef;
            const inlineExample = splitMatch
              ? {
                  sentence: splitMatch[2].trim(),
                  translation: (splitMatch[3] || '').trim(),
                }
              : null;
            const displayExample = example || inlineExample;
            const showAnswer = displayMode === 'both' || flipped;

            const renderZhDef = (text: string, isPrimary: boolean) => {
              const parts = text.match(/^([\s\S]*?)([（(][^）)]+[）)])\s*$/);
              const mainText = (parts ? parts[1] : text).trim() || text;
              const noteText = parts ? parts[2].trim() : '';
              const len = mainText.length;
              const sizeClass = isPrimary
                ? len <= 8
                  ? 'text-3xl sm:text-4xl font-bold'
                  : len <= 16
                    ? 'text-2xl sm:text-3xl font-bold'
                    : 'text-xl sm:text-2xl font-semibold'
                : len <= 8
                  ? 'text-2xl sm:text-3xl font-bold'
                  : len <= 16
                    ? 'text-xl sm:text-2xl font-semibold'
                    : 'text-lg sm:text-xl font-medium';
              return (
                <div className="space-y-1.5">
                  <div
                    className={`${sizeClass} ${
                      isPrimary ? 'text-white' : 'text-zinc-200'
                    } leading-relaxed break-words [text-wrap:balance]`}
                  >
                    {mainText}
                  </div>
                  {noteText && (
                    <div className="text-sm sm:text-base font-normal text-zinc-400 leading-relaxed [text-wrap:balance]">
                      {noteText}
                    </div>
                  )}
                </div>
              );
            };

            return (
              <div className="space-y-5 max-w-2xl w-full">
                {/* 固定位置與大小的上方主詞 */}
                <div className="space-y-2">
                  <div className="min-h-[3.75rem] sm:min-h-[4.5rem] flex items-center justify-center">
                    {displayMode === 'zh' ? (
                      renderZhDef(cleanDef, true)
                    ) : (
                      <div
                        className={`${
                          cleanTerm.length > 18
                            ? 'text-2xl sm:text-4xl'
                            : 'text-4xl sm:text-5xl'
                        } font-bold text-white tracking-tight leading-tight break-words [text-wrap:balance]`}
                      >
                        {cleanTerm}
                      </div>
                    )}
                  </div>
                  <div className="min-h-[1.75rem] text-base sm:text-lg text-zinc-400">
                    {displayPos || '\u00A0'}
                  </div>
                </div>

                {/* 下方答案與例句區（顯示與否不影響上方主詞位置） */}
                {!showAnswer ? (
                  <div className="pt-6 text-sm sm:text-base text-zinc-500">
                    {displayMode === 'en' ? '點擊卡片顯示中文與例句' : '點擊卡片顯示英文與例句'}
                  </div>
                ) : (
                  <div className="space-y-4 pt-2">
                    {displayMode === 'zh' ? (
                      <div className="text-2xl sm:text-3xl font-bold text-zinc-200 leading-snug break-words">
                        {cleanTerm}
                      </div>
                    ) : (
                      renderZhDef(cleanDef, false)
                    )}

                    {displayExample && (
                      <div className="mt-4 pt-5 border-t border-white/10 text-left space-y-2.5">
                        <p className="text-base sm:text-lg text-zinc-100 leading-relaxed">
                          {displayExample.sentence}
                        </p>
                        {displayExample.translation && (
                          <p className="text-sm sm:text-base text-zinc-300 leading-relaxed">
                            {displayExample.translation}
                          </p>
                        )}
                      </div>
                    )}

                    {dictTerm === cleanTerm && dictStatus !== 'idle' && (
                      <div
                        onClick={(e) => e.stopPropagation()}
                        className="mt-4 pt-4 border-t border-white/10 text-left space-y-2 text-xs sm:text-sm"
                      >
                        {dictStatus === 'loading' && (
                          <div className="text-zinc-500">查詢英英字典中...</div>
                        )}
                        {dictStatus === 'empty' && (
                          <div className="text-zinc-500">查無此字的英英釋義</div>
                        )}
                        {dictStatus === 'loaded' && dictResult && (
                          <>
                            {dictResult.phonetic && (
                              <div className="text-zinc-400 text-xs">{dictResult.phonetic}</div>
                            )}
                            {dictResult.meanings.map((m, idx) => (
                              <div key={idx} className="space-y-1">
                                <span className="text-zinc-400 font-semibold text-xs mr-1.5">
                                  {m.partOfSpeech}
                                </span>
                                {m.definitions.map((d, dIdx) => (
                                  <div key={dIdx} className="text-zinc-200 leading-relaxed">
                                    • {d.definition}
                                  </div>
                                ))}
                              </div>
                            ))}
                          </>
                        )}
                      </div>
                    )}

                    {!/\s/.test(cleanTerm) && (
                      <div className="pt-2 flex justify-start">
                        <button
                          type="button"
                          onClick={async (e) => {
                            e.stopPropagation();
                            if (dictTerm === cleanTerm && dictStatus === 'loaded') {
                              setDictStatus('idle');
                              return;
                            }
                            setDictTerm(cleanTerm);
                            setDictStatus('loading');
                            const res = await lookupEnglishDictionary(cleanTerm);
                            if (res) {
                              setDictResult(res);
                              setDictStatus('loaded');
                            } else {
                              setDictResult(null);
                              setDictStatus('empty');
                            }
                          }}
                          className="px-2.5 py-1 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-[11px] font-medium text-zinc-300 transition cursor-pointer"
                        >
                          {dictTerm === cleanTerm && dictStatus === 'loaded'
                            ? '收起英英'
                            : '英英字典'}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })()}
        </div>

        {/* Bottom Control Bar: 上一張 / 顯示答案(顯示題目) / 下一張 */}
        <div className="grid grid-cols-3 gap-2.5 sm:gap-3">
          <button
            type="button"
            disabled={index === 0}
            onClick={goPrev}
            className="py-3.5 px-4 rounded-2xl bg-[#000000] border border-white/15 hover:border-white/40 text-zinc-200 hover:text-white font-bold text-sm sm:text-base transition disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
          >
            上一張
          </button>
          <button
            type="button"
            onClick={() => setFlipped((f) => !f)}
            className="py-3.5 px-4 rounded-2xl bg-white hover:bg-zinc-200 text-[#000000] font-bold text-sm sm:text-base transition cursor-pointer"
          >
            {flipped ? '顯示題目' : '顯示答案'}
          </button>
          <button
            type="button"
            onClick={goNext}
            className="py-3.5 px-4 rounded-2xl bg-[#000000] border border-white/15 hover:border-white/40 text-zinc-200 hover:text-white font-bold text-sm sm:text-base transition cursor-pointer"
          >
            下一張
          </button>
        </div>
      </div>
    </div>
  );
}
