export interface DictionaryEntryResult {
  word: string;
  phonetic?: string;
  audioUrl?: string;
  meanings: Array<{
    partOfSpeech: string;
    definitions: Array<{
      definition: string;
      example?: string;
    }>;
  }>;
}

const cache = new Map<string, DictionaryEntryResult | null>();

/**
 * 透過免費免 Key 的 Free Dictionary API (dictionaryapi.dev) 即時查詢英英釋義與音標，
 * 並於記憶體快取結果，避免重複請求與佔用 Firestore 空間。
 */
export async function lookupEnglishDictionary(
  rawTerm: string
): Promise<DictionaryEntryResult | null> {
  const term = String(rawTerm || '').trim().toLowerCase();
  if (!term || /\s/.test(term) || !/^[a-z\-']+$/i.test(term)) {
    return null;
  }
  if (cache.has(term)) return cache.get(term) ?? null;

  try {
    const res = await fetch(
      `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(term)}`
    );
    if (res.status === 404) {
      cache.set(term, null);
      return null;
    }
    if (!res.ok) return null;
    const data = (await res.json()) as Array<{
      word?: string;
      phonetic?: string;
      phonetics?: Array<{ text?: string; audio?: string }>;
      meanings?: Array<{
        partOfSpeech?: string;
        definitions?: Array<{ definition?: string; example?: string }>;
      }>;
    }>;
    const first = data?.[0];
    if (!first) {
      cache.set(term, null);
      return null;
    }
    const phonetic =
      first.phonetic || first.phonetics?.find((p) => p.text)?.text || undefined;
    const audioUrl =
      first.phonetics?.find((p) => p.audio)?.audio || undefined;
    const meanings = (first.meanings || [])
      .map((m) => ({
        partOfSpeech: m.partOfSpeech || '',
        definitions: (m.definitions || [])
          .slice(0, 2)
          .map((d) => ({
            definition: d.definition || '',
            example: d.example,
          }))
          .filter((d) => d.definition),
      }))
      .filter((m) => m.definitions.length > 0)
      .slice(0, 3);

    const result: DictionaryEntryResult = {
      word: first.word || term,
      phonetic,
      audioUrl,
      meanings,
    };
    cache.set(term, result);
    return result;
  } catch {
    return null;
  }
}
