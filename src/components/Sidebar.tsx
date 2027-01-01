'use client';

import React from 'react';
import { NavTab, useVocu } from '@/context/VocuContext';

const NAV_ITEMS: Array<{
  id: NavTab;
  label: string;
}> = [
  { id: 'home', label: '練習' },
  { id: 'history', label: '單字庫' },
];

export function Sidebar() {
  const { activeTab, setActiveTab } = useVocu();

  return (
    <header className="w-full bg-[#000000]/90 backdrop-blur-md border-b border-white/10 px-4 py-2.5 select-none sticky top-0 z-30">
      <div className="max-w-[850px] mx-auto flex items-center justify-center">
        <nav className="segmented-control inline-flex items-center gap-1.5 p-1 rounded-full bg-[#000000] border border-white/10">
          <div className="segmented-indicator shadow-sm" aria-hidden="true" />
          {NAV_ITEMS.map((item) => {
            const isSelected = activeTab === item.id;
            return (
              <button
                key={item.id}
                id={`nav-tab-${item.id}`}
                data-active={isSelected ? 'true' : undefined}
                onClick={() => setActiveTab(item.id)}
                className={`px-5 py-1.5 rounded-full text-xs sm:text-sm font-medium transition-colors duration-200 cursor-pointer ${
                  isSelected
                    ? 'text-[#000000] font-semibold'
                    : 'text-zinc-300 hover:text-white'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </nav>
      </div>
    </header>
  );
}
