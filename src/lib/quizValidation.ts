import { WordItem } from '@/types/vocu';

function normalizePhrase(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[（(][^）)]*[）)]/g, ' ')
    .replace(/\b(?:sb\.|sth\.|sb|sth|someone|something|one's|oneself)\b/gi, ' ')
    .replace(/^(?:to|be)\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function lemmaCandidates(raw: string): string[] {
  const t = raw.trim().toLowerCase();
  if (!t) return [];
  const c = new Set<string>([t]);
  const np = normalizePhrase(t);
  if (np) c.add(np);
  const add = (w: string) => {
    if (w.endsWith('ies') && w.length > 4) c.add(w.slice(0, -3) + 'y');
    if (w.endsWith('ied') && w.length > 4) c.add(w.slice(0, -3) + 'y');
    if (w.endsWith('es') && w.length > 3) c.add(w.slice(0, -2));
    if (w.endsWith('s') && !w.endsWith('ss') && w.length > 3) c.add(w.slice(0, -1));
    if (w.endsWith('ed') && w.length > 3) {
      const stem = w.slice(0, -2);
      c.add(stem);
      c.add(w.slice(0, -1));
      if (stem.length > 2 && stem[stem.length - 1] === stem[stem.length - 2]) c.add(stem.slice(0, -1));
    }
    if (w.endsWith('ing') && w.length > 4) {
      const stem = w.slice(0, -3);
      c.add(stem);
      c.add(stem + 'e');
      if (stem.length > 2 && stem[stem.length - 1] === stem[stem.length - 2]) c.add(stem.slice(0, -1));
    }
    if (w.endsWith('ier') && w.length > 4) c.add(w.slice(0, -3) + 'y');
    if (w.endsWith('iest') && w.length > 5) c.add(w.slice(0, -4) + 'y');
    if (w.endsWith('er') && w.length > 4) {
      c.add(w.slice(0, -2));
      c.add(w.slice(0, -1));
    }
    if (w.endsWith('est') && w.length > 5) {
      c.add(w.slice(0, -3));
      c.add(w.slice(0, -2));
    }
  };
  add(t);
  if (np && np !== t) add(np);
  return Array.from(c);
}

export function buildTermSet(words: WordItem[]): Set<string> {
  const set = new Set<string>();
  for (const w of words) {
    const k = String(w.term || '').trim().toLowerCase();
    if (!k) continue;
    set.add(k);
    const np = normalizePhrase(k);
    if (np) set.add(np);
  }
  return set;
}

export function termInSet(terms: Set<string>, term: string, baseTerm?: string): boolean {
  if (baseTerm) {
    for (const c of lemmaCandidates(baseTerm)) if (terms.has(c)) return true;
  }
  return lemmaCandidates(term).some((c) => terms.has(c));
}

function optionTerm(o: unknown): string {
  if (typeof o === 'string') {
    return o.replace(/^(?:\([A-J]\)\s*|[A-J][.):]\s*|[A-J]\s+)/i, '').trim();
  }
  const obj = (o || {}) as Record<string, unknown>;
  return String(obj.term || obj.word || obj.text || obj.value || '').trim();
}

/** 回傳錯誤訊息；null 代表通過。 */
export function validateQuizAgainstTerms(q: Record<string, unknown>, terms: Set<string>): string | null {
  if (q.type === 'word_bank_cloze') {
    const opts = Array.isArray(q.options) && q.options.length > 0 ? q.options : Array.isArray(q.answers) ? q.answers : [];
    const missing = opts.map(optionTerm).filter((t) => t && !termInSet(terms, t));
    if (missing.length > 0) {
      return `文意選填有 ${missing.length} 個選項不在目標單字集：${missing.slice(0, 5).join(', ')}`;
    }
    return null;
  }
  const target = String(q.targetTerm || '').trim();
  if (!target) return '缺少 targetTerm';
  if (!termInSet(terms, target, q.baseTerm ? String(q.baseTerm) : undefined)) {
    return `targetTerm「${target}」不在目標單字集`;
  }
  return null;
}
