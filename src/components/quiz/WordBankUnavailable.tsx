'use client';

import React from 'react';
import { AlertTriangle } from 'lucide-react';

interface WordBankUnavailableProps {
  reason?: string;
  onClose: () => void;
  onSwitchToLetterHint: () => void;
}

export function WordBankUnavailable({
  reason,
  onClose,
  onSwitchToLetterHint,
}: WordBankUnavailableProps) {
  return (
    <div className="fixed inset-0 z-50 bg-[#000000] flex items-center justify-center p-4">
      <div className="max-w-md w-full bg-[#000000] border border-white/10 rounded-2xl p-8 text-center space-y-4">
        <div className="w-12 h-12 rounded-2xl bg-[#FBBF24]/15 text-[#FBBF24] flex items-center justify-center mx-auto">
          <AlertTriangle className="w-6 h-6" />
        </div>
        <h3 className="text-lg font-bold text-white">尚無專屬文意選填短文</h3>
        <p className="text-xs text-zinc-400 leading-relaxed">{reason}</p>
        <div className="flex flex-col sm:flex-row gap-2 pt-2">
          <button
            onClick={onClose}
            className="flex-1 px-4 py-2.5 rounded-xl bg-[#000000] border border-white/10 text-xs font-semibold text-zinc-300 hover:text-white cursor-pointer"
          >
            返回
          </button>
          <button
            onClick={onSwitchToLetterHint}
            className="flex-1 px-4 py-2.5 rounded-xl bg-white hover:bg-zinc-200 text-[#000000] text-xs font-bold cursor-pointer"
          >
            改用文意字彙測驗
          </button>
        </div>
      </div>
    </div>
  );
}
