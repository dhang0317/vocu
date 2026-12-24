'use client';

import React from 'react';
import { X } from 'lucide-react';

export interface WrongReviewItem {
  id: string;
  prompt: string;
  userAnswer: string;
  correctAnswer: string;
  detail?: string;
}

interface WrongItemsModalProps {
  items: WrongReviewItem[];
  onClose: () => void;
}

export function WrongItemsModal({ items, onClose }: WrongItemsModalProps) {
  return (
    <div
      data-no-advance="true"
      onClick={onClose}
      className="fixed inset-0 z-[70] bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-lg max-h-[80vh] bg-[#222225] border border-white/10 rounded-2xl flex flex-col overflow-hidden"
      >
        <div className="flex items-center justify-between px-5 py-4 border-b border-white/10">
          <h3 className="text-base font-semibold text-zinc-100">
            本次錯題（{items.length}）
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg hover:bg-white/10 text-zinc-300 hover:text-white transition cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-4 overflow-y-auto space-y-3">
          {items.length === 0 ? (
            <p className="text-sm text-zinc-300 text-center py-8">目前沒有錯題！</p>
          ) : (
            items.map((item, idx) => (
              <div
                key={item.id || idx}
                className="p-3.5 rounded-xl bg-[#000000] border border-white/10 space-y-1.5 text-sm"
              >
                <p className="text-zinc-100 font-medium leading-relaxed">
                  {idx + 1}. {item.prompt}
                </p>
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs sm:text-sm">
                  <span className="text-[#DF9486]">
                    你的答案：{item.userAnswer}
                  </span>
                  <span className="text-[#8CC4A7]">
                    正確答案：{item.correctAnswer}
                  </span>
                </div>
                {item.detail && (
                  <p className="text-xs text-zinc-300 leading-relaxed pt-0.5">
                    {item.detail}
                  </p>
                )}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
