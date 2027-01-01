'use client';

import { wordBelongsToSet, getWordSetIds } from '@/lib/wordMembership';

import { toTraditionalTW } from '@/lib/zhConvert';
import React, { useState } from 'react';
import { Upload, X } from 'lucide-react';
import { useVocu } from '@/context/VocuContext';
import { buildTermSet, validateQuizAgainstTerms } from '@/lib/quizValidation';
import { parseVocabText, extractTextFromPdfFile } from '@/lib/vocabFileParser';
import { extractTextFromApkgFile } from '@/lib/apkgParser';

export function ImportControl({ defaultSetId }: { defaultSetId?: string }) {
  const {
    wordSets,
    words,
    recentSetId,
    setRecentSetId,
    addWordSet,
    batchImportWords,
    addCustomQuizItems,
  } = useVocu();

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

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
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

  const handleImportSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = importText.trim();
    setImportRejections([]);

    let targetId = importTargetSetId || defaultSetId || recentSetId || wordSets[0]?.id || '';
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

  return (
    <div className="relative shrink-0">
      <button
        type="button"
        onClick={() => setIsImportMenuOpen((v) => !v)}
        className="px-3 py-1.5 rounded-xl bg-white text-[#000000] hover:bg-zinc-200 text-xs font-bold cursor-pointer whitespace-nowrap shrink-0"
      >
        匯入
      </button>
      {isImportMenuOpen && (
        <div className="absolute left-0 lg:left-auto lg:right-0 top-full mt-1.5 z-30 min-w-[136px] rounded-xl bg-[#222225] border border-white/15 shadow-xl p-1 flex flex-col">
          <button
            type="button"
            onClick={() => {
              setIsImportMenuOpen(false);
              setImportMode('words');
              setImportTargetSetId(defaultSetId || recentSetId || wordSets[0]?.id || '__new__');
              setImportText('');
              setImportFeedback(null);
              setImportRejections([]);
              setIsImportOpen(true);
            }}
            className="w-full text-left px-3 py-2 rounded-lg hover:bg-white/10 text-xs text-zinc-100 cursor-pointer"
          >
            匯入單字庫
          </button>
          <button
            type="button"
            onClick={() => {
              setIsImportMenuOpen(false);
              setImportMode('quizzes');
              setImportTargetSetId(defaultSetId || recentSetId || wordSets[0]?.id || '__new__');
              setImportText('');
              setImportFeedback(null);
              setImportRejections([]);
              setIsImportOpen(true);
            }}
            className="w-full text-left px-3 py-2 rounded-lg hover:bg-white/10 text-xs text-zinc-100 cursor-pointer"
          >
            匯入題目庫
          </button>
        </div>
      )}

      {isImportOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => {
            setIsImportOpen(false);
            setImportFeedback(null);
          }}
        >
          <div
            className="bg-[#000000] border border-white/15 rounded-2xl max-w-lg w-full p-6 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-white">
                {importMode === 'words' ? '匯入單字庫' : '匯入題目庫'}
              </h3>
              <button
                type="button"
                aria-label="關閉"
                onClick={() => {
                  setIsImportOpen(false);
                  setImportFeedback(null);
                }}
                className="p-2 -mr-2 rounded-lg text-zinc-400 hover:text-white hover:bg-white/10 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="space-y-2">
              <label className="block text-xs text-zinc-400">目標單字集</label>
              <select
                value={importTargetSetId}
                onChange={(e) => setImportTargetSetId(e.target.value)}
                className="w-full px-3.5 py-2.5 rounded-xl bg-[#000000] border border-white/15 text-xs text-white focus:outline-none focus:border-white/50"
              >
                {wordSets.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.title}
                  </option>
                ))}
                <option value="__new__">+ 建立新單字集...</option>
              </select>
              {importTargetSetId === '__new__' && (
                <input
                  type="text"
                  value={newSetName}
                  onChange={(e) => setNewSetName(e.target.value)}
                  placeholder="輸入新單字集名稱（例如：高三模擬考單字）"
                  className="w-full px-3.5 py-2.5 rounded-xl bg-[#000000] border border-white/15 text-xs text-white focus:outline-none focus:border-white/50"
                />
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-zinc-400 leading-relaxed">
                {importMode === 'words' ? (
                  <>
                    支援直接上傳檔案，或貼上多種格式（<code className="text-zinc-300">|</code>、逗號、Tab、編號清單、<code className="text-zinc-300">單字 (詞性) 中文</code> 等）：
                  </>
                ) : (
                  <>請上傳或貼上 JSON 題庫檔（支援單句克漏字、文意字彙、文意選填）：</>
                )}
              </p>
              <label className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/15 border border-white/15 text-xs font-semibold text-white cursor-pointer transition">
                <Upload className="w-3.5 h-3.5" />
                <span>
                  {importMode === 'words'
                    ? '選擇檔案（APKG / PDF / TXT / CSV / JSON）'
                    : '選擇檔案（可多選 JSON）'}
                </span>
                <input
                  type="file"
                  multiple
                  accept={importMode === 'words' ? undefined : '.json,application/json'}
                  onChange={handleFileUpload}
                  className="hidden"
                />
              </label>
            </div>

            <form onSubmit={handleImportSubmit} className="space-y-4">
              <textarea
                rows={6}
                value={importText}
                onChange={(e) => setImportText(e.target.value)}
                placeholder={`meticulous | adj. | 一絲不苟的；極為謹慎的\nmake ends meet | phr. | 使收支相抵；勉強維持生計\nbreakthrough | n. | 重大突破`}
                className="w-full p-3.5 rounded-xl bg-[#000000] border border-white/15 text-xs font-mono text-white focus:outline-none focus:border-white/50"
              />
              {importFeedback && (
                <p className="text-xs text-zinc-300 font-medium">{importFeedback}</p>
              )}
              {importRejections.length > 0 && (
                <div className="rounded-xl border border-[#EF4444]/40 bg-[#000000] p-3 space-y-1.5">
                  <p className="text-xs font-bold text-[#EF4444]">
                    拒絕原因（共 {importRejections.length} 題）
                  </p>
                  <ul className="max-h-40 overflow-y-auto space-y-1 text-xs text-zinc-300 list-disc pl-4">
                    {importRejections.map((r, i) => (
                      <li key={i}>{r}</li>
                    ))}
                  </ul>
                </div>
              )}
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setIsImportOpen(false)}
                  className="px-4 py-2 rounded-xl bg-[#000000] text-xs text-zinc-400 hover:text-white cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 rounded-xl bg-white text-[#000000] text-xs font-bold hover:bg-zinc-200 cursor-pointer"
                >
                  確認匯入
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
