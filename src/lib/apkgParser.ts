import { sanitizeDefinition, sanitizeTermAndPos } from './textUtils';

function stripHtml(raw: string): string {
  return raw
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/(?:div|p|li|tr)>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\[sound:[^\]]+\]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanAnkiFront(raw: string): string {
  let s = stripHtml(raw);
  // 移除音標 [...] /.../ 與括號標籤（如 (研四六托雅宝 5353/7206 -2)）
  s = s.replace(/\[[^\]]*\]/g, ' ');
  s = s.replace(/\/[^/]*\//g, ' ');
  s = s.replace(/[（(][^）)]*[）)]/g, ' ');
  return s.replace(/\s+/g, ' ').trim();
}

function cleanAnkiBack(raw: string): string {
  let s = stripHtml(raw);
  // 截斷常見 Anki 共享牌組的雜訊段落（詞頻分布、詞源、助記、同義詞列表）
  s = s.replace(/(?:分布|分佈)\s*[：:][\s\S]*$/u, '');
  s = s.replace(/[【\[]\s*(?:记|記|助记|助記|例|词源|詞源|辨析|派|同|反)\s*[】\]][\s\S]*$/u, '');
  s = s.replace(/(?:→|->)\s*(?:词源|詞源)[\s\S]*$/u, '');
  if (s.length > 300) s = s.slice(0, 300);
  return sanitizeDefinition(s, { stripExample: true });
}

/**
 * 解析 Anki .apkg 壓縮檔（ZIP 內的 SQLite collection.anki21 / collection.anki2），
 * 輸出乾淨的 TSV 行（term\tpos\tdefinition）供現有 parseVocabText 流程直接匯入。
 */
export async function extractTextFromApkgFile(file: File): Promise<string> {
  const JSZip = (await import('jszip')).default;
  const arrayBuffer = await file.arrayBuffer();
  const zip = await JSZip.loadAsync(arrayBuffer);

  const dbEntry = zip.file('collection.anki21') || zip.file('collection.anki2');
  if (!dbEntry) {
    if (zip.file('collection.anki21b')) {
      throw new Error(
        '此 .apkg 為新版 zstd 壓縮格式（collection.anki21b），暫不支援直接解析。請在 Anki 中改用「匯出 → 純文字（TXT/CSV）」後再匯入。'
      );
    }
    throw new Error('無法在 .apkg 檔案中找到 Anki 資料庫（collection.anki21 / collection.anki2）。');
  }

  const dbBytes = await dbEntry.async('uint8array');
  const initSqlJs = (await import('sql.js')).default;

  const wasmUrls = [
    'https://cdn.jsdelivr.net/npm/sql.js@1.12.0/dist/sql-wasm.wasm',
    'https://unpkg.com/sql.js@1.12.0/dist/sql-wasm.wasm',
  ];
  let wasmBinary: ArrayBuffer | undefined;
  for (const url of wasmUrls) {
    try {
      const res = await fetch(url);
      if (res.ok) {
        wasmBinary = await res.arrayBuffer();
        break;
      }
    } catch {
      // try next CDN
    }
  }
  if (!wasmBinary) {
    throw new Error('無法載入 SQLite WASM 解析元件，請確認網路連線後重試。');
  }

  const SQL = await initSqlJs({ wasmBinary });

  const db = new SQL.Database(dbBytes);
  try {
    const result = db.exec('SELECT flds FROM notes');
    if (!result || result.length === 0) return '';

    const rows = result[0].values;
    const lines: string[] = [];
    const seen = new Set<string>();

    for (const row of rows) {
      const flds = String(row[0] ?? '');
      const parts = flds.split('\x1f');
      if (parts.length < 2) continue;

      const rawFront = cleanAnkiFront(parts[0]);
      const rawBack = cleanAnkiBack(parts[1]);
      if (!rawFront || !rawBack) continue;

      const { term, pos } = sanitizeTermAndPos(rawFront, '');
      if (!term || !/[a-zA-Z]/.test(term)) continue;

      // 若 back 開頭帶有詞性縮寫（如 "n. 干早..."），拆出來當 pos
      let finalPos = pos;
      let finalDef = rawBack;
      const backPosMatch = finalDef.match(
        /^(n\.|v\.|vt\.|vi\.|adj\.|adv\.|prep\.|conj\.|pron\.|phr\.|aux\.|interj\.)\s+([\s\S]+)$/i
      );
      if (backPosMatch) {
        if (!finalPos) finalPos = backPosMatch[1].toLowerCase();
        finalDef = backPosMatch[2].trim();
      }

      const key = term.toLowerCase();
      if (seen.has(key) || !finalDef) continue;
      seen.add(key);

      lines.push(`${term}\t${finalPos || 'n.'}\t${finalDef}`);
    }

    return lines.join('\n');
  } finally {
    db.close();
  }
}
