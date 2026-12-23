'use client';

import React from 'react';
import { BookOpen, Library } from 'lucide-react';
import { NavTab, useVocu } from '@/context/VocuContext';

const NAV_ITEMS: Array<{
  id: NavTab;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'home', label: '練習', icon: BookOpen },
  { id: 'history', label: '單字庫', icon: Library },
];

export function Sidebar() {
  const { activeTab, setActiveTab } = useVocu();

  return (
    <header className="w-full bg-[#1a1a1c]/90 backdrop-blur-md border-b border-white/10 px-4 py-3 select-none sticky top-0 z-30">
      <div className="max-w-[850px] mx-auto flex items-center justify-center gap-3 sm:gap-6">
        {/* Brand Logo */}
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-xl bg-white text-[#1a1a1c] flex items-center justify-center font-bold text-base tracking-tight">
            V
          </div>
          <span className="text-lg font-bold tracking-tight text-white">Vocu</span>
        </div>

        {/* Centered Top Navigation Pills */}
        <nav className="inline-flex items-center gap-1.5 p-1 rounded-full bg-[#1a1a1c] border border-white/10">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isSelected = activeTab === item.id;
            return (
              <button
                key={item.id}
                id={`nav-tab-${item.id}`}
                onClick={() => setActiveTab(item.id)}
                className={`flex items-center gap-2 px-4 py-1.5 rounded-full text-xs sm:text-sm font-medium transition-all cursor-pointer ${
                  isSelected
                    ? 'bg-white text-[#1a1a1c] font-semibold shadow-sm'
                    : 'text-zinc-300 hover:text-white'
                }`}
              >
                <Icon className="w-4 h-4" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>
      </div>
    </header>
  );
}
