import type { WordItem } from '@/types/vocu';

/** Legacy records use setId; newer records store every membership in setIds. */
export function getWordSetIds(word: Pick<WordItem, 'setId' | 'setIds'>): string[] {
  const ids = Array.isArray(word.setIds) ? word.setIds : [word.setId];
  return Array.from(new Set(ids.map((id) => String(id || '').trim()).filter(Boolean)));
}

export function wordBelongsToSet(word: Pick<WordItem, 'setId' | 'setIds'>, setId: string): boolean {
  return getWordSetIds(word).includes(setId);
}

export function normalizeWordPos(pos: string | undefined): string {
  return String(pos || 'n.').trim().toLowerCase().replace(/\s+/g, '');
}
