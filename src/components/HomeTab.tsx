'use client';

import { wordBelongsToSet, getWordSetIds } from '@/lib/wordMembership';

import { toTraditionalTW } from '@/lib/zhConvert';
import React, { useState, useMemo, useEffect, useRef } from 'react';
import {
  Play,
  Sparkles,
  FileText,
  Type,
  CheckCircle2,
  AlertTriangle,
  Snowflake,
  Clock,
  ArrowRight,
  Plus,
  ListChecks,
  Upload,
  X,
  ChevronDown,
  ChevronUp,
  GripVertical,
  Layers,
  Pin,
} from 'lucide-react';
import { useVocu } from '@/context/VocuContext';
import { QuestionType } from '@/types/vocu';
import { analyzeWordPriority } from '@/lib/quizEngine';
import { buildTermSet, validateQuizAgainstTerms } from '@/lib/quizValidation';
import { parseVocabText, extractTextFromPdfFile } from '@/lib/vocabFileParser';
import { extractTextFromApkgFile } from '@/lib/apkgParser';

export function HomeTab() {
  const {
    wordSets,
    words,
    quizBank,
    practiceLogs,
    settings,
    updateSettings,
    recentSetId,
    setRecentSetId,
    startQuiz,
    isCloudReady,
    setActiveTab,
    addWordSet,
    updateWordSet,
    splitWordSet,
    mergeChildSets,
    reorderWordSet,
    batchImportWords,
    addCustomQuizItems,
    ensureWordsLoadedForSet,
  } = useVocu();

  const [selectedSetIds, setSelectedSetIds] = useState<string[]>([]);
  const toggleSetSelection = (id: string) => {
    setSelectedSetIds((prev) => {
      const exists = prev.includes(id);
      if (!exists) {
        void ensureWordsLoadedForSet(id);
        wordSets
          .filter((s) => s.parentId === id)
          .forEach((c) => void ensureWordsLoadedForSet(c.id));
      }
      const next = exists ? prev.filter((x) => x !== id) : [...prev, id];
      setRecentSetId(next[next.length - 1] || '');
      return next;
    });
  };
  const [selectedQuestionType, setSelectedQuestionType] =
    useState<QuestionType | null>(null);
  const [draggingSetId, setDraggingSetId] = useState<string | null>(null);
  const [dragOverTarget, setDragOverTarget] = useState<{
    id: string | null;
    belowDivider: boolean;
  } | null>(null);
  const [childSetModal, setChildSetModal] = useState<{
    mode: 'create' | 'split' | 'merge';
    setId: string;
    title: string;
    color: string;
    icon: (typeof wordSets)[number]['icon'];
    ownWordCount: number;
    childCount: number;
  } | null>(null);
  const [childSetInput, setChildSetInput] = useState('');
  const [isImportOpen, setIsImportOpen] = useState(false);
  const [isImportMenuOpen, setIsImportMenuOpen] = useState(false);
  const [importMode, setImportMode] = useState<'words' | 'quizzes'>('words');
  const [importTargetSetId, setImportTargetSetId] = useState<string>('');
  const [newSetName, setNewSetName] = useState('');
  const [importText, setImportText] = useState('');
  const [importFeedback, setImportFeedback] = useState<string | null>(null);
  const [importRejections, setImportRejections] = useState<string[]>([]);

  const extractJsonQuizItems = (rawText: string): Record<string, unknown>[] => {
    const trimmed = rawText.trim();
    if (!trimmed || (!trimmed.startsWith('[') && !trimmed.startsWith('{'))) return [];

    const collectFromParsed = (parsed: unknown): Record<string, unknown>[] => {
      if (Array.isArray(parsed)) {
        return parsed.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
      }
      if (parsed && typeof parsed === 'object') {
        const obj = parsed as Record<string, unknown>;
        if (Array.isArray(obj.items)) {
          return obj.items.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
        }
        if ('type' in obj || 'sentence' in obj || 'passage' in obj) {
          return [obj];
        }
      }
      return [];
    };

    try {
      return collectFromParsed(JSON.parse(trimmed));
    } catch {
      // 支援一次貼上或合併多段連續的 JSON 陣列／物件（例如 [...]\n[...]）
      const results: Record<string, unknown>[] = [];
      let depth = 0;
      let start = -1;
      let inString = false;
      let escape = false;

      for (let i = 0; i < trimmed.length; i++) {
        const ch = trimmed[i];
        if (inString) {
          if (escape) {
            escape = false;
          } else if (ch === '\\') {
            escape = true;
          } else if (ch === '"') {
            inString = false;
          }
          continue;
        }
        if (ch === '"') {
          inString = true;
          continue;
        }
        if (ch === '[' || ch === '{') {
          if (depth === 0) start = i;
          depth++;
        } else if (ch === ']' || ch === '}') {
          depth--;
          if (depth === 0 && start !== -1) {
            try {
              const chunk = JSON.parse(trimmed.slice(start, i + 1));
              results.push(...collectFromParsed(chunk));
            } catch {
              // ignore malformed chunk
            }
            start = -1;
          }
        }
      }
      return results;
    }
  };

  const handleHomeFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length === 0) return;
    setImportFeedback(`正在解析 ${files.length} 個檔案...`);
    try {
      const mergedQuizzes: Record<string, unknown>[] = [];
      const mergedTextParts: string[] = [];

      for (const file of files) {
        const isPdf = file.name.toLowerCase().endsWith('.pdf') || file.type === 'application/pdf';
        const isApkg = file.name.toLowerCase().endsWith('.apkg');
        const isJson = file.name.toLowerCase().endsWith('.json') || file.type === 'application/json';
        const extractedText = isApkg
          ? await extractTextFromApkgFile(file, (msg) => setImportFeedback(msg))
          : isPdf
            ? await extractTextFromPdfFile(file)
            : await file.text();

        if (
          importMode !== 'words' &&
          (isJson || extractedText.trim().startsWith('[') || extractedText.trim().startsWith('{'))
        ) {
          const items = extractJsonQuizItems(extractedText);
          if (items.length > 0) {
            mergedQuizzes.push(...items);
            continue;
          }
        }
        if (extractedText.trim()) {
          mergedTextParts.push(extractedText);
        }
      }

      if (mergedQuizzes.length > 0 && mergedTextParts.length === 0) {
        setImportText(JSON.stringify(mergedQuizzes, null, 2));
        setImportFeedback(
          `已從 ${files.length} 個檔案辨識出共 ${mergedQuizzes.length} 題測驗題目，請確認目標單字集後點擊「確認匯入」。`
        );
        return;
      }

      if (mergedTextParts.length > 0 && mergedQuizzes.length === 0) {
        const combinedText = mergedTextParts.join('\n');
        setImportText(combinedText);
        const preview = parseVocabText(combinedText);
        if (preview.length > 0) {
          setImportFeedback(
            `已從 ${files.length} 個檔案辨識出共 ${preview.length} 筆單字／片語，請確認後點擊「確認匯入」。`
          );
        } else {
          setImportFeedback(
            `已讀取 ${files.length} 個檔案，但未自動偵測到單字或題目格式，可手動微調後匯入。`
          );
        }
        return;
      }

      if (mergedQuizzes.length > 0 && mergedTextParts.length > 0) {
        // 同時選到題庫 JSON 與單字檔時，合併顯示並提示
        setImportText(JSON.stringify(mergedQuizzes, null, 2));
        setImportFeedback(
          `已從 ${files.length} 個檔案辨識出 ${mergedQuizzes.length} 題 JSON 題目（其餘純文字檔請切換至「匯入單字庫」分開匯入）。`
        );
        return;
      }

      setImportFeedback(`已讀取 ${files.length} 個檔案，但未偵測到有效內容。`);
    } catch (err) {
      setImportFeedback(`檔案解析失敗：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleHomeImportSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = importText.trim();
    setImportRejections([]);

    let targetId = importTargetSetId || recentSetId || wordSets[0]?.id || '';
    if (importTargetSetId === '__new__') {
      const title = newSetName.trim();
      if (!title) {
        setImportFeedback('請輸入新單字集名稱。');
        return;
      }
      const created = addWordSet({ title, color: '#FFFFFF', icon: 'book' });
      targetId = created.id;
      setRecentSetId(created.id);
    }

    // Check if input is JSON quiz items (only in quiz import mode; word mode uses parseVocabText)
    const arr = importMode === 'quizzes' ? extractJsonQuizItems(trimmed) : [];
    if (arr.length > 0) {
      const labels: Array<'A' | 'B' | 'C' | 'D'> = ['A', 'B', 'C', 'D'];
      const importedItems = arr.map((raw: Record<string, unknown>, idx: number) => {
        const inferredType =
          raw.type === 'word_bank_cloze' || (raw.passage && Array.isArray(raw.answers))
            ? 'word_bank_cloze'
            : raw.type === 'multiple_choice_cloze' || (Array.isArray(raw.options) && raw.options.length === 4)
              ? 'multiple_choice_cloze'
              : 'letter_hint_cloze';

        const baseItem: Record<string, unknown> = {
          ...raw,
          id:
            typeof raw.id === 'string' && raw.id.trim()
              ? raw.id.trim()
              : `quiz-import-${Date.now()}-${idx}`,
          setId: targetId,
          type: inferredType,
          createdAt: String(raw.createdAt || new Date().toISOString()),
          source: 'mcp_agent' as const,
        };

        if (inferredType === 'multiple_choice_cloze' && Array.isArray(raw.options)) {
          baseItem.options = raw.options.slice(0, 4).map((o: unknown, oIdx: number) =>
            typeof o === 'string' ? { label: labels[oIdx], term: o.trim() } : o
          );
        }

        if (typeof baseItem.explanation === 'string') baseItem.explanation = toTraditionalTW(baseItem.explanation);
        return baseItem as never;
      });

      // 寫入前校驗：targetTerm / 文意選填選項必須存在於目標單字集，否則拒絕寫入
      const targetTerms = buildTermSet(words.filter((w) => wordBelongsToSet(w, targetId)));
      const accepted: typeof importedItems = [];
      const rejected: string[] = [];
      importedItems.forEach((item, idx) => {
        const err = validateQuizAgainstTerms(item as unknown as Record<string, unknown>, targetTerms);
        if (err) rejected.push(`第 ${idx + 1} 題：${err}`);
        else accepted.push(item);
      });

      if (accepted.length > 0) addCustomQuizItems(accepted);

      if (rejected.length > 0) {
        setImportRejections(rejected);
        setImportFeedback(
          `匯入 ${accepted.length} 題，攔截 ${rejected.length} 題（單字不在目標單字集）。`
        );
        if (accepted.length > 0) {
          setImportText('');
          setNewSetName('');
        }
        return;
      }

      setImportRejections([]);
      setImportText('');
      setNewSetName('');
      setImportFeedback(`成功匯入 ${accepted.length} 題測驗題目！`);
      return;
    }

    const parsedItems = parseVocabText(importText);
    if (parsedItems.length === 0) {
      setImportFeedback('無法辨識出「英文單字 + 中文釋義」或「JSON 題庫」，請確認內容格式。');
      return;
    }

    const count = batchImportWords(targetId, parsedItems);
    if (count > 0) {
      setImportText('');
      setNewSetName('');
      setImportFeedback(`成功匯入 ${count} 筆單字／片語！`);
    } else {
      setImportFeedback('匯入失敗，請檢查內容格式。');
    }
  };

  // 動態問候語（早安 / 午安 / 晚安）
  const greeting = useMemo(() => {
    const hour = new Date().getHours();
    if (hour < 12) return '早安';
    if (hour < 18) return '午安';
    return '晚安';
  }, []);

  // 計算今日已完成題數
  const todayCompletedCount = useMemo(() => {
    const todayStr = new Date().toDateString();
    return practiceLogs.filter((log) => new Date(log.answeredAt).toDateString() === todayStr)
      .length;
  }, [practiceLogs]);

  const dailyGoal = settings.dailyGoal;
  const remainingCount = Math.max(0, dailyGoal - todayCompletedCount);
  const progressPercent = Math.min(100, Math.round((todayCompletedCount / dailyGoal) * 100));

  // 最近使用的單字集
  const currentSet = useMemo(() => {
    if (!recentSetId) return null;
    return wordSets.find((s) => s.id === recentSetId) || null;
  }, [wordSets, recentSetId]);

  const wordCountBySetId = useMemo(() => {
    const map = new Map<string, number>();
    for (const w of words) {
      for (const membershipId of getWordSetIds(w)) {
        map.set(membershipId, (map.get(membershipId) || 0) + 1);
      }
    }
    return map;
  }, [words]);

  const childSetsByParent = useMemo(() => {
    const map = new Map<string, (typeof wordSets)[number][]>();
    for (const s of wordSets) {
      if (!s.parentId) continue;
      const list = map.get(s.parentId);
      if (list) list.push(s);
      else map.set(s.parentId, [s]);
    }
    return map;
  }, [wordSets]);

  // Keep selection scoped to word sets that still exist (deleted/merged IDs are discarded).
  const validSelectedSetIds = useMemo(() => {
    const validIds = new Set(wordSets.map((set) => set.id));
    return selectedSetIds.filter((id) => validIds.has(id));
  }, [selectedSetIds, wordSets]);
  const hasValidSelection = validSelectedSetIds.length > 0;

  // This effect reconciles UI selection with asynchronously changing workspace data.
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (validSelectedSetIds.length !== selectedSetIds.length) {
      setSelectedSetIds(validSelectedSetIds);
    }
    if (validSelectedSetIds.length === 0 && selectedQuestionType !== null) {
      setSelectedQuestionType(null);
    }
  }, [validSelectedSetIds, selectedSetIds.length, selectedQuestionType]);

  /* eslint-enable react-hooks/set-state-in-effect */

  if (wordSets.length === 0) {
    return (
      <div className="bg-[#000000] border border-white/10 rounded-2xl p-10 text-center max-w-xl mx-auto my-12">
        <div className="w-14 h-14 rounded-2xl bg-white/10 text-zinc-300 flex items-center justify-center mx-auto mb-4">
          <Plus className="w-7 h-7" />
        </div>
        <h2 className="text-xl font-bold text-white mb-2">尚無任何單字集</h2>
        <p className="text-sm text-zinc-400 mb-6">
          先建立你的第一個單字集，或由 AI 助理透過 MCP 匯入題庫即可開始每日練習。
        </p>
        <button
          onClick={() => setActiveTab('vocab')}
          className="inline-flex items-center gap-2 px-6 py-3 rounded-xl bg-white text-[#000000] font-semibold text-sm hover:brightness-105 transition cursor-pointer"
        >
          <span>前往新增單字集</span>
          <ArrowRight className="w-4 h-4" />
        </button>
      </div>
    );
  }

  return (
    <div className="h-full min-h-0 flex flex-col">
      {/* 3. 快速開始區 */}
      <section className="flex-1 min-h-0 flex flex-col justify-between gap-2 sm:gap-2.5 bg-[#000000] sm:border border-white/10 sm:rounded-2xl sm:p-3">
        <div className="flex items-center justify-between shrink-0 relative">
          <span className="text-xs font-medium text-zinc-400">
            單字集 · {wordSets.filter((s) => !s.parentId).length}
          </span>
        </div>

        {/* 單字集選擇卡片：分界線之上（最新 / 置頂）與分界線之下 */}
        {(() => {
          const sortPinned = (list: typeof wordSets) => [...list].sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)));
          const aboveSets = sortPinned(wordSets.filter((s) => !s.parentId && !s.belowDivider));
          const belowSets = sortPinned(wordSets.filter((s) => !s.parentId && Boolean(s.belowDivider)));

          const handleDragPointerMove = (e: React.PointerEvent) => {
            if (!draggingSetId) return;
            // 靠近列表上下邊緣時自動捲動，方便跨分界線拖曳
            const scrollEl = (e.currentTarget as HTMLElement).closest('.overflow-y-auto') as HTMLElement | null;
            if (scrollEl) {
              const rect = scrollEl.getBoundingClientRect();
              const edge = 48;
              if (e.clientY < rect.top + edge) scrollEl.scrollTop -= 10;
              else if (e.clientY > rect.bottom - edge) scrollEl.scrollTop += 10;
            }
            const el = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
            const cardEl = el?.closest('[data-set-card-id]') as HTMLElement | null;
            if (cardEl) {
              const targetId = cardEl.dataset.setCardId || null;
              const targetBelow = cardEl.dataset.setCardBelow === 'true';
              if (targetId && targetId !== draggingSetId) {
                if (dragOverTarget?.id !== targetId || dragOverTarget?.belowDivider !== targetBelow) {
                  setDragOverTarget({ id: targetId, belowDivider: targetBelow });
                }
                return;
              }
            }
            const zoneEl = el?.closest('[data-set-zone]') as HTMLElement | null;
            if (zoneEl) {
              const targetBelow = zoneEl.dataset.setZone === 'below';
              if (dragOverTarget?.id !== null || dragOverTarget?.belowDivider !== targetBelow) {
                setDragOverTarget({ id: null, belowDivider: targetBelow });
              }
              return;
            }
            if (dragOverTarget !== null) setDragOverTarget(null);
          };

          const handleDragPointerEnd = () => {
            if (draggingSetId && dragOverTarget) {
              reorderWordSet(draggingSetId, dragOverTarget.id, dragOverTarget.belowDivider);
            }
            setDraggingSetId(null);
            setDragOverTarget(null);
          };

          const renderSetCard = (set: (typeof wordSets)[number], isBelow: boolean) => {
            const isSelected = validSelectedSetIds.includes(set.id);
            const isDragging = draggingSetId === set.id;
            const isDragOver = dragOverTarget?.id === set.id;
            const childSets = childSetsByParent.get(set.id) || [];
            const ownWordCount = wordCountBySetId.get(set.id) || 0;
            let totalWordCount = ownWordCount;
            for (const c of childSets) {
              totalWordCount += wordCountBySetId.get(c.id) || 0;
            }
            const hasSelectedChild = childSets.some((c) => validSelectedSetIds.includes(c.id));
            const isExpanded = isSelected || hasSelectedChild;

            return (
              <div
                key={set.id}
                data-set-card-id={set.id}
                data-set-card-below={String(isBelow)}
                onClick={() => {
                  if (!draggingSetId) toggleSetSelection(set.id);
                }}
                className={`text-left p-2.5 sm:p-3 rounded-xl border transition-all duration-150 cursor-pointer relative select-none ${
                  isDragging
                    ? 'opacity-50 scale-[0.98] border-dashed border-white/60 bg-[#000000] z-20'
                    : isDragOver
                      ? 'bg-white/[0.1] border-white ring-2 ring-white/40 scale-[1.01]'
                      : isSelected
                        ? 'bg-[#000000] border-2 border-white ring-1 ring-white/30'
                        : hasSelectedChild
                          ? 'bg-[#000000] border-white/40'
                          : 'bg-[#000000]/60 border-white/10 hover:border-white/25'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-bold text-white line-clamp-1 min-w-0 flex-1">
                    {set.title}
                  </h3>
                  <div className="flex items-center gap-0.5 shrink-0">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        updateWordSet(set.id, { pinned: !set.pinned });
                      }}
                      title={set.pinned ? '取消釘選' : '釘選置頂'}
                      aria-label={set.pinned ? '取消釘選' : '釘選置頂'}
                      className={`p-1 rounded-md border transition cursor-pointer ${
                        set.pinned
                          ? 'bg-white text-[#000000] border-white'
                          : 'border-white/15 text-zinc-400 hover:text-white hover:border-white/40 hover:bg-white/10'
                      }`}
                    >
                      <Pin className={`w-3.5 h-3.5 ${set.pinned ? 'fill-current' : ''}`} />
                    </button>
                    <button
                      type="button"
                      onClick={(e) => e.stopPropagation()}
                      onPointerDown={(e) => {
                        e.stopPropagation();
                        e.currentTarget.setPointerCapture(e.pointerId);
                        setDraggingSetId(set.id);
                        setDragOverTarget(null);
                      }}
                      onPointerMove={handleDragPointerMove}
                      onPointerUp={handleDragPointerEnd}
                      onPointerCancel={handleDragPointerEnd}
                      title="按住拖曳調整順序"
                      aria-label="按住拖曳調整順序"
                      className="p-1 rounded-md text-zinc-500 hover:text-white hover:bg-white/10 transition cursor-grab active:cursor-grabbing touch-none"
                    >
                      <GripVertical className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        updateWordSet(set.id, { belowDivider: !isBelow });
                      }}
                      title={isBelow ? '移至分界線之上' : '移至分界線之下'}
                      className="p-1 rounded-md text-zinc-500 hover:text-white hover:bg-white/10 transition cursor-pointer"
                    >
                      {isBelow ? (
                        <ChevronUp className="w-3.5 h-3.5" />
                      ) : (
                        <ChevronDown className="w-3.5 h-3.5" />
                      )}
                    </button>
                  </div>
                </div>
                <div className="flex items-center justify-between gap-2 mt-1.5 text-xs text-zinc-400">
                  <span className="truncate">
                    {totalWordCount} 個字詞
                    {childSets.length > 0 ? `・${childSets.length} 個子集` : ''}
                  </span>
                  {isSelected && (
                    <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-white/15 text-white whitespace-nowrap shrink-0">
                      選中
                    </span>
                  )}
                </div>
                {isExpanded && (
                  <div className="mt-2.5 pt-2.5 border-t border-white/10 space-y-2">
                    {childSets.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 max-h-36 overflow-y-auto pr-0.5">
                        {childSets.map((child) => {
                          const childSelected = currentSet?.id === child.id;
                          const childCount = wordCountBySetId.get(child.id) || 0;
                          return (
                            <button
                              key={child.id}
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setRecentSetId(child.id);
                              }}
                              className={`px-2 py-1 rounded-lg border text-[11px] transition cursor-pointer whitespace-nowrap ${
                                childSelected
                                  ? 'bg-white text-[#000000] border-white font-semibold'
                                  : 'bg-[#000000] text-zinc-200 border-white/10 hover:border-white/30'
                              }`}
                            >
                              {child.title}
                              <span className={childSelected ? 'text-[#000000]/60 ml-1' : 'text-zinc-500 ml-1'}>
                                {childCount}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setChildSetInput('');
                          setChildSetModal({
                            mode: 'create',
                            setId: set.id,
                            title: set.title,
                            color: set.color,
                            icon: set.icon,
                            ownWordCount,
                            childCount: childSets.length,
                          });
                        }}
                        className="px-2 py-1 rounded-lg bg-[#000000] border border-white/15 hover:border-white/40 text-[11px] text-zinc-200 cursor-pointer whitespace-nowrap"
                      >
                        + 子集
                      </button>
                      {ownWordCount > 20 && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setChildSetInput('200');
                            setChildSetModal({
                              mode: 'split',
                              setId: set.id,
                              title: set.title,
                              color: set.color,
                              icon: set.icon,
                              ownWordCount,
                              childCount: childSets.length,
                            });
                          }}
                          className="px-2 py-1 rounded-lg bg-[#000000] border border-white/15 hover:border-white/40 text-[11px] text-zinc-200 cursor-pointer whitespace-nowrap"
                        >
                          自動拆分
                        </button>
                      )}
                      {childSets.length > 0 && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setChildSetModal({
                              mode: 'merge',
                              setId: set.id,
                              title: set.title,
                              color: set.color,
                              icon: set.icon,
                              ownWordCount,
                              childCount: childSets.length,
                            });
                          }}
                          className="px-2 py-1 rounded-lg bg-[#000000] border border-white/15 hover:border-white/40 text-[11px] text-zinc-200 cursor-pointer whitespace-nowrap"
                        >
                          合併子集
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          };

          return (
            <div
              className={`space-y-3 sm:space-y-4 flex-1 min-h-[140px] pr-1 pb-6 ${
                draggingSetId ? 'overflow-hidden touch-none' : 'overflow-y-auto'
              }`}
            >
              {aboveSets.length > 0 ? (
                <div
                  data-set-zone="above"
                  className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2"
                >
                  {aboveSets.map((set) => renderSetCard(set, false))}
                </div>
              ) : (
                <div
                  data-set-zone="above"
                  className={`text-center py-4 rounded-2xl border border-dashed text-xs transition ${
                    dragOverTarget && dragOverTarget.id === null && !dragOverTarget.belowDivider
                      ? 'border-white text-white bg-[#000000]'
                      : 'border-white/10 text-zinc-500'
                  }`}
                >
                  分界線之上目前沒有單字集（可拖曳卡片至此，或點卡片右上角 ↑）
                </div>
              )}

              {belowSets.length > 0 && (() => {
                const isBelowHidden = Boolean(settings.hideBelowDivider);
                return (
                  <>
                    <div className="flex items-center gap-3 mt-5 mb-2 py-2 border-y border-white/10">
                      <div className="h-0.5 flex-1 rounded-full bg-gradient-to-r from-transparent via-white/60 to-white/80" />
                      <button
                        id="toggle-below-divider-btn"
                        type="button"
                        onClick={() => updateSettings({ hideBelowDivider: !isBelowHidden })}
                        className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-full border-2 border-white/60 bg-white/10 hover:bg-white hover:text-black hover:border-white text-xs font-bold text-white tracking-wider transition cursor-pointer shadow-[0_0_12px_rgba(255,255,255,0.15)]"
                      >
                        {isBelowHidden ? (
                          <ChevronDown className="w-4 h-4" />
                        ) : (
                          <ChevronUp className="w-4 h-4" />
                        )}
                        <span>
                          {isBelowHidden
                            ? `展開收納單字集（${belowSets.length}）`
                            : `隱藏收納單字集（${belowSets.length}）`}
                        </span>
                      </button>
                      <div className="h-0.5 flex-1 rounded-full bg-gradient-to-l from-transparent via-white/60 to-white/80" />
                    </div>
                    {!isBelowHidden && (
                      <div
                        data-set-zone="below"
                        className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2 opacity-60"
                      >
                        {belowSets.map((set) => renderSetCard(set, true))}
                      </div>
                    )}
                  </>
                );
              })()}
            </div>
          );
        })()}

        {hasValidSelection && (
          <>
        {/* 題型選擇器（全裝置精簡版） */}
        <div className="shrink-0">
          <div className="grid grid-cols-3 md:grid-cols-6 gap-2">
            {(() => {
              const hasSelection = hasValidSelection;
              const scopeIds = new Set<string>();
              for (const id of validSelectedSetIds) {
                scopeIds.add(id);
                const children = childSetsByParent.get(id) || [];
                for (const c of children) scopeIds.add(c.id);
              }
              let wbCount = 0;
              let lhCount = 0;
              let mcCount = 0;
              if (hasSelection) {
                const retiredHashes = new Set(
                  Object.entries(settings.questionRatings || {})
                    .filter(([, score]) => score >= 4)
                    .map(([hash]) => hash)
                );
                const answeredHashes = new Set(
                  practiceLogs
                    .filter((l) => l.questionType === 'word_bank_cloze')
                    .map((l) => l.questionHash)
                    .filter(Boolean)
                );
                for (const q of quizBank) {
                  if (!scopeIds.has(q.setId)) continue;
                  if (q.questionHash && retiredHashes.has(q.questionHash)) continue;
                  if (q.type === 'word_bank_cloze') {
                    if (q.questionHash && answeredHashes.has(q.questionHash)) continue;
                    wbCount++;
                  } else if (q.type === 'letter_hint_cloze') {
                    lhCount++;
                  } else if (q.type === 'multiple_choice_cloze') {
                    mcCount++;
                  }
                }
              }
              const wordCount = hasSelection
                ? Array.from(scopeIds).reduce((sum, id) => sum + (wordCountBySetId.get(id) || 0), 0)
                : 0;

              const items: Array<readonly [QuestionType, string, boolean]> = [
                ['word_bank_cloze', '文意選填', !hasSelection || wbCount === 0],
                ['letter_hint_cloze', '文意字彙', !hasSelection || lhCount === 0],
                ['multiple_choice_cloze', '單句克漏字', !hasSelection || mcCount === 0],
                ['zh_to_en_choice', '看中選英', !hasSelection || wordCount < 4],
                ['en_to_zh_choice', '看英選中', !hasSelection || wordCount < 4],
                ['flashcard', '單字閃卡', !hasSelection || wordCount === 0],
              ];

              return items.map(([type, label, isDisabled]) => {
                const active = !isDisabled && selectedQuestionType === type;
                return (
                  <button
                    key={type}
                    id={`select-type-${type}`}
                    type="button"
                    disabled={isDisabled}
                    onClick={() => {
                      if (isDisabled) return;
                      setSelectedQuestionType(type);
                    }}
                    className={`px-2 py-2.5 sm:px-3 sm:py-3 rounded-xl border text-center transition-all flex items-center justify-center ${
                      isDisabled
                        ? 'bg-[#000000] text-zinc-600 border-white/5 cursor-not-allowed opacity-60 font-medium'
                        : active
                          ? 'bg-white text-[#000000] border-white font-bold cursor-pointer'
                          : 'bg-[#000000] text-zinc-200 border-white/10 hover:border-white/25 font-semibold cursor-pointer'
                    }`}
                  >
                    <span className="text-xs sm:text-sm whitespace-nowrap">{label}</span>
                  </button>
                );
              });
            })()}
          </div>
        </div>

        {/* 句子複雜度（僅單句題型：文意字彙／單句克漏字） */}
        {(selectedQuestionType === 'letter_hint_cloze' ||
          selectedQuestionType === 'multiple_choice_cloze') && (
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-xs font-semibold text-zinc-400">句子複雜度</span>
            <div className="segmented-control inline-flex items-center rounded-full border border-white/15 bg-[#000000] p-0.5 text-xs font-semibold">
              <div className="segmented-indicator" aria-hidden="true" />
              {([
                ['all', '全部'],
                ['simple', '簡單句'],
                ['complex', '複雜句'],
              ] as const).map(([key, label]) => (
                <button
                  key={key}
                  id={`select-complexity-${key}`}
                  type="button"
                  data-active={(settings.sentenceComplexity ?? 'all') === key ? 'true' : undefined}
                  onClick={() => updateSettings({ sentenceComplexity: key })}
                  className={`px-4 py-1.5 rounded-full transition-colors duration-200 cursor-pointer ${
                    (settings.sentenceComplexity ?? 'all') === key
                      ? 'text-[#000000]'
                      : 'text-zinc-400 hover:text-white'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* 底部固定主按鈕「▶ 開始練習」 */}
        <div className="sticky bottom-0 z-20 -mx-1 sm:-mx-8 px-1 sm:px-8 pt-2 pb-2 bg-[#000000]/90 backdrop-blur-md border-t border-white/10">
          <button
            id="start-practice-main-btn"
            disabled={!isCloudReady || !hasValidSelection || !selectedQuestionType}
            onClick={() => {
              if (!hasValidSelection || !selectedQuestionType) return;
              startQuiz({
                setId: validSelectedSetIds[0],
                setIds: validSelectedSetIds,
                questionType: selectedQuestionType,
                questionCount: selectedQuestionType === 'word_bank_cloze' ? 10 : 5,
              });
            }}
            className={`w-full py-3 px-6 rounded-2xl font-bold text-base shadow-lg shadow-white/5 flex items-center justify-center gap-2.5 transition-all ${
              isCloudReady && hasValidSelection && selectedQuestionType
                ? 'bg-white hover:bg-zinc-200 active:scale-[0.995] text-[#000000] cursor-pointer'
                : 'bg-[#000000] border border-white/15 text-zinc-400 cursor-not-allowed'
            }`}
          >
            {isCloudReady ? (
              <Play className="w-5 h-5 fill-current shrink-0" />
            ) : (
              <span className="w-4 h-4 rounded-full border-2 border-zinc-400 border-t-transparent animate-spin shrink-0" />
            )}
            <span className="truncate">
              {!isCloudReady
                ? '雲端題庫同步中...'
                : !hasValidSelection || !selectedQuestionType
                  ? !hasValidSelection && !selectedQuestionType
                    ? '請先選擇單字集與題型'
                    : !hasValidSelection
                      ? '請先選擇單字集'
                      : '請先選擇題型'
                  : `開始練習（${
                      validSelectedSetIds.length > 1
                        ? `已選 ${validSelectedSetIds.length} 個`
                        : currentSet?.title || ''
                    }・${
                      (
                        {
                          word_bank_cloze: '文意選填',
                          letter_hint_cloze: '文意字彙',
                          multiple_choice_cloze: '單句克漏字',
                          zh_to_en_choice: '看中選英',
                          en_to_zh_choice: '看英選中',
                          flashcard: '單字閃卡',
                        } as Record<QuestionType, string>
                      )[selectedQuestionType]
                    }）`}
            </span>
          </button>
        </div>
          </>
        )}
      </section>

      {childSetModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4"
          onClick={() => setChildSetModal(null)}
        >
          <div
            className="w-full max-w-sm rounded-2xl bg-[#0a0a0a] border border-white/15 p-5 space-y-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="space-y-1">
              <h3 className="text-sm font-bold text-white">
                {childSetModal.mode === 'create'
                  ? '新增子單字集'
                  : childSetModal.mode === 'split'
                    ? '自動拆分單字集'
                    : '合併子單字集'}
              </h3>
              <p className="text-xs text-zinc-400">
                {childSetModal.mode === 'create'
                  ? `在「${childSetModal.title}」底下建立新的子單字集。`
                  : childSetModal.mode === 'split'
                    ? `將「${childSetModal.title}」（${childSetModal.ownWordCount.toLocaleString()} 字）拆成多個子單字集，請輸入每個子集的字數（最少 10 字）。`
                    : `確定要將「${childSetModal.title}」底下的 ${childSetModal.childCount} 個子單字集合併回主單字集嗎？合併後會移除子單字集，並保留所有單字與題目。`}
              </p>
            </div>

            {childSetModal.mode !== 'merge' && (
              <input
                type={childSetModal.mode === 'split' ? 'number' : 'text'}
                min={childSetModal.mode === 'split' ? 10 : undefined}
                value={childSetInput}
                onChange={(e) => setChildSetInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    setChildSetModal(null);
                  } else if (e.key === 'Enter') {
                    if (childSetModal.mode === 'create') {
                      const name = childSetInput.trim();
                      if (!name) return;
                      addWordSet({
                        title: name,
                        color: childSetModal.color,
                        icon: childSetModal.icon,
                        parentId: childSetModal.setId,
                      });
                      setChildSetModal(null);
                    } else if (childSetModal.mode === 'split') {
                      const size = parseInt(childSetInput, 10);
                      if (!Number.isFinite(size) || size < 10) return;
                      splitWordSet(childSetModal.setId, size);
                      setChildSetModal(null);
                    }
                  }
                }}
                placeholder={childSetModal.mode === 'create' ? '輸入子單字集名稱' : '200'}
                autoFocus
                className="w-full px-3 py-2 rounded-xl bg-[#000000] border border-white/15 focus:border-white/40 outline-none text-sm text-white placeholder:text-zinc-500"
              />
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setChildSetModal(null)}
                className="px-3.5 py-1.5 rounded-xl bg-[#000000] border border-white/15 hover:border-white/30 text-xs font-medium text-zinc-300 cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => {
                  if (childSetModal.mode === 'create') {
                    const name = childSetInput.trim();
                    if (!name) return;
                    addWordSet({
                      title: name,
                      color: childSetModal.color,
                      icon: childSetModal.icon,
                      parentId: childSetModal.setId,
                    });
                  } else if (childSetModal.mode === 'split') {
                    const size = parseInt(childSetInput, 10);
                    if (!Number.isFinite(size) || size < 10) return;
                    splitWordSet(childSetModal.setId, size);
                  } else {
                    mergeChildSets(childSetModal.setId);
                  }
                  setChildSetModal(null);
                }}
                className="px-3.5 py-1.5 rounded-xl bg-white hover:bg-zinc-200 text-[#000000] text-xs font-bold cursor-pointer"
              >
                {childSetModal.mode === 'create'
                  ? '新增'
                  : childSetModal.mode === 'split'
                    ? '開始拆分'
                    : '確認合併'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
