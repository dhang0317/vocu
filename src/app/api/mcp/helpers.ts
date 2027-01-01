export function normalizePhraseFormula(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[（(][^）)]*[）)]/g, ' ')
    .replace(/\b(?:sb\.|sth\.|sb|sth|someone|something|one's|oneself)\b/gi, ' ')
    .replace(/^(?:to|be)\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function getLemmaCandidates(raw: string): string[] {
  const t = raw.trim().toLowerCase();
  if (!t) return [];
  const cands = new Set<string>([t]);
  const normPhrase = normalizePhraseFormula(t);
  if (normPhrase) cands.add(normPhrase);

  const addInflections = (word: string) => {
    if (word.endsWith('ies') && word.length > 4) cands.add(word.slice(0, -3) + 'y');
    if (word.endsWith('ied') && word.length > 4) cands.add(word.slice(0, -3) + 'y');
    if (word.endsWith('es') && word.length > 3) cands.add(word.slice(0, -2));
    if (word.endsWith('s') && !word.endsWith('ss') && word.length > 3) cands.add(word.slice(0, -1));
    if (word.endsWith('ed') && word.length > 3) {
      const stem = word.slice(0, -2);
      cands.add(stem);
      cands.add(word.slice(0, -1));
      if (stem.length > 2 && stem[stem.length - 1] === stem[stem.length - 2]) {
        cands.add(stem.slice(0, -1));
      }
    }
    if (word.endsWith('ing') && word.length > 4) {
      const stem = word.slice(0, -3);
      cands.add(stem);
      cands.add(stem + 'e');
      if (stem.length > 2 && stem[stem.length - 1] === stem[stem.length - 2]) {
        cands.add(stem.slice(0, -1));
      }
    }
    if (word.endsWith('ier') && word.length > 4) cands.add(word.slice(0, -3) + 'y');
    if (word.endsWith('iest') && word.length > 5) cands.add(word.slice(0, -4) + 'y');
    if (word.endsWith('er') && word.length > 4) {
      cands.add(word.slice(0, -2));
      cands.add(word.slice(0, -1));
    }
    if (word.endsWith('est') && word.length > 5) {
      cands.add(word.slice(0, -3));
      cands.add(word.slice(0, -2));
    }
  };

  addInflections(t);
  if (normPhrase && normPhrase !== t) addInflections(normPhrase);
  return Array.from(cands);
}

export function matchTermInMap<T>(
  tMap: Map<string, T> | undefined,
  termRaw: string,
  baseTermRaw?: string
): T | undefined {
  if (!tMap) return undefined;
  const baseKey = baseTermRaw ? baseTermRaw.trim().toLowerCase() : '';
  if (baseKey) {
    for (const cand of getLemmaCandidates(baseKey)) {
      const hit = tMap.get(cand);
      if (hit !== undefined) return hit;
    }
  }
  for (const cand of getLemmaCandidates(termRaw)) {
    const hit = tMap.get(cand);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

export function resolveWordSet<T extends { id: string; title: string }>(
  wordSets: T[],
  rawInput: unknown
): T | null {
  const key = typeof rawInput === 'string' ? rawInput.trim() : '';
  if (!key) return null;
  const byId = wordSets.find((ws) => ws.id === key);
  if (byId) return byId;
  const lower = key.toLowerCase();
  return wordSets.find((ws) => ws.title.trim().toLowerCase() === lower) || null;
}

export function normalizePosGroups(rawPos: unknown): string[] {
  const s = String(rawPos || '').trim().toLowerCase();
  if (!s) return [];
  const groups = new Set<string>();
  for (const tok of s.split(/[\/\s,;]+/)) {
    const clean = tok.replace(/\.$/, '').trim();
    if (!clean) continue;
    if (clean === 'vt' || clean === 'vi' || clean === 'v') groups.add('v');
    else if (clean === 'a' || clean === 'adj') groups.add('adj');
    else groups.add(clean);
  }
  return Array.from(groups);
}

export const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Mcp-Session-Id, X-Mcp-Api-Key',
};
