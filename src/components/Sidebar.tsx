'use client';

import React from 'react';
import { NavTab, useVocu } from '@/context/VocuContext';
import { showDarkToast } from '@/lib/toast';

const NAV_ITEMS: Array<{
  id: NavTab;
  label: string;
}> = [
  { id: 'home', label: '練習' },
  { id: 'history', label: '單字庫' },
];

export function Sidebar() {
  const { activeTab, setActiveTab, refreshFromCloud } = useVocu();
  const [refreshing, setRefreshing] = React.useState(false);

  const handleTabClick = async (id: NavTab) => {
    if (id === 'home' && activeTab === 'home') {
      if (refreshing) return;
      setRefreshing(true);
      showDarkToast('正在同步雲端…', 10000, 'info');
      try {
        await refreshFromCloud();
        showDarkToast('已同步最新資料', 2500, 'info');
      } catch (err) {
        showDarkToast(`同步失敗：${err instanceof Error ? err.message : '請稍後再試'}`, 4000, 'error');
      } finally {
        setRefreshing(false);
      }
      return;
    }
    setActiveTab(id);
  };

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
                onClick={() => void handleTabClick(item.id)}
                title={item.id === 'home' && isSelected ? '再次點擊以重新同步雲端資料' : undefined}
                className={`px-5 py-1.5 rounded-full text-xs sm:text-sm font-medium transition-colors duration-200 cursor-pointer ${
                  isSelected
                    ? `text-[#000000] font-semibold${item.id === 'home' && refreshing ? ' opacity-50' : ''}`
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
