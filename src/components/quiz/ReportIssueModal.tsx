'use client';

import React, { useEffect, useState } from 'react';
import { X } from 'lucide-react';

const QUICK_TAGS = ['詞性不符', '慣用語寫反', '釋義有誤', '例句錯誤', '選項重複'];

export function ReportIssueModal({
  open,
  title = '回報問題',
  placeholder = '可留空直接送出，或補充說明問題細節',
  submitting = false,
  onCancel,
  onSubmit,
}: {
  open: boolean;
  title?: string;
  placeholder?: string;
  submitting?: boolean;
  onCancel: () => void;
  onSubmit: (note: string) => void;
}) {
  const [note, setNote] = useState('');
  const [prevOpen, setPrevOpen] = useState(open);
  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) setNote('');
  }

  if (!open) return null;

  const toggleTag = (tag: string) => {
    setNote((prev) => {
      const trimmed = prev.trim();
      if (!trimmed) return tag;
      if (trimmed.includes(tag)) {
        return trimmed
          .split(/[、,，\s]+/)
          .filter((t) => t && t !== tag)
          .join('、');
      }
      return `${trimmed}、${tag}`;
    });
  };

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/80 px-4"
      onClick={(e) => {
        e.stopPropagation();
        if (!submitting) onCancel();
      }}
    >
      <div
        className="w-full max-w-sm rounded-2xl border border-white/15 bg-[#000000] p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-3 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-white">{title}</h3>
          <button
            type="button"
            onClick={onCancel}
            disabled={submitting}
            className="rounded-lg p-1 text-zinc-400 hover:bg-white/10 hover:text-white cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mb-3 flex flex-wrap gap-1.5">
          {QUICK_TAGS.map((tag) => {
            const active = note.includes(tag);
            return (
              <button
                key={tag}
                type="button"
                onClick={() => toggleTag(tag)}
                className={`rounded-full border px-2.5 py-1 text-[11px] font-medium transition cursor-pointer ${
                  active
                    ? 'border-[#34D399]/60 bg-[#000000] text-[#34D399]'
                    : 'border-white/15 bg-white/[0.04] text-zinc-300 hover:bg-white/10'
                }`}
              >
                {tag}
              </button>
            );
          })}
        </div>

        <textarea
          value={note}
          onChange={(e) => setNote(e.target.value)}
          rows={3}
          placeholder={placeholder}
          autoFocus
          className="mb-4 w-full resize-none rounded-xl border border-white/15 bg-white/[0.04] px-3 py-2 text-sm text-white placeholder-zinc-500 outline-none focus:border-white/35"
        />

        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            disabled={submitting}
            className="rounded-xl border border-white/15 px-3.5 py-1.5 text-xs font-medium text-zinc-300 hover:bg-white/10 cursor-pointer"
          >
            取消
          </button>
          <button
            type="button"
            onClick={() => onSubmit(note.trim())}
            disabled={submitting}
            className="rounded-xl bg-white px-4 py-1.5 text-xs font-semibold text-[#000000] hover:bg-zinc-200 disabled:opacity-60 cursor-pointer"
          >
            {submitting ? '送出中...' : '送出'}
          </button>
        </div>
      </div>
    </div>
  );
}
