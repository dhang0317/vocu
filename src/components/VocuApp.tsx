'use client';

import React from 'react';
import { VocuProvider, useVocu } from '@/context/VocuContext';
import { Sidebar } from './Sidebar';
import { HomeTab } from './HomeTab';
import { VocabTab } from './VocabTab';
import { HistoryTab } from './HistoryTab';
import { ProfileTab } from './ProfileTab';
import { QuizModal } from './QuizModal';

function VocuShell() {
  const { activeTab } = useVocu();

  React.useEffect(() => {
    const onTouchMove = (e: TouchEvent) => {
      let el = e.target as HTMLElement | null;
      while (el && el !== document.body && el !== document.documentElement) {
        const style = window.getComputedStyle(el);
        const canScrollY =
          (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
          el.scrollHeight > el.clientHeight;
        if (canScrollY) return;
        el = el.parentElement;
      }
      e.preventDefault();
    };
    document.addEventListener('touchmove', onTouchMove, { passive: false });
    return () => document.removeEventListener('touchmove', onTouchMove);
  }, []);

  const [hasVisitedHistory, setHasVisitedHistory] = React.useState(activeTab === 'history');
  React.useEffect(() => {
    if (activeTab === 'history' && !hasVisitedHistory) {
      setHasVisitedHistory(true);
    }
  }, [activeTab, hasVisitedHistory]);

  return (
    <div className="h-[100dvh] w-full bg-[#000000] text-zinc-100 flex flex-col overflow-hidden overscroll-none">
      {/* Top Centered Navigation Bar */}
      <Sidebar />

      {/* Centered Main Content Area */}
      <main
        className={`flex-1 min-h-0 flex flex-col items-center px-3.5 sm:px-8 py-2.5 sm:py-4 ${
          activeTab === 'history' ? 'overflow-y-auto overscroll-contain' : 'overflow-hidden'
        }`}
      >
        <div className={`w-full max-w-[850px] mx-auto ${activeTab === 'home' ? 'h-full min-h-0 flex flex-col' : ''}`}>
          <div className={activeTab === 'home' ? 'h-full min-h-0 flex flex-col' : 'hidden'}>
            <HomeTab />
          </div>
          {hasVisitedHistory && (
            <div className={activeTab === 'history' ? '' : 'hidden'}>
              <HistoryTab />
            </div>
          )}
        </div>
      </main>

      {/* Full-Screen / Overlay Quiz Session Modal */}
      <QuizModal />
    </div>
  );
}

class VocuErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { hasError: boolean; message: string }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, message: '' };
  }
  static getDerivedStateFromError(error: Error) {
    return { hasError: true, message: error?.message || String(error) };
  }
  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[#000000] text-zinc-100 flex items-center justify-center p-6">
          <div className="max-w-md w-full bg-[#000000] border border-[#EF4444]/40 rounded-2xl p-6 space-y-4">
            <h2 className="text-lg font-bold text-[#EF4444]">畫面發生錯誤</h2>
            <p className="text-xs font-mono text-zinc-300 break-all bg-[#000000] p-3 rounded-xl border border-white/10">
              {this.state.message}
            </p>
            <button
              onClick={() => this.setState({ hasError: false, message: '' })}
              className="w-full py-2.5 rounded-xl bg-white hover:bg-zinc-200 text-[#000000] text-xs font-bold cursor-pointer"
            >
              重新嘗試
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export function VocuApp() {
  const mounted = React.useSyncExternalStore(
    () => () => {},
    () => true,
    () => false
  );

  if (!mounted) {
    return (
      <div className="h-[100dvh] w-full bg-[#000000] flex flex-col overflow-hidden">
        <div className="h-14 border-b border-white/10 px-4 sm:px-8 flex items-center justify-center">
          <div className="w-full max-w-[850px] flex items-center justify-between">
            <div className="h-5 w-20 rounded-md bg-[#000000] animate-pulse" />
            <div className="flex items-center gap-2">
              <div className="h-7 w-16 rounded-lg bg-[#000000] animate-pulse" />
              <div className="h-7 w-16 rounded-lg bg-[#000000] animate-pulse" />
            </div>
          </div>
        </div>
        <div className="flex-1 px-3.5 sm:px-8 py-4 flex justify-center">
          <div className="w-full max-w-[850px] space-y-3">
            <div className="h-24 rounded-2xl bg-[#000000] border border-white/5 animate-pulse" />
            <div className="h-16 rounded-2xl bg-[#000000] border border-white/5 animate-pulse" />
          </div>
        </div>
      </div>
    );
  }

  return (
    <VocuErrorBoundary>
      <VocuProvider>
        <VocuShell />
      </VocuProvider>
    </VocuErrorBoundary>
  );
}
