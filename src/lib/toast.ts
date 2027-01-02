let toastTimer: ReturnType<typeof setTimeout> | null = null;

export function showDarkToast(message: string, durationMs = 4000) {
  if (typeof document === 'undefined') return;
  let el = document.getElementById('vocu-dark-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'vocu-dark-toast';
    el.setAttribute('role', 'alert');
    el.className =
      'fixed bottom-6 left-1/2 -translate-x-1/2 z-[100] max-w-[90vw] px-4 py-2.5 rounded-xl bg-[#121212] border border-[#EF4444]/40 text-xs font-medium text-zinc-100 shadow-2xl transition-opacity duration-200 pointer-events-none';
    document.body.appendChild(el);
  }
  el.textContent = message;
  el.style.opacity = '1';
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    if (el) el.style.opacity = '0';
  }, durationMs);
}
