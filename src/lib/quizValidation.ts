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

const POS_TOKEN_RE = /\s+(?:n|v|vt|vi|adj|adv|prep|conj|pron|det|art|aux|interj|phr|abbr|num|pl|sb|sth)\.?$/i;

function cleanPollutedTerm(raw: string): string[] {
  const out = new Set<string>();
  const base = raw
    .trim()
    .toLowerCase()
    .replace(/[（(][^）)]*[）)]/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!base) return [];
  out.add(base);

  // Strip trailing POS tags repeatedly (e.g. "abandon v.", "book n. v.")
  let stripped = base.replace(/\s*(?:[,;/]\s*)?(?:n|v|vt|vi|adj|adv|prep|conj|pron|det|art|aux|interj|phr|abbr|num|pl)\.(?:\s*,?\s*(?:n|v|vt|vi|adj|adv|prep|conj|pron|det|art|aux|interj|phr|abbr|num|pl)\.)*$/i, '').trim();
  while (POS_TOKEN_RE.test(stripped)) {
    stripped = stripped.replace(POS_TOKEN_RE, '').trim();
  }
  if (stripped) out.add(stripped);

  // Split common separators like "/" or "／"
  for (const candidate of [base, stripped]) {
    if (!candidate) continue;
    if (/[/／]/.test(candidate)) {
      for (const part of candidate.split(/[/／]/)) {
        const p = part.trim();
        if (p) out.add(p);
      }
    }
    const firstToken = candidate.split(/\s+/)[0]?.replace(/[.,;:!?]+$/g, '').trim();
    if (firstToken && /^[a-z][a-z'-]{1,}$/i.test(firstToken) && candidate.split(/\s+/).length >= 2) {
      // Only add bare first word when the rest looks like POS/forms/notes (contains ".", ";", ",", or short POS token)
      const rest = candidate.slice(firstToken.length).trim();
      if (/[.,;]|^(?:n|v|vt|vi|adj|adv|prep|conj|pron|phr)\b/i.test(rest)) {
        out.add(firstToken);
      }
    }
  }
  return Array.from(out);
}

export function buildTermSet(words: WordItem[]): Set<string> {
  const set = new Set<string>();
  for (const w of words) {
    const k = String(w.term || '').trim().toLowerCase();
    if (!k) continue;
    set.add(k);
    const np = normalizePhrase(k);
    if (np) set.add(np);
    for (const v of cleanPollutedTerm(k)) {
      set.add(v);
      const vnp = normalizePhrase(v);
      if (vnp) set.add(vnp);
    }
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
    return o.replace(/^(?:\([A-J]\)\s*|[A-J][.):]\s*|[A-J]\s+)/, '').trim();
  }
  const obj = (o || {}) as Record<string, unknown>;
  return String(obj.term || obj.word || obj.text || obj.value || '').trim();
}

/** 回傳錯誤訊息；null 代表通過。 */
export function validateQuizAgainstTerms(q: Record<string, unknown>, terms: Set<string>): string | null {
  if (q.type === 'word_bank_cloze') {
    const options = Array.isArray(q.options) ? q.options : [];
    const answers = Array.isArray(q.answers) ? q.answers : [];
    const missingOptions = options.map(optionTerm).filter((term) => term && !termInSet(terms, term));
    if (missingOptions.length > 0) {
      return `文意選填有 ${missingOptions.length} 個選項不在目標單字集：${missingOptions.slice(0, 5).join(', ')}`;
    }

    const missingAnswers = answers.map(optionTerm).filter((term) => term && !termInSet(terms, term));
    if (missingAnswers.length > 0) {
      return `文意選填有 ${missingAnswers.length} 個答案不在目標單字集：${missingAnswers.slice(0, 5).join(', ')}`;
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
