'use client';

import { toTraditionalTW } from '@/lib/zhConvert';
import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import {
  WordSet,
  WordItem,
  PracticeLog,
  QuizItem,
  UserSettings,
  QuestionType,
  SetIconKey,
} from '@/types/vocu';
import {
  INITIAL_WORD_SETS,
  INITIAL_WORDS,
  INITIAL_PRACTICE_LOGS,
  INITIAL_QUIZ_BANK,
  INITIAL_USER_SETTINGS,
} from '@/lib/seedData';
import {
  loadWorkspaceFromFirestore,
  loadWorkspaceMetaFromFirestore,
  loadWordsFromBuckets,
  saveWorkspaceToFirestore,
  loadMcpQuizzesFromSubcollection,
  loadMcpQuizzesBySetId,
  saveMcpQuizzesToSubcollection,
  deleteMcpQuizzesFromSubcollection,
  deleteWordsWithQuizCleanup,
  deleteQuizzesBySetId,
  updateWorkspaceTransaction,
  type VocuWorkspaceDoc,
} from '@/lib/firestoreSync';
import { computeQuestionHash } from '@/lib/masking';
import { getCanonicalPhraseKeys, sanitizeDefinition } from '@/lib/textUtils';
import { getWordSetIds, wordBelongsToSet, normalizeWordPos, withWordMemberships } from '@/lib/wordMembership';

export type NavTab = 'home' | 'vocab' | 'history' | 'profile';

export interface ActiveQuizConfig {
  setId: string;
  setIds?: string[];
  questionType: QuestionType;
  questionCount?: number;
}

interface VocuContextType {
  isHydrated: boolean;
  activeTab: NavTab;
  setActiveTab: (tab: NavTab) => void;

  wordSets: WordSet[];
  words: WordItem[];
  practiceLogs: PracticeLog[];
  quizBank: QuizItem[];
  settings: UserSettings;

  recentSetId: string;
  setRecentSetId: (id: string) => void;

  activeQuiz: ActiveQuizConfig | null;
  startQuiz: (config: ActiveQuizConfig) => void;
  closeQuiz: () => void;

  // WordSet CRUD
  addWordSet: (data: { title: string; color: string; icon: SetIconKey; parentId?: string }) => WordSet;
  updateWordSet: (
    id: string,
    data: { title?: string; color?: string; icon?: SetIconKey; belowDivider?: boolean; pinned?: boolean; parentId?: string }
  ) => void;
  deleteWordSet: (id: string) => Promise<boolean>;
  splitWordSet: (setId: string, chunkSize?: number) => number;
  mergeChildSets: (parentSetId: string) => number;
  reorderWordSet: (draggedId: string, targetId: string | null, targetBelowDivider: boolean) => void;

  // WordItem CRUD & Batch Import
  addWord: (data: { setId: string; term: string; pos: string; definition: string }) => WordItem;
  updateWord: (id: string, data: { term: string; pos: string; definition: string }) => void;
  deleteWord: (id: string, setId: string) => Promise<boolean>;
  batchImportWords: (
    setId: string,
    items: Array<{ term: string; pos: string; definition: string }>
  ) => number;
  deduplicateWords: (setId?: string) => number;

  // Submit Quiz Results (writes PracticeLog & updates WordItem stats)
  recordQuizSubmission: (
    entries: Array<{
      wordId: string;
      setId: string;
      questionType: QuestionType;
      questionHash: string;
      userAnswer: string;
      isCorrect: boolean;
      sentence?: string;
      targetTerm?: string;
      correctAnswer?: string;
    }>
  ) => void;

  // MCP / Custom Quiz Ingestion
  addCustomQuizItem: (item: QuizItem) => Promise<boolean>;
  addCustomQuizItems: (items: QuizItem[]) => Promise<boolean>;

  // Settings & Data Backup
  updateSettings: (patch: Partial<UserSettings>) => void;
  exportBackupJson: () => Promise<string>;
  importBackupJson: (jsonStr: string) => Promise<{ success: boolean; message: string }>;
  resetToDemoData: () => void;
  isCloudReady: boolean;
  workspaceSyncError: string | null;
}

const STORAGE_KEYS = {
  SETS: 'vocu_word_sets_v1',
  WORDS: 'vocu_words_v1',
  LOGS: 'vocu_practice_logs_v1',
  QUIZZES: 'vocu_quiz_bank_v1',
  SETTINGS: 'vocu_user_settings_v1',
  RECENT_SET: 'vocu_recent_set_v1',
};

const VocuContext = createContext<VocuContextType | undefined>(undefined);

function readStorage<T>(key: string, fallback: T): T {
  if (typeof window === 'undefined') return fallback;
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

export function VocuProvider({ children }: { children: React.ReactNode }) {
  const [workspaceReady, setWorkspaceReady] = useState(false);
  const [workspaceWordsReady, setWorkspaceWordsReady] = useState(false);
  const [workspaceSyncError, setWorkspaceSyncError] = useState<string | null>(null);
  const [quizzesReady, setQuizzesReady] = useState(false);
  const [activeTab, setActiveTabState] = useState<NavTab>('home');

  const [wordSets, setWordSets] = useState<WordSet[]>(() =>
    readStorage(STORAGE_KEYS.SETS, INITIAL_WORD_SETS)
  );
  const [words, setWords] = useState<WordItem[]>(() =>
    readStorage(STORAGE_KEYS.WORDS, INITIAL_WORDS)
  );
  const [practiceLogs, setPracticeLogs] = useState<PracticeLog[]>(() =>
    readStorage(STORAGE_KEYS.LOGS, INITIAL_PRACTICE_LOGS)
  );
  const [quizBank, setQuizBank] = useState<QuizItem[]>(() => {
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.removeItem(STORAGE_KEYS.QUIZZES);
      } catch {
        // Ignore storage errors
      }
    }
    return [];
  });
  const [settings, setSettings] = useState<UserSettings>(() => ({
    ...INITIAL_USER_SETTINGS,
    ...readStorage(STORAGE_KEYS.SETTINGS, INITIAL_USER_SETTINGS),
  }));
  const [recentSetId, setRecentSetId] = useState<string>(() => {
    if (typeof window === 'undefined') return '';
    try {
      // RECENT_SET is stored as a raw string (unlike the JSON-serialized keys).
      return localStorage.getItem(STORAGE_KEYS.RECENT_SET) || '';
    } catch {
      return '';
    }
  });
  const [quizLoadRetryToken, setQuizLoadRetryToken] = useState(0);
  const [workspaceRetryToken, setWorkspaceRetryToken] = useState(0);
  const [workspaceLoadRetryToken, setWorkspaceLoadRetryToken] = useState(0);

  const [activeQuiz, setActiveQuiz] = useState<ActiveQuizConfig | null>(null);
  const isHydrated = true;

  // Persist lightweight state to LocalStorage (debounced 1500ms; large words array uses Firestore IndexedDB cache)
  useEffect(() => {
    if (!isHydrated) return;
    const t = setTimeout(() => {
      try {
        localStorage.setItem(STORAGE_KEYS.SETS, JSON.stringify(wordSets));
        localStorage.setItem(STORAGE_KEYS.LOGS, JSON.stringify(practiceLogs));
        localStorage.setItem(STORAGE_KEYS.SETTINGS, JSON.stringify(settings));
        localStorage.setItem(STORAGE_KEYS.RECENT_SET, recentSetId);
      } catch {}
    }, 1500);
    return () => clearTimeout(t);
  }, [wordSets, practiceLogs, settings, recentSetId, isHydrated]);

  // A persisted recent set can outlive its deletion or merge. Clear stale IDs once
  // the authoritative workspace set list has finished loading.
  // This effect synchronizes persisted selection with the authoritative remote set list.
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (!workspaceReady || !recentSetId) return;
    if (!wordSets.some((set) => set.id === recentSetId)) {
      setRecentSetId('');
    }
  }, [workspaceReady, wordSets, recentSetId]);
  /* eslint-enable react-hooks/set-state-in-effect */

  useEffect(() => {
    if (!isHydrated) return;
    const t = setTimeout(() => {
      try {
        if (words.length <= 2000) {
          localStorage.setItem(STORAGE_KEYS.WORDS, JSON.stringify(words));
        } else {
          localStorage.removeItem(STORAGE_KEYS.WORDS);
        }
      } catch {}
    }, 2000);
    return () => clearTimeout(t);
  }, [words, isHydrated]);

  // Load from Cloud Firestore once on mount (saves 90%+ network traffic vs real-time onSnapshot)
  const isRemoteUpdateRef = React.useRef(false);
  const immediateSaveRef = React.useRef(false);
  // Serialize workspace writes: an older in-flight snapshot must never finish after a newer save.
  const workspaceSaveQueueRef = React.useRef<Promise<void>>(Promise.resolve());
  // Last confirmed cloud snapshot is the baseline for safe field-level merging.
  const persistedWorkspaceRef = React.useRef<VocuWorkspaceDoc | null>(null);
  const hasMountedRef = React.useRef(false);
  // 雲端載入完成前使用者對單字集的修改（例如移到分界線下），載入後需套回，避免被雲端舊資料蓋掉而「彈回去」
  const workspaceReadyRef = React.useRef(false);
  const workspaceWordsReadyRef = React.useRef(false);
  const autoDedupRef = React.useRef(false);
  const pendingSetEditsRef = React.useRef<Record<string, Partial<WordSet>>>({});
  const pendingWordSetOrderRef = React.useRef<string[] | null>(null);

  useEffect(() => {
    let active = true;
    const p1 = loadWorkspaceMetaFromFirestore();
    p1.then((remoteMeta) => {
      workspaceReadyRef.current = true;
      setWorkspaceReady(true);
      // 讓首頁單字集與當前題庫先吃滿頻寬，300ms 後再於背景拉取 2 萬多筆單字
      setTimeout(() => {
        if (!active) return;
        loadWordsFromBuckets()
          .then((bucketWords) => {
            if (!active) return;
            if (bucketWords === null) {
              throw new Error('Firestore 未能讀取單字分桶');
            }
            const baselineWords = bucketWords.length > 0
              ? bucketWords
              : Array.isArray(remoteMeta?.words) ? remoteMeta.words : [];
            persistedWorkspaceRef.current = remoteMeta
              ? { ...remoteMeta, words: baselineWords }
              : null;
            workspaceWordsReadyRef.current = true;
            setWorkspaceWordsReady(true);
            if (bucketWords.length > 0 || Array.isArray(remoteMeta?.words)) {
              isRemoteUpdateRef.current = true;
              if (bucketWords.length > 0) {
                setWords(bucketWords);
              } else if (Array.isArray(remoteMeta?.words)) {
                // No bucket documents can mean a legacy main-document workspace.
                setWords(remoteMeta.words);
              }
              setTimeout(() => {
                isRemoteUpdateRef.current = false;
              }, 100);
            }
            // If no workspace document and no buckets exist, retain local data.
          })
          .catch((err) => {
            if (!active) return;
            workspaceWordsReadyRef.current = false;
            setWorkspaceWordsReady(false);
            const message = err instanceof Error ? err.message : String(err);
            setWorkspaceSyncError(`單字資料載入失敗；已暫停自動儲存以保護雲端資料，網路恢復後會重試：${message}`);
            console.error('Vocu 單字分桶載入失敗：', err);
          });
      }, 300);
    }, (err) => {
      if (!active) return;
      const message = err instanceof Error ? err.message : String(err);
      setWorkspaceSyncError(`雲端工作區載入失敗；已暫停自動寫入以保護雲端資料，網路恢復後會重試：${message}`);
      console.error('Vocu 初始工作區載入失敗：', err);
    });
    p1.then((remote) => {
      if (!active || !remote) return;
      isRemoteUpdateRef.current = true;
      if (Array.isArray(remote.wordSets)) {
        const pending = pendingSetEditsRef.current;
        pendingSetEditsRef.current = {};
        let mergedSets = remote.wordSets.map((s) => (pending[s.id] ? { ...s, ...pending[s.id] } : s));
        const pendingOrder = pendingWordSetOrderRef.current;
        if (pendingOrder && pendingOrder.length > 0) {
          pendingWordSetOrderRef.current = null;
          const rank = new Map(pendingOrder.map((id, idx) => [id, idx]));
          mergedSets = [...mergedSets].sort(
            (a, b) => (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER)
          );
          immediateSaveRef.current = true;
        }
        setWordSets(mergedSets);
        if (Object.keys(pending).length > 0 || (pendingOrder && pendingOrder.length > 0)) {
          // 有本機未同步的修改：不要跳過後續的雲端儲存
          setTimeout(() => setWordSets((prev) => [...prev]), 150);
        }
      }
      if (Array.isArray(remote.words) && remote.words.length > 0) setWords(remote.words);
      if (Array.isArray(remote.practiceLogs)) setPracticeLogs(remote.practiceLogs);
      if (Array.isArray(remote.quizBank)) {
        const remoteWords = Array.isArray(remote.words) ? remote.words : [];
        const wordById = new Map(remoteWords.map((w) => [w.id, w]));
        const wordByTerm = new Map(
          remoteWords.map((w) => [String(w.term || '').trim().toLowerCase(), w])
        );

        const normalizedQuizzes = remote.quizBank.map((q) => {
          const raw = q as unknown as Record<string, unknown>;
          const t = String(raw.type || '').toLowerCase();

          let sentence = String(
            raw.sentence || raw.question || raw.prompt || raw.text || ''
          );
          if (sentence && !sentence.includes('{{BLANK}}') && /_{3,}/.test(sentence)) {
            sentence = sentence.replace(
              /[a-zA-Z]*_{3,}[a-zA-Z]*(?:\s+[a-zA-Z]*_{3,}[a-zA-Z]*)*/,
              '{{BLANK}}'
            );
          }
          const targetTerm = String(
            raw.targetTerm || raw.answer || raw.word || raw.term || ''
          );
          const matchedWord =
            (raw.wordId ? wordById.get(String(raw.wordId)) : undefined) ||
            (targetTerm ? wordByTerm.get(targetTerm.trim().toLowerCase()) : undefined);

          const rawPos = String(raw.pos || matchedWord?.pos || '').trim();
          let chineseHint = String(
            raw.chineseHint || raw.meaning || raw.definition || raw.hint || raw.translation || ''
          ).trim();
          // 若 chineseHint 為空或誤填為詞性（如 "n."），自動從單字庫補回正確中文釋義
          if (
            (!chineseHint || chineseHint === rawPos || /^[a-z./]+\.?$/i.test(chineseHint)) &&
            matchedWord?.definition
          ) {
            chineseHint = matchedWord.definition;
          }

          const questionHash =
            String(raw.questionHash || '').trim() ||
            computeQuestionHash(String(raw.passage || sentence || raw.id || targetTerm));

          const resolvedWordId = String(raw.wordId || matchedWord?.id || '');

          if (t === 'word_bank_cloze' || (raw.passage && Array.isArray(raw.answers))) {
            return { ...raw, type: 'word_bank_cloze' as const, questionHash };
          }
          if (t === 'multiple_choice_cloze' || (Array.isArray(raw.options) && raw.options.length === 4)) {
            const labels: Array<'A' | 'B' | 'C' | 'D'> = ['A', 'B', 'C', 'D'];
            const rawOpts = Array.isArray(raw.options) ? raw.options : [];
            const normalizedOptions = rawOpts.slice(0, 4).map((opt, idx) => {
              if (typeof opt === 'string') {
                return { label: labels[idx], term: opt.replace(/^[A-D][\.\)]\s*/i, '').trim() };
              }
              const obj = (opt || {}) as Record<string, unknown>;
              return {
                label: (String(obj.label || obj.letter || labels[idx]).toUpperCase().slice(0, 1) ||
                  labels[idx]) as 'A' | 'B' | 'C' | 'D',
                term: String(obj.term || obj.text || obj.value || obj.word || '').trim(),
              };
            });

            let correctLabel = String(raw.correctLabel || '').toUpperCase().slice(0, 1) as
              | 'A'
              | 'B'
              | 'C'
              | 'D';
            if (!['A', 'B', 'C', 'D'].includes(correctLabel)) {
              const matched = normalizedOptions.find(
                (o) => o.term.toLowerCase() === targetTerm.trim().toLowerCase()
              );
              correctLabel = matched ? matched.label : 'A';
            }

            // 依 questionHash 確定性洗牌 4 個選項，避免正確答案永遠集中在 A
            const terms = normalizedOptions.map((o) => o.term);
            const seed = questionHash
              .split('')
              .reduce((acc, ch) => acc + ch.charCodeAt(0), 0);
            const shuffledTerms = [...terms];
            for (let i = shuffledTerms.length - 1; i > 0; i--) {
              const j = (seed + i * 7) % (i + 1);
              [shuffledTerms[i], shuffledTerms[j]] = [shuffledTerms[j], shuffledTerms[i]];
            }
            const shuffledOptions = labels.map((label, idx) => ({
              label,
              term: shuffledTerms[idx] || '',
            }));

            const targetLower = (
              targetTerm ||
              normalizedOptions.find((o) => o.label === correctLabel)?.term ||
              ''
            )
              .trim()
              .toLowerCase();
            const matchedAfterShuffle = shuffledOptions.find(
              (o) => o.term.trim().toLowerCase() === targetLower
            );
            const finalCorrectLabel = matchedAfterShuffle ? matchedAfterShuffle.label : 'A';

            const preShuffleTermByLabel = new Map(
              normalizedOptions.map((o) => [o.label, o.term])
            );
            const rawExplanation = String(raw.explanation || '');
            const syncedExplanation = rawExplanation.replace(
              /\(([A-D])\)\s*/g,
              (full, lbl: 'A' | 'B' | 'C' | 'D') => {
                const term = preShuffleTermByLabel.get(lbl);
                return term ? `${term} ` : full;
              }
            );

            return {
              ...raw,
              type: 'multiple_choice_cloze' as const,
              wordId: resolvedWordId,
              sentence,
              targetTerm,
              options: shuffledOptions,
              correctLabel: finalCorrectLabel,
              explanation: syncedExplanation,
              questionHash,
            };
          }
          return {
            ...raw,
            type: 'letter_hint_cloze' as const,
            wordId: resolvedWordId,
            sentence,
            targetTerm,
            baseTerm: String(raw.baseTerm || targetTerm),
            pos: rawPos,
            chineseHint,
            questionHash,
          };
        });
        const typedQuizzes = normalizedQuizzes as QuizItem[];
        setQuizBank((prev) => {
          const map = new Map(prev.map((q) => [q.id, q]));
          typedQuizzes.forEach((item) => map.set(item.id, item));
          return Array.from(map.values());
        });

        // 自動將主文件內的舊題庫遷移至 quizzes 子集合，釋放主文件 1MB 空間。
        // 固定使用載入這批舊題庫時的 workspace revision，避免把過期快照覆蓋到較新的 bucket。
        if (typedQuizzes.length > 0) {
          const sourceQuizSnapshots = new Map(
            remote.quizBank.map((quiz) => [quiz.id, JSON.stringify(quiz)])
          );
          saveMcpQuizzesToSubcollection(
            typedQuizzes,
            true,
            remote.updatedAt || null
          ).then(async (res) => {
            if (!res.ok) {
              console.error('Vocu 舊題庫遷移未完成，保留主文件資料供下次重試：', res.error);
              return;
            }

            // 只移除仍與本次遷移來源完全相同的題目。
            // 遷移期間新增或更新的同 ID 題目也必須保留，不能整批清空 quizBank。
            const cleanup = await updateWorkspaceTransaction((current) => {
              if (!current) return { error: '找不到工作區資料，無法完成舊題庫遷移。' };
              const currentQuizBank = Array.isArray(current.quizBank) ? current.quizBank : [];
              const remainingQuizBank = currentQuizBank.filter((quiz) => {
                const sourceSnapshot = sourceQuizSnapshots.get(quiz.id);
                return sourceSnapshot === undefined || JSON.stringify(quiz) !== sourceSnapshot;
              });
              return {
                next: {
                  ...current,
                  quizBank: remainingQuizBank,
                  updatedAt: new Date().toISOString(),
                },
                result: undefined,
              };
            });
            if (!cleanup.ok) {
              console.error('Vocu 舊題庫已寫入子集合，但主文件清理未完成，保留資料供安全重試：', cleanup.error);
            }
          }).catch((err) => {
            console.error('Vocu 舊題庫遷移發生未預期錯誤，主文件資料已保留：', err);
          });
        }
      }
      if (remote.settings) setSettings({ ...INITIAL_USER_SETTINGS, ...remote.settings });
      setTimeout(() => {
        isRemoteUpdateRef.current = false;
      }, 100);
    }, (err) => {
      if (!active) return;
      const message = err instanceof Error ? err.message : String(err);
      setWorkspaceSyncError(`雲端資料處理失敗：${message}`);
      console.error('Vocu 初始工作區資料處理失敗：', err);
    });
    return () => {
      active = false;
    };
  }, [workspaceLoadRetryToken]);

  // 切回 App 畫面時自動同步雲端（節流 5 秒），讓 MCP 新增的單字集與單字不用手動重整就能馬上看到
  const lastVisibilitySyncRef = React.useRef<number>(0);
  useEffect(() => {
    if (typeof document === 'undefined') return;
    lastVisibilitySyncRef.current = Date.now();
    let active = true;
    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      if (!workspaceReadyRef.current) return;
      const now = Date.now();
      if (now - lastVisibilitySyncRef.current < 5000) return;
      lastVisibilitySyncRef.current = now;
      loadWorkspaceFromFirestore().then((remote) => {
        if (!active || !remote) return;
        // The refresh becomes the new local diff baseline. This lets subsequent
        // local edits/deletions apply to records first discovered from another client.
        persistedWorkspaceRef.current = remote;
        isRemoteUpdateRef.current = true;
        if (Array.isArray(remote.wordSets)) setWordSets(remote.wordSets);
        if (Array.isArray(remote.words)) setWords(remote.words);
        if (Array.isArray(remote.practiceLogs)) setPracticeLogs(remote.practiceLogs);
        setTimeout(() => {
          isRemoteUpdateRef.current = false;
        }, 100);
      });
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      active = false;
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  const loadedQuizSetIdsRef = React.useRef<Set<string>>(new Set());

  // Preload quiz bank in parallel with workspace hydration so it doesn't wait
  // for an extra network round-trip after workspaceReady becomes true.
  useEffect(() => {
    void loadMcpQuizzesFromSubcollection().catch(() => {});
  }, []);

  useEffect(() => {
    if (!workspaceReady) return;
    let active = true;
    let requestSettled = false;

    const activeSetIds = new Set<string>();
    if (activeQuiz?.setId === 'all' || !activeQuiz) {
      wordSets.forEach((s) => activeSetIds.add(s.id));
    } else {
      if (activeQuiz.setId) activeSetIds.add(activeQuiz.setId);
      (activeQuiz.setIds || []).forEach((id) => activeSetIds.add(id));
    }

    // QuizModal also includes a selected set's direct child sets when building
    // a session, so load those sets' persisted quizzes before marking ready.
    const targetSets = wordSets.filter(
      (s) => activeSetIds.has(s.id) || (s.parentId ? activeSetIds.has(s.parentId) : false)
    );

    const setsToFetch = targetSets.filter((s) => !loadedQuizSetIdsRef.current.has(s.id));
    if (setsToFetch.length === 0) {
      setQuizzesReady(true);
      return;
    }

    setsToFetch.forEach((s) => loadedQuizSetIdsRef.current.add(s.id));

    const fallbackTimer = setTimeout(() => {
      if (active) setQuizzesReady(true);
    }, 2500);

    const p2 =
      setsToFetch.length > 3
        ? loadMcpQuizzesFromSubcollection()
        : Promise.all(setsToFetch.map((s) => loadMcpQuizzesBySetId(s.id))).then((groups) =>
            groups.flat()
          );
    p2.then((subItems) => {
      if (!active) return;
      if (subItems.length === 0) return;
      isRemoteUpdateRef.current = true;
      const labels: Array<'A' | 'B' | 'C' | 'D'> = ['A', 'B', 'C', 'D'];
      const normalizedSub = subItems.map((q) => {
        const raw = q as unknown as Record<string, unknown>;
        const t = String(raw.type || '').toLowerCase();
        let sentence = String(raw.sentence || raw.question || raw.prompt || raw.text || '');
        if (sentence && !sentence.includes('{{BLANK}}') && /_{3,}/.test(sentence)) {
          sentence = sentence.replace(
            /[a-zA-Z]*_{3,}[a-zA-Z]*(?:\s+[a-zA-Z]*_{3,}[a-zA-Z]*)*/,
            '{{BLANK}}'
          );
        }
        const targetTerm = String(raw.targetTerm || raw.answer || raw.word || raw.term || '');
        const questionHash =
          String(raw.questionHash || '').trim() ||
          computeQuestionHash(String(raw.passage || sentence || raw.id || targetTerm));

        if (t === 'word_bank_cloze' || (raw.passage && Array.isArray(raw.answers))) {
          const wbLetters = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'];
          const rawOpts = Array.isArray(raw.options) ? raw.options : [];
          const normalizedWbOptions = rawOpts.slice(0, 10).map((opt, idx) => {
            if (typeof opt === 'string') {
              return {
                letter: wbLetters[idx],
                wordId: `wb-${idx}`,
                term: opt.replace(/^(?:\([A-J]\)\s*|[A-J][\.\)\:]\s*|[A-J]\s+)/i, '').trim(),
                pos: '',
                definition: '',
              };
            }
            const obj = (opt || {}) as Record<string, unknown>;
            return {
              letter: String(obj.letter || obj.label || wbLetters[idx])
                .replace(/[()]/g, '')
                .toUpperCase()
                .slice(0, 1),
              wordId: String(obj.wordId || obj.word_id || `wb-${idx}`),
              term: String(obj.term || obj.word || obj.text || obj.value || '').trim(),
              pos: String(obj.pos || ''),
              definition: String(obj.definition || obj.meaning || ''),
              correctBlankIndex:
                typeof obj.correctBlankIndex === 'number' ? obj.correctBlankIndex : undefined,
            };
          });

          const rawAns = Array.isArray(raw.answers) ? raw.answers : [];
          const normalizedWbAnswers = rawAns.map((ans, idx) => {
            const obj = (ans || {}) as Record<string, unknown>;
            const blankNumber = Number(obj.blankNumber || obj.blank_index || idx + 1);
            let rawTerm = String(obj.term || obj.word || obj.text || '')
              .replace(/^(?:\([A-J]\)\s*|[A-J][\.\)\:]\s*|[A-J]\s+)/i, '')
              .trim();
            let rawLetter = String(obj.optionLetter || obj.letter || obj.answer || '')
              .replace(/[()]/g, '')
              .toUpperCase()
              .slice(0, 1);

            const explanationStr = String(obj.explanation || '');
            // Reconcile optionLetter & term against normalizedWbOptions so shuffled options never desync answer keys
            const matchedOptByTerm = rawTerm
              ? normalizedWbOptions.find(
                  (o) => o.term.toLowerCase() === rawTerm.toLowerCase()
                )
              : undefined;
            const matchedOptByBlank = normalizedWbOptions.find(
              (o) => o.correctBlankIndex === blankNumber
            );
            // If rawTerm wasn't provided, check if explanation starts with or explicitly mentions one of the option terms
            const matchedOptByExplanation =
              !matchedOptByTerm && !matchedOptByBlank && explanationStr
                ? [...normalizedWbOptions]
                    .sort((a, b) => b.term.length - a.term.length)
                    .find((o) =>
                      new RegExp(`^[^a-zA-Z]*\\b${o.term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(
                        explanationStr
                      )
                    )
                : undefined;
            const matchedOptByLetter = rawLetter
              ? normalizedWbOptions.find((o) => o.letter === rawLetter)
              : undefined;

            const canonicalOpt =
              matchedOptByTerm ||
              matchedOptByBlank ||
              matchedOptByExplanation ||
              matchedOptByLetter;

            if (canonicalOpt) {
              rawLetter = canonicalOpt.letter;
              rawTerm = canonicalOpt.term;
            }

            return {
              blankNumber,
              optionLetter: rawLetter,
              wordId: String(obj.wordId || obj.word_id || canonicalOpt?.wordId || `wb-${idx}`),
              term: rawTerm,
              explanation: String(obj.explanation || ''),
            };
          });

          return {
            ...raw,
            type: 'word_bank_cloze' as const,
            options: normalizedWbOptions,
            answers: normalizedWbAnswers,
            questionHash,
          } as QuizItem;
        }
        if (t === 'multiple_choice_cloze' || (Array.isArray(raw.options) && raw.options.length === 4)) {
          const rawOpts = Array.isArray(raw.options) ? raw.options : [];
          const normalizedOptions = rawOpts.slice(0, 4).map((opt, idx) => {
            if (typeof opt === 'string') {
              return { label: labels[idx], term: opt.replace(/^[A-D][\.\)]\s*/i, '').trim() };
            }
            const obj = (opt || {}) as Record<string, unknown>;
            return {
              label: (String(obj.label || obj.letter || labels[idx]).toUpperCase().slice(0, 1) ||
                labels[idx]) as 'A' | 'B' | 'C' | 'D',
              term: String(obj.term || obj.text || obj.value || obj.word || '').trim(),
            };
          });
          // 優先以 targetTerm 對應正確選項的 label（避免 AI 傳了洗牌後選項但 correctLabel 仍固定填 'A'）
          const matchedByTerm = targetTerm
            ? normalizedOptions.find(
                (o) => o.term.trim().toLowerCase() === targetTerm.trim().toLowerCase()
              )
            : undefined;

          let correctLabel = (
            matchedByTerm?.label ||
            String(raw.correctLabel || '').toUpperCase().slice(0, 1)
          ) as 'A' | 'B' | 'C' | 'D';
          if (!['A', 'B', 'C', 'D'].includes(correctLabel)) {
            correctLabel = 'A';
          }

          // 若洗牌順序過於固定，依 questionHash 洗牌並同步更新 correctLabel
          const terms = normalizedOptions.map((o) => o.term);
          const seed = questionHash
            .split('')
            .reduce((acc, ch) => acc + ch.charCodeAt(0), 0);
          const shuffledTerms = [...terms];
          for (let i = shuffledTerms.length - 1; i > 0; i--) {
            const j = (seed + i * 7) % (i + 1);
            [shuffledTerms[i], shuffledTerms[j]] = [shuffledTerms[j], shuffledTerms[i]];
          }
          const shuffledOptions = labels.map((label, idx) => ({
            label,
            term: shuffledTerms[idx] || '',
          }));
          const correctTermStr =
            (matchedByTerm?.term ||
              normalizedOptions.find((o) => o.label === correctLabel)?.term ||
              targetTerm)
              .trim()
              .toLowerCase();
          const finalMatched = shuffledOptions.find(
            (o) => o.term.trim().toLowerCase() === correctTermStr
          );
          const finalCorrectLabel = finalMatched ? finalMatched.label : correctLabel;

          const preShuffleTermByLabel = new Map(
            normalizedOptions.map((o) => [o.label, o.term])
          );
          const rawExplanation = String(raw.explanation || '');
          const syncedExplanation = rawExplanation.replace(
            /\(([A-D])\)\s*/g,
            (full, lbl: 'A' | 'B' | 'C' | 'D') => {
              const term = preShuffleTermByLabel.get(lbl);
              return term ? `${term} ` : full;
            }
          );

          return {
            ...raw,
            type: 'multiple_choice_cloze' as const,
            sentence,
            targetTerm: finalMatched?.term || targetTerm,
            options: shuffledOptions,
            correctLabel: finalCorrectLabel,
            explanation: syncedExplanation,
            questionHash,
          } as QuizItem;
        }
        return {
          ...raw,
          type: 'letter_hint_cloze' as const,
          sentence,
          targetTerm,
          baseTerm: String(raw.baseTerm || targetTerm),
          pos: String(raw.pos || ''),
          chineseHint: String(raw.chineseHint || raw.meaning || raw.definition || ''),
          questionHash,
        } as QuizItem;
      });
      setQuizBank((prev) => {
        const map = new Map(prev.map((q) => [q.id, q]));
        normalizedSub.forEach((item) => map.set(item.id, item));
        return Array.from(map.values());
      });
      setTimeout(() => {
        isRemoteUpdateRef.current = false;
      }, 100);
    }).catch((err) => {
      if (!active) return;
      // Do not permanently mark a set as loaded when Firestore failed.
      // A later dependency change can retry the load instead of silently
      // treating a network/permission error as an empty quiz set.
      setsToFetch.forEach((s) => loadedQuizSetIdsRef.current.delete(s.id));
      console.error('載入單字集題庫失敗，之後可重試：', err);
    }).finally(() => {
      requestSettled = true;
      clearTimeout(fallbackTimer);
      if (active) setQuizzesReady(true);
    });
    return () => {
      active = false;
      clearTimeout(fallbackTimer);
      // If this effect is cancelled while Firestore is still loading, do not
      // leave its set IDs marked as loaded; the next effect must retry them.
      if (!requestSettled) {
        setsToFetch.forEach((s) => loadedQuizSetIdsRef.current.delete(s.id));
      }
    };
  }, [workspaceReady, wordSets, recentSetId, activeQuiz, quizLoadRetryToken]);

  useEffect(() => {
    if (!hasMountedRef.current) {
      hasMountedRef.current = true;
      return;
    }
    // Do not persist local/default words until the authoritative cloud buckets have loaded.
    if (
      !workspaceReadyRef.current ||
      !workspaceWordsReady ||
      !workspaceWordsReadyRef.current ||
      isRemoteUpdateRef.current
    ) return;

    const snapshot = {
      wordSets,
      words,
      practiceLogs,
      quizBank: [],
      settings,
      updatedAt: new Date().toISOString(),
    };
    const initialDelay = immediateSaveRef.current ? 0 : 1500;
    immediateSaveRef.current = false;

    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    const retryDelays = [2000, 5000, 10000];

    const persist = async () => {
      if (!active) return;
      try {
        // Queue writes in order. If this effect becomes stale while waiting, skip its snapshot.
        const saveTask = workspaceSaveQueueRef.current
          .catch(() => undefined)
          .then(async () => {
            if (!active) return null;
            return saveWorkspaceToFirestore(snapshot, persistedWorkspaceRef.current);
          });
        workspaceSaveQueueRef.current = saveTask.then(() => undefined, () => undefined);
        const result = await saveTask;
        if (!active) return;
        if (result?.ok) {
          persistedWorkspaceRef.current = snapshot;
          setWorkspaceSyncError(null);
          return;
        }
        throw new Error(result?.error || 'Firestore save failed');
      } catch (err) {
        if (!active) return;
        const message = err instanceof Error ? err.message : String(err);
        if (attempt < retryDelays.length) {
          const delay = retryDelays[attempt++];
          setWorkspaceSyncError(`雲端同步失敗，將於 ${Math.round(delay / 1000)} 秒後自動重試：${message}`);
          timer = setTimeout(persist, delay);
        } else {
          setWorkspaceSyncError(`雲端同步仍未成功，請確認網路或 Firestore 權限：${message}`);
          console.error('Vocu 工作區雲端同步失敗，已達重試上限：', err);
        }
      }
    };

    timer = setTimeout(persist, initialDelay);
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, [wordSets, words, practiceLogs, settings, workspaceWordsReady, workspaceRetryToken]);

  // Retry the latest in-memory workspace when connectivity returns or the app becomes visible.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const retryLatestWorkspace = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      if (!workspaceReadyRef.current || !workspaceWordsReadyRef.current) {
        setWorkspaceLoadRetryToken((value) => value + 1);
        return;
      }
      setWorkspaceRetryToken((value) => value + 1);
    };
    window.addEventListener('online', retryLatestWorkspace);
    document.addEventListener('visibilitychange', retryLatestWorkspace);
    return () => {
      window.removeEventListener('online', retryLatestWorkspace);
      document.removeEventListener('visibilitychange', retryLatestWorkspace);
    };
  }, []);

  const activeTabRef = React.useRef<NavTab>(activeTab);
  useEffect(() => {
    activeTabRef.current = activeTab;
  }, [activeTab]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (!window.history.state || !window.history.state.vocu) {
      window.history.replaceState({ vocu: true, tab: activeTabRef.current, quiz: false }, '');
    }
    const handlePopState = (e: PopStateEvent) => {
      const state = e.state as { vocu?: boolean; tab?: NavTab; quiz?: boolean } | null;
      if (!state?.quiz) {
        setActiveQuiz(null);
      }
      if (state?.tab) {
        setActiveTabState(state.tab);
      }
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  const setActiveTab = useCallback((tab: NavTab) => {
    setActiveTabState(tab);
    if (typeof window !== 'undefined' && activeTabRef.current !== tab) {
      window.history.pushState({ vocu: true, tab, quiz: false }, '');
    }
  }, []);

  const startQuiz = useCallback((config: ActiveQuizConfig) => {
    // Prevent QuizModal from building a session from stale/incomplete quiz data.
    // The loader below will mark readiness again after the selected set is checked.
    setQuizzesReady(false);
    if (config.setId !== 'all') {
      setRecentSetId(config.setId);
    }
    // Re-run the loader when the user retries the same set after a failed read.
    setQuizLoadRetryToken((value) => value + 1);
    setActiveQuiz(config);
    if (typeof window !== 'undefined') {
      window.history.pushState({ vocu: true, tab: activeTabRef.current, quiz: true }, '');
    }
  }, []);

  const closeQuiz = useCallback(() => {
    setActiveQuiz(null);
    if (typeof window !== 'undefined') {
      window.history.replaceState({ vocu: true, tab: activeTabRef.current, quiz: false }, '');
    }
  }, []);

  const addWordSet = useCallback(
    (data: { title: string; color: string; icon: SetIconKey; parentId?: string }): WordSet => {
      const newSet: WordSet = {
        id: `set-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        title: data.title.trim(),
        color: data.color,
        icon: data.icon,
        createdAt: new Date().toISOString(),
        ...(data.parentId ? { parentId: data.parentId } : {}),
      };
      setWordSets((prev) => [newSet, ...prev]);
      setRecentSetId(newSet.id);
      return newSet;
    },
    []
  );

  const updateWordSet = useCallback(
    (
      id: string,
      data: { title?: string; color?: string; icon?: SetIconKey; belowDivider?: boolean; pinned?: boolean; parentId?: string }
    ) => {
      isRemoteUpdateRef.current = false;
      immediateSaveRef.current = true;
      if (!workspaceReadyRef.current) {
        const patch: Partial<WordSet> = {};
        if (data.title !== undefined) patch.title = data.title.trim();
        if (data.color !== undefined) patch.color = data.color;
        if (data.icon !== undefined) patch.icon = data.icon;
        if (data.belowDivider !== undefined) patch.belowDivider = data.belowDivider;
        if (data.pinned !== undefined) patch.pinned = data.pinned;
        if (data.parentId !== undefined) patch.parentId = data.parentId;
        pendingSetEditsRef.current[id] = { ...pendingSetEditsRef.current[id], ...patch };
      }
      setWordSets((prev) =>
        prev.map((s) =>
          s.id === id
            ? {
                ...s,
                ...(data.title !== undefined ? { title: data.title.trim() } : {}),
                ...(data.color !== undefined ? { color: data.color } : {}),
                ...(data.icon !== undefined ? { icon: data.icon } : {}),
                ...(data.belowDivider !== undefined ? { belowDivider: data.belowDivider } : {}),
                ...(data.pinned !== undefined ? { pinned: data.pinned } : {}),
                ...(data.parentId !== undefined ? { parentId: data.parentId || undefined } : {}),
              }
            : s
        )
      );
    },
    []
  );

  const deleteWordSet = useCallback(async (id: string): Promise<boolean> => {
    // Delete persisted quizzes first. If Firestore rejects the operation, keep
    // the local word set intact so the UI cannot report a false success.
    const quizDeleteRes = await deleteQuizzesBySetId(id);
    if (!quizDeleteRes.ok) {
      console.error('刪除單字集題庫失敗：', quizDeleteRes.error);
      return false;
    }

    setWordSets((prev) => {
      const remaining = prev
        .filter((s) => s.id !== id)
        .map((s) => (s.parentId === id ? { ...s, parentId: undefined } : s));
      setRecentSetId((curr) => (curr === id ? remaining[0]?.id || '' : curr));
      return remaining;
    });
    setWords((prev) => prev.flatMap((word) => {
      if (!wordBelongsToSet(word, id)) return [word];
      const remainingSetIds = getWordSetIds(word).filter((setId) => setId !== id);
      return remainingSetIds.length > 0 ? [withWordMemberships(word, remainingSetIds)] : [];
    }));
    // Keep practice logs as immutable history and as the source for question de-duplication.
    setQuizBank((prev) => prev.filter((q) => q.setId !== id));
    return true;
  }, []);

  const splitWordSet = useCallback(
    (setId: string, chunkSize = 200): number => {
      const parent = wordSets.find((s) => s.id === setId);
      if (!parent) return 0;
      const setWordsList = words.filter((w) => wordBelongsToSet(w, setId));
      const size = Math.max(10, Math.floor(chunkSize));
      if (setWordsList.length <= size) return 0;

      const existingChildren = wordSets.filter((s) => s.parentId === setId).length;
      const now = Date.now();
      const newSets: WordSet[] = [];
      const wordToNewSet = new Map<string, string>();

      for (let i = 0; i < setWordsList.length; i += size) {
        const partIdx = existingChildren + Math.floor(i / size) + 1;
        const chunk = setWordsList.slice(i, i + size);
        const childId = `set-${now}-${partIdx}`;
        newSets.push({
          id: childId,
          title: `${parent.title} ${partIdx}`,
          color: parent.color,
          icon: parent.icon,
          createdAt: new Date(now + partIdx).toISOString(),
          parentId: setId,
        });
        for (const w of chunk) wordToNewSet.set(w.id, childId);
      }

      setWordSets((prev) => [...prev, ...newSets]);
      setWords((prev) =>
        prev.map((w) => {
          const target = wordToNewSet.get(w.id);
          return target ? withWordMemberships(w, [...getWordSetIds(w).filter((id) => id !== setId), target]) : w;
        })
      );
      return newSets.length;
    },
    [wordSets, words]
  );

  const mergeChildSets = useCallback(
    (parentSetId: string): number => {
      const parent = wordSets.find((s) => s.id === parentSetId);
      if (!parent) return 0;
      const childIds = new Set(
        wordSets.filter((s) => s.parentId === parentSetId).map((s) => s.id)
      );
      if (childIds.size === 0) return 0;

      isRemoteUpdateRef.current = false;
      immediateSaveRef.current = true;
      setWordSets((prev) => prev.filter((s) => !childIds.has(s.id)));
      setWords((prev) =>
        prev.map((w) => {
          const ids = getWordSetIds(w);
          if (!ids.some((id) => childIds.has(id))) return w;
          const nextIds = Array.from(
            new Set([...ids.filter((id) => !childIds.has(id)), parentSetId])
          );
          return withWordMemberships(w, nextIds);
        })
      );
      setQuizBank((prev) =>
        prev.map((q) => (childIds.has(q.setId) ? { ...q, setId: parentSetId } : q))
      );
      setRecentSetId((prev) => (childIds.has(prev) ? parentSetId : prev));
      return childIds.size;
    },
    [wordSets]
  );

  const reorderWordSet = useCallback(
    (draggedId: string, targetId: string | null, targetBelowDivider: boolean) => {
      if (draggedId === targetId) return;
      isRemoteUpdateRef.current = false;
      immediateSaveRef.current = true;
      if (!workspaceReadyRef.current) {
        pendingSetEditsRef.current[draggedId] = {
          ...pendingSetEditsRef.current[draggedId],
          belowDivider: targetBelowDivider,
        };
      }
      setWordSets((prev) => {
        const draggedIdx = prev.findIndex((s) => s.id === draggedId);
        if (draggedIdx === -1) return prev;
        const dragged = { ...prev[draggedIdx], belowDivider: targetBelowDivider };
        const without = prev.filter((s) => s.id !== draggedId);
        if (!targetId) {
          return [...without, dragged];
        }
        const targetIdx = without.findIndex((s) => s.id === targetId);
        if (targetIdx === -1) {
          return [...without, dragged];
        }
        const insertIdx = draggedIdx < prev.findIndex((s) => s.id === targetId) ? targetIdx + 1 : targetIdx;
        const next = [...without];
        next.splice(insertIdx, 0, dragged);
        if (!workspaceReadyRef.current) {
          pendingWordSetOrderRef.current = next.map((s) => s.id);
        }
        return next;
      });
    },
    []
  );

  const addWord = useCallback(
    (data: { setId: string; term: string; pos: string; definition: string }): WordItem => {
      const term = data.term.trim();
      const pos = data.pos.trim() || 'n.';
      const keys = new Set(getCanonicalPhraseKeys(term));
      const existing = words.find((word) =>
        normalizeWordPos(word.pos) === normalizeWordPos(pos) &&
        getCanonicalPhraseKeys(word.term).some((key) => keys.has(key))
      );
      if (existing) {
        const updated = { ...existing, setIds: Array.from(new Set([...getWordSetIds(existing), data.setId])) };
        setWords((prev) => prev.map((word) => word.id === existing.id ? updated : word));
        return updated;
      }
      const newWord: WordItem = {
        id: `w-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        setId: data.setId,
        setIds: [data.setId],
        term,
        pos,
        definition: toTraditionalTW(data.definition.trim()),
        wrongCount: 0,
        consecutiveCorrect: 0,
        lastSeenAt: null,
      };
      setWords((prev) => [newWord, ...prev]);
      return newWord;
    },
    [words]
  );

  const updateWord = useCallback(
    (id: string, data: { term: string; pos: string; definition: string }) => {
      const current = words.find((word) => word.id === id);
      if (!current) return;
      const term = data.term.trim();
      const pos = data.pos.trim() || 'n.';
      const keys = new Set(getCanonicalPhraseKeys(term));
      const duplicate = words.find((word) =>
        word.id !== id &&
        normalizeWordPos(word.pos) === normalizeWordPos(pos) &&
        getCanonicalPhraseKeys(word.term).some((key) => keys.has(key))
      );
      const updated: WordItem = {
        ...current,
        term,
        pos,
        definition: toTraditionalTW(data.definition.trim()),
        ...(duplicate ? {
          setIds: Array.from(new Set([...getWordSetIds(current), ...getWordSetIds(duplicate)])),
          wrongCount: Math.max(current.wrongCount || 0, duplicate.wrongCount || 0),
          consecutiveCorrect: Math.max(current.consecutiveCorrect || 0, duplicate.consecutiveCorrect || 0),
          lastSeenAt: [current.lastSeenAt, duplicate.lastSeenAt].filter(Boolean).sort().at(-1) || null,
          definition: toTraditionalTW(data.definition.trim()) || duplicate.definition,
        } : {}),
      };
      setWords((prev) => prev.filter((word) => !duplicate || word.id !== duplicate.id)
        .map((word) => word.id === id ? updated : word));
      if (duplicate) {
        const remapQuiz = (quiz: QuizItem): QuizItem => quiz.type === 'word_bank_cloze'
          ? {
              ...quiz,
              options: (quiz.options || []).map((entry) => entry.wordId === duplicate.id ? { ...entry, wordId: id } : entry),
              answers: (quiz.answers || []).map((entry) => entry.wordId === duplicate.id ? { ...entry, wordId: id } : entry),
            }
          : ('wordId' in quiz && quiz.wordId === duplicate.id ? { ...quiz, wordId: id } : quiz);
        setPracticeLogs((prev) => prev.map((log) => log.wordId === duplicate.id ? { ...log, wordId: id } : log));
        setQuizBank((prev) => prev.map(remapQuiz));
        void loadMcpQuizzesFromSubcollection(true).then(async (persisted) => {
          const changed = persisted.filter((quiz) => quiz.type === 'word_bank_cloze'
            ? [...(quiz.options || []), ...(quiz.answers || [])].some((entry) => entry.wordId === duplicate.id)
            : ('wordId' in quiz && quiz.wordId === duplicate.id));
          if (changed.length > 0) {
            const saveRes = await saveMcpQuizzesToSubcollection(changed.map(remapQuiz));
            if (!saveRes.ok) console.error('編輯單字時合併重複記錄，題庫引用同步失敗：', saveRes.error);
          }
        }).catch((error) => console.error('編輯單字時讀取題庫引用失敗：', error));
      }
    },
    [words]
  );

  const deleteWord = useCallback(async (id: string, setId: string): Promise<boolean> => {
    const targetWord = words.find((word) => word.id === id);
    if (!targetWord || !wordBelongsToSet(targetWord, setId)) return false;
    const memberships = getWordSetIds(targetWord);

    const targetTerm = targetWord.term.trim().toLowerCase();
    const referencesTargetWord = (quiz: QuizItem): boolean => {
      if ('wordId' in quiz && quiz.wordId === id) return true;
      if (quiz.type === 'word_bank_cloze' &&
          [...(quiz.options || []), ...(quiz.answers || [])].some((reference) => reference.wordId === id)) return true;
      if (quiz.setId !== setId) return false;
      if ('targetTerm' in quiz && String(quiz.targetTerm || '').trim().toLowerCase() === targetTerm) return true;
      if (quiz.type === 'word_bank_cloze') {
        return [...(quiz.options || []), ...(quiz.answers || [])].some(
          (reference) => reference.term.trim().toLowerCase() === targetTerm
        );
      }
      return false;
    };

    if (memberships.length > 1) {
      const persistedQuizzes = await loadMcpQuizzesFromSubcollection(true);
      const relatedQuizzes = persistedQuizzes.filter((quiz) =>
        quiz.setId === setId && referencesTargetWord(quiz)
      );
      if (relatedQuizzes.length > 0) {
        const deleteRes = await deleteMcpQuizzesFromSubcollection(relatedQuizzes.map((quiz) => quiz.id));
        if (!deleteRes.ok) {
          console.error('解除單字集關聯時清理題庫失敗：', deleteRes.error);
          return false;
        }
      }
      setWords((prev) => prev.map((word) => word.id === id
        ? withWordMemberships(word, getWordSetIds(word).filter((membershipId) => membershipId !== setId))
        : word
      ));
      setQuizBank((prev) => prev.filter((quiz) => !(quiz.setId === setId && referencesTargetWord(quiz))));
      return true;
    }

    const deleteRes = await deleteWordsWithQuizCleanup({ wordIds: [id] });
    if (!deleteRes.ok) {
      console.error('刪除單字及關聯題庫失敗：', deleteRes.error);
      return false;
    }
    setWords((prev) => prev.filter((word) => word.id !== id));
    setQuizBank((prev) => prev.filter((quiz) => !referencesTargetWord(quiz)));
    return true;
  }, [words]);

  const batchImportWords = useCallback(
    (setId: string, items: Array<{ term: string; pos: string; definition: string }>): number => {
      const valid = items.filter((item) => item.term.trim() && item.definition.trim());
      if (valid.length === 0) return 0;

      const nowTs = Date.now();
      let addedCount = 0;

      setWords((prev) => {
        const next = [...prev];
        const created: WordItem[] = [];
        valid.forEach((item, idx) => {
          const cleanTerm = item.term.trim();
          const cleanPos = item.pos.trim() || 'n.';
          const keys = new Set(getCanonicalPhraseKeys(cleanTerm));
          const existingIndex = next.findIndex((word) =>
            normalizeWordPos(word.pos) === normalizeWordPos(cleanPos) &&
            getCanonicalPhraseKeys(word.term).some((key) => keys.has(key))
          );
          if (existingIndex >= 0) {
            const existing = next[existingIndex];
            const memberships = getWordSetIds(existing);
            if (!memberships.includes(setId)) {
              next[existingIndex] = { ...existing, setIds: [...memberships, setId] };
            }
            return;
          }
          const createdWord: WordItem = {
            id: `w-batch-${nowTs}-${idx}`,
            setId,
            setIds: [setId],
            term: cleanTerm,
            pos: cleanPos,
            definition: sanitizeDefinition(item.definition),
            wrongCount: 0,
            consecutiveCorrect: 0,
            lastSeenAt: null,
          };
          created.push(createdWord);
          next.push(createdWord);
        });
        addedCount = created.length;
        if (next.some((word, index) => word !== prev[index])) immediateSaveRef.current = true;
        return next;
      });

      return addedCount;
    },
    []
  );

  const deduplicateWords = useCallback(
    (_setId?: string): number => {
      const seen = new Map<string, WordItem>();
      const removeIds = new Set<string>();
      const idRemap = new Map<string, string>();
      const mergedById = new Map<string, WordItem>();
      for (const word of words) {
        const keys = getCanonicalPhraseKeys(word.term);
        if (keys.length === 0) continue;
        const posKey = normalizeWordPos(word.pos);
        const canonical = keys
          .map((key) => seen.get(`${posKey}::${key}`))
          .find((candidate) => candidate && candidate.id !== word.id);
        if (canonical) {
          const current = mergedById.get(canonical.id) || canonical;
          const memberships = Array.from(new Set([...getWordSetIds(current), ...getWordSetIds(word)]));
          mergedById.set(canonical.id, {
            ...current,
            setIds: memberships,
            definition: current.definition?.trim() ? current.definition : word.definition,
            wrongCount: Math.max(current.wrongCount || 0, word.wrongCount || 0),
            consecutiveCorrect: Math.max(current.consecutiveCorrect || 0, word.consecutiveCorrect || 0),
            lastSeenAt: [current.lastSeenAt, word.lastSeenAt].filter(Boolean).sort().at(-1) || null,
          });
          removeIds.add(word.id);
          idRemap.set(word.id, canonical.id);
          continue;
        }
        for (const key of keys) seen.set(`${posKey}::${key}`, word);
      }

      if (removeIds.size > 0) {
        const remapId = (id: string) => {
          let next = id;
          const visited = new Set<string>();
          while (idRemap.has(next) && !visited.has(next)) {
            visited.add(next);
            next = idRemap.get(next)!;
          }
          return next;
        };
        const remapQuiz = (quiz: QuizItem): QuizItem => {
          if (quiz.type === 'word_bank_cloze') {
            return {
              ...quiz,
              options: (quiz.options || []).map((entry) =>
                entry.wordId ? { ...entry, wordId: remapId(entry.wordId) } : entry
              ),
              answers: (quiz.answers || []).map((entry) =>
                entry.wordId ? { ...entry, wordId: remapId(entry.wordId) } : entry
              ),
            };
          }
          return 'wordId' in quiz && quiz.wordId
            ? { ...quiz, wordId: remapId(quiz.wordId) }
            : quiz;
        };
        setPracticeLogs((prev) => prev.map((log) => {
          const nextId = remapId(log.wordId);
          return nextId === log.wordId ? log : { ...log, wordId: nextId };
        }));
        setQuizBank((prev) => prev.map(remapQuiz));
        void loadMcpQuizzesFromSubcollection(true).then(async (persisted) => {
          const changed = persisted.filter((quiz) => {
            if (quiz.type === 'word_bank_cloze') {
              return [...(quiz.options || []), ...(quiz.answers || [])].some(
                (entry) => Boolean(entry.wordId && idRemap.has(entry.wordId))
              );
            }
            return Boolean('wordId' in quiz && quiz.wordId && idRemap.has(quiz.wordId));
          });
          if (changed.length > 0) {
            const saveRes = await saveMcpQuizzesToSubcollection(changed.map(remapQuiz));
            if (!saveRes.ok) console.error('合併重複單字後同步題庫引用失敗：', saveRes.error);
          }
        }).catch((error) => console.error('讀取題庫以更新單字引用失敗：', error));
      }

      setWords((prev) => prev.filter((word) => !removeIds.has(word.id)).map((word) => {
        const merged = mergedById.get(word.id);
        const source = merged || word;
        const definition = sanitizeDefinition(source.definition || '');
        return merged || (definition && definition !== word.definition)
          ? { ...source, ...(definition ? { definition } : {}) }
          : word;
      }));
      return removeIds.size;
    },
    [words]
  );

  useEffect(() => {
    if (!workspaceWordsReady || autoDedupRef.current) return;
    autoDedupRef.current = true;
    deduplicateWords();
  }, [workspaceWordsReady, deduplicateWords]);

  const recordQuizSubmission = useCallback(
    (
      entries: Array<{
        wordId: string;
        setId: string;
        questionType: QuestionType;
        questionHash: string;
        userAnswer: string;
        isCorrect: boolean;
        sentence?: string;
        targetTerm?: string;
        correctAnswer?: string;
      }>
    ) => {
      isRemoteUpdateRef.current = false;
      immediateSaveRef.current = true;
      const nowIso = new Date().toISOString();

      // A submission can happen several times within the same millisecond
      // (especially in feed mode). Include a per-submission unique token so
      // PracticeLog IDs never collide and overwrite one another during sync.
      const submissionId =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const newLogs: PracticeLog[] = entries.map((entry, idx) => ({
        id: `log-${submissionId}-${idx}`,
        wordId: entry.wordId,
        setId: entry.setId,
        questionType: entry.questionType,
        questionHash: entry.questionHash,
        userAnswer: entry.userAnswer,
        isCorrect: entry.isCorrect,
        answeredAt: nowIso,
        ...(entry.sentence ? { sentence: entry.sentence } : {}),
        ...(entry.targetTerm ? { targetTerm: entry.targetTerm } : {}),
        ...(entry.correctAnswer ? { correctAnswer: entry.correctAnswer } : {}),
      }));

      immediateSaveRef.current = true;
      setPracticeLogs((prev) => [...newLogs, ...prev]);

      // Preserve every attempt when a batch contains the same word more than
      // once. Collapsing to one boolean would silently discard earlier results.
      const resultsByWordId = new Map<string, boolean[]>();
      entries.forEach((entry) => {
        if (!entry.wordId) return;
        const outcomes = resultsByWordId.get(entry.wordId) || [];
        outcomes.push(entry.isCorrect);
        resultsByWordId.set(entry.wordId, outcomes);
      });

      setWords((prev) =>
        prev.map((word) => {
          const outcomes = resultsByWordId.get(word.id);
          if (!outcomes) return word;

          let wrongCount = word.wrongCount;
          let consecutiveCorrect = word.consecutiveCorrect;
          for (const isCorrect of outcomes) {
            if (isCorrect) {
              consecutiveCorrect += 1;
            } else {
              wrongCount += 1;
              consecutiveCorrect = 0;
            }
          }

          return { ...word, wrongCount, consecutiveCorrect, lastSeenAt: nowIso };
        })
      );
    },
    []
  );

  const addCustomQuizItem = useCallback(async (item: QuizItem): Promise<boolean> => {
    try {
      const result = await saveMcpQuizzesToSubcollection([item]);
      if (!result.ok) {
        console.error('新增題目儲存失敗，未更新本機題庫：', result.error);
        return false;
      }
      setQuizBank((prev) => [item, ...prev.filter((existing) => existing.id !== item.id)]);
      return true;
    } catch (err) {
      console.error('新增題目時發生未預期錯誤：', err);
      return false;
    }
  }, []);

  const addCustomQuizItems = useCallback(async (items: QuizItem[]): Promise<boolean> => {
    if (items.length === 0) return true;
    try {
      const result = await saveMcpQuizzesToSubcollection(items);
      if (!result.ok) {
        console.error('批次新增題目儲存失敗，未更新本機題庫：', result.error);
        return false;
      }
      const incomingIds = new Set(items.map((item) => item.id));
      setQuizBank((prev) => [...items, ...prev.filter((existing) => !incomingIds.has(existing.id))]);
      return true;
    } catch (err) {
      console.error('批次新增題目時發生未預期錯誤：', err);
      return false;
    }
  }, []);

  const updateSettings = useCallback((patch: Partial<UserSettings>) => {
    isRemoteUpdateRef.current = false;
    setSettings((prev) => ({
      ...prev,
      ...patch,
    }));
  }, []);

  const exportBackupJson = useCallback(async () => {
    // The in-memory quizBank is intentionally scoped to recently used sets.
    // Read the complete persisted collection so a full backup never omits
    // quizzes belonging to other word sets.
    const persistedQuizzes = await loadMcpQuizzesFromSubcollection(true);
    const allQuizzesById = new Map<string, QuizItem>();
    quizBank.forEach((q) => allQuizzesById.set(q.id, q));
    persistedQuizzes.forEach((q) => allQuizzesById.set(q.id, q));

    const payload = {
      app: 'Vocu',
      version: '1.0.0',
      exportedAt: new Date().toISOString(),
      wordSets,
      words,
      practiceLogs,
      quizBank: Array.from(allQuizzesById.values()),
      settings,
    };
    return JSON.stringify(payload, null, 2);
  }, [wordSets, words, practiceLogs, quizBank, settings]);

  const importBackupJson = useCallback(
    async (jsonStr: string): Promise<{ success: boolean; message: string }> => {
      let parsed: Record<string, unknown>;
      try {
        const parsedValue: unknown = JSON.parse(jsonStr);
        if (!parsedValue || typeof parsedValue !== 'object' || Array.isArray(parsedValue)) {
          return {
            success: false,
            message: 'JSON 格式不正確：備份內容必須是物件。',
          };
        }
        parsed = parsedValue as Record<string, unknown>;
      } catch {
        return {
          success: false,
          message: '無法解析 JSON 檔案，請確認檔案格式是否有效。',
        };
      }

      if (!Array.isArray(parsed.wordSets) || !Array.isArray(parsed.words)) {
        return {
          success: false,
          message: 'JSON 格式不正確：缺少 wordSets 或 words 欄位',
        };
      }
      const importedWordSets = parsed.wordSets as WordSet[];
      let importedWords = parsed.words as WordItem[];
      // Validate identifiers and relationships before any cloud writes. Duplicate IDs
      // can otherwise overwrite records in bucket storage without an obvious error.
      const hasUniqueStringIds = (items: unknown[]): boolean => {
        const ids = items.map((item) =>
          item && typeof item === 'object'
            ? (item as Record<string, unknown>).id
            : undefined
        );
        return ids.every((id) => typeof id === 'string' && id.trim()) &&
          new Set(ids as string[]).size === ids.length;
      };
      if (!hasUniqueStringIds(importedWordSets) || !hasUniqueStringIds(importedWords)) {
        return {
          success: false,
          message: '備份資料含有空白或重複的單字集／單字 ID，為避免覆蓋資料，已取消匯入。',
        };
      }

      const importedSetIds = new Set(
        importedWordSets.map((set) => set.id)
      );
      const invalidSet = importedWordSets.find((set: unknown) => {
        if (!set || typeof set !== 'object') return true;
        const item = set as Record<string, unknown>;
        if (typeof item.title !== 'string' || !item.title.trim()) return true;
        return item.parentId !== undefined &&
          (typeof item.parentId !== 'string' ||
            item.parentId === item.id ||
            !importedSetIds.has(item.parentId));
      });
      if (invalidSet) {
        return {
          success: false,
          message: '備份中的單字集名稱或父子單字集關係不正確，已取消匯入。',
        };
      }

      const invalidWord = importedWords.find((word: unknown) => {
        if (!word || typeof word !== 'object') return true;
        const item = word as Record<string, unknown>;
        return typeof item.setId !== 'string' ||
          !importedSetIds.has(item.setId) ||
          typeof item.term !== 'string' ||
          !item.term.trim();
      });
      if (invalidWord) {
        return {
          success: false,
          message: '備份中有單字缺少有效的單字集或字詞內容，已取消匯入。',
        };
      }

      // Normalize legacy membership data and collapse duplicate dictionary identities
      // before writing the imported workspace. Keep the first ID as the canonical ID.
      const importedWordIdRemap = new Map<string, string>();
      const uniqueImportedWords: WordItem[] = [];
      const importedIdentityMap = new Map<string, number>();
      for (const rawWord of importedWords) {
        const word: WordItem = {
          ...rawWord,
          setIds: getWordSetIds(rawWord),
          pos: String(rawWord.pos || 'n.').trim() || 'n.',
        };
        const identityKeys = getCanonicalPhraseKeys(word.term).map(
          (key) => `${normalizeWordPos(word.pos)}::${key}`
        );
        const existingIndex = identityKeys
          .map((key) => importedIdentityMap.get(key))
          .find((index) => index !== undefined);
        if (existingIndex === undefined) {
          const index = uniqueImportedWords.push(word) - 1;
          identityKeys.forEach((key) => importedIdentityMap.set(key, index));
          continue;
        }
        const existing = uniqueImportedWords[existingIndex];
        uniqueImportedWords[existingIndex] = {
          ...existing,
          setIds: Array.from(new Set([...getWordSetIds(existing), ...getWordSetIds(word)])),
          definition: existing.definition?.trim() ? existing.definition : word.definition,
          wrongCount: Math.max(existing.wrongCount || 0, word.wrongCount || 0),
          consecutiveCorrect: Math.max(existing.consecutiveCorrect || 0, word.consecutiveCorrect || 0),
          lastSeenAt: [existing.lastSeenAt, word.lastSeenAt].filter(Boolean).sort().at(-1) || null,
        };
        importedWordIdRemap.set(word.id, existing.id);
      }
      importedWords = uniqueImportedWords;

      if (parsed.quizBank !== undefined && !Array.isArray(parsed.quizBank)) {
        return {
          success: false,
          message: 'JSON 格式不正確：quizBank 必須是陣列。',
        };
      }

      let importedQuizzes: QuizItem[] | null = null;
      let existingQuizzes: QuizItem[] = [];
      if (Array.isArray(parsed.quizBank)) {
        const validQuizzes: QuizItem[] = (parsed.quizBank as unknown[]).filter(
          (q: unknown): q is QuizItem =>
            Boolean(
              q &&
              typeof q === 'object' &&
              typeof (q as Record<string, unknown>).id === 'string' &&
              String((q as Record<string, unknown>).id).trim() &&
              typeof (q as Record<string, unknown>).setId === 'string' &&
              String((q as Record<string, unknown>).setId).trim()
            )
        );
        if (validQuizzes.length !== (parsed.quizBank as unknown[]).length) {
          return {
            success: false,
            message: '備份中的題庫包含缺少 id 或 setId 的題目，為避免遺失資料，已取消匯入。',
          };
        }
        const quizIds = validQuizzes.map((q) => q.id);
        if (new Set(quizIds).size !== quizIds.length) {
          return {
            success: false,
            message: '備份題庫含有重複的題目 ID，為避免覆蓋題目，已取消匯入。',
          };
        }
        const quizOutsideImportedSets = validQuizzes.find(
          (q) => !importedSetIds.has(q.setId)
        );
        if (quizOutsideImportedSets) {
          return {
            success: false,
            message: '備份題庫包含不存在於此次備份的單字集，已取消匯入。',
          };
        }
        importedQuizzes = validQuizzes.map((quiz) => {
          if (quiz.type === 'word_bank_cloze') {
            return {
              ...quiz,
              options: (quiz.options || []).map((entry) => ({
                ...entry,
                wordId: importedWordIdRemap.get(entry.wordId) || entry.wordId,
              })),
              answers: (quiz.answers || []).map((entry) => ({
                ...entry,
                wordId: importedWordIdRemap.get(entry.wordId) || entry.wordId,
              })),
            };
          }
          return 'wordId' in quiz
            ? { ...quiz, wordId: importedWordIdRemap.get(quiz.wordId) || quiz.wordId }
            : quiz;
        });

        try {
          existingQuizzes = await loadMcpQuizzesFromSubcollection(true);
        } catch (err) {
          return {
            success: false,
            message: `無法讀取雲端題庫，尚未匯入：${err instanceof Error ? err.message : String(err)}`,
          };
        }

        const quizSaveRes = await saveMcpQuizzesToSubcollection(importedQuizzes);
        if (!quizSaveRes.ok) {
          return {
            success: false,
            message: `題庫寫入失敗，尚未完成匯入：${quizSaveRes.error || 'Firestore save failed'}`,
          };
        }
      }

      const nextPracticeLogs = (Array.isArray(parsed.practiceLogs)
        ? (parsed.practiceLogs as PracticeLog[])
        : practiceLogs).map((log) => {
          const canonicalId = importedWordIdRemap.get(log.wordId);
          return canonicalId ? { ...log, wordId: canonicalId } : log;
        });
      const importedSettings =
        parsed.settings && typeof parsed.settings === 'object' && !Array.isArray(parsed.settings)
          ? (parsed.settings as Partial<UserSettings>)
          : null;
      const nextSettings = importedSettings
        ? { ...INITIAL_USER_SETTINGS, ...importedSettings }
        : settings;
      const workspaceSaveRes = await saveWorkspaceToFirestore({
        wordSets: importedWordSets,
        words: importedWords,
        practiceLogs: nextPracticeLogs,
        quizBank: [],
        settings: nextSettings,
        updatedAt: new Date().toISOString(),
      });

      if (!workspaceSaveRes.ok) {
        if (importedQuizzes !== null) {
          const restoreRes = await saveMcpQuizzesToSubcollection(existingQuizzes);
          const oldIds = new Set(existingQuizzes.map((q) => q.id));
          const newOnlyIds = importedQuizzes.filter((q) => !oldIds.has(q.id)).map((q) => q.id);
          const cleanupRes = await deleteMcpQuizzesFromSubcollection(newOnlyIds);
          if (!restoreRes.ok || !cleanupRes.ok) {
            console.error('備份匯入失敗後回復題庫也未完全成功：', {
              restoreError: restoreRes.error,
              cleanupError: cleanupRes.error,
            });
          }
        }
        return {
          success: false,
          message: `工作區資料寫入失敗，尚未套用備份：${workspaceSaveRes.error || 'Firestore save failed'}`,
        };
      }

      // This import intentionally replaces the whole workspace; make it the new
      // baseline so the next autosave computes diffs from the imported state.
      persistedWorkspaceRef.current = {
        wordSets: importedWordSets,
        words: importedWords,
        practiceLogs: nextPracticeLogs,
        quizBank: [],
        settings: nextSettings,
        updatedAt: new Date().toISOString(),
      };

      let cleanupWarning = '';
      if (importedQuizzes !== null) {
        const importedIds = new Set(importedQuizzes.map((q) => q.id));
        const obsoleteIds = existingQuizzes
          .filter((q) => !importedIds.has(q.id))
          .map((q) => q.id);
        const cleanupRes = await deleteMcpQuizzesFromSubcollection(obsoleteIds);
        if (!cleanupRes.ok) {
          cleanupWarning = '；但舊題庫清理未完全成功，雲端可能仍保留部分舊題目';
          console.error('備份匯入後舊題庫清理失敗：', cleanupRes.error);
        }
      }

      isRemoteUpdateRef.current = true;
      immediateSaveRef.current = false;
      setWordSets(importedWordSets);
      setWords(importedWords);
      setPracticeLogs(nextPracticeLogs);
      if (importedQuizzes !== null) setQuizBank(importedQuizzes);
      if (importedSettings) setSettings(nextSettings);
      if (importedWordSets[0]?.id) setRecentSetId(importedWordSets[0].id);
      setTimeout(() => {
        isRemoteUpdateRef.current = false;
      }, 100);

      return {
        success: true,
        message: `成功匯入 ${importedWordSets.length} 個單字集、${importedWords.length} 個單字、${nextPracticeLogs.length} 筆作答記錄與 ${importedQuizzes?.length ?? quizBank.length} 題題庫${cleanupWarning}！`,
      };
    },
    [practiceLogs, settings, quizBank]
  );

  const resetToDemoData = useCallback(() => {
    setWordSets(INITIAL_WORD_SETS);
    setWords(INITIAL_WORDS);
    setPracticeLogs(INITIAL_PRACTICE_LOGS);
    setQuizBank(INITIAL_QUIZ_BANK);
    setSettings(INITIAL_USER_SETTINGS);
    setRecentSetId(INITIAL_WORD_SETS[0]?.id || '');
  }, []);

  return (
    <VocuContext.Provider
      value={{
        isHydrated,
        activeTab,
        setActiveTab,
        wordSets,
        words,
        practiceLogs,
        quizBank,
        settings,
        recentSetId,
        setRecentSetId,
        activeQuiz,
        startQuiz,
        closeQuiz,
        addWordSet,
        updateWordSet,
        deleteWordSet,
        splitWordSet,
        mergeChildSets,
        reorderWordSet,
        addWord,
        updateWord,
        deleteWord,
        batchImportWords,
        deduplicateWords,
        recordQuizSubmission,
        addCustomQuizItem,
        addCustomQuizItems,
        updateSettings,
        exportBackupJson,
        importBackupJson,
        resetToDemoData,
        isCloudReady: workspaceReady && quizzesReady,
        workspaceSyncError,
      }}
    >
      {children}
    </VocuContext.Provider>
  );
}

export function useVocu() {
  const ctx = useContext(VocuContext);
  if (!ctx) {
    throw new Error('useVocu must be used within a VocuProvider');
  }
  return ctx;
}
