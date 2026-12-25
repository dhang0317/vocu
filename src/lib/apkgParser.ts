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
export async function extractTextFromApkgFile(
  file: File,
  onStatus?: (msg: string) => void
): Promise<string> {
  const report = async (msg: string) => {
    onStatus?.(msg);
    await new Promise((r) => setTimeout(r, 16));
  };

  await report(`正在讀取 .apkg（${(file.size / 1024).toFixed(0)} KB）...`);
  const JSZip = (await import('jszip')).default;
  const arrayBuffer = await file.arrayBuffer();

  await report('正在解壓縮 .apkg 封包...');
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

  await report('正在擷取資料庫...');
  const dbBytes = await dbEntry.async('uint8array');

  await report('正在載入 SQLite 解析元件...');

  type InitSqlJsFn = (config?: { wasmBinary?: ArrayBuffer }) => Promise<{
    Database: new (data: Uint8Array) => {
      exec: (sql: string) => Array<{ values: unknown[][] }>;
      close: () => void;
    };
  }>;

  const win = window as unknown as { initSqlJs?: InitSqlJsFn };
  if (!win.initSqlJs) {
    const jsUrls = [
      'https://cdn.jsdelivr.net/npm/sql.js@1.12.0/dist/sql-wasm.js',
      'https://unpkg.com/sql.js@1.12.0/dist/sql-wasm.js',
    ];
    let loaded = false;
    for (const url of jsUrls) {
      try {
        await new Promise<void>((resolve, reject) => {
          const s = document.createElement('script');
          s.src = url;
          s.async = true;
          const timer = setTimeout(() => {
            s.remove();
            reject(new Error('timeout'));
          }, 12000);
          s.onload = () => {
            clearTimeout(timer);
            resolve();
          };
          s.onerror = () => {
            clearTimeout(timer);
            s.remove();
            reject(new Error('error'));
          };
          document.head.appendChild(s);
        });
        if (win.initSqlJs) {
          loaded = true;
          break;
        }
      } catch {
        // try next CDN
      }
    }
    if (!loaded || !win.initSqlJs) {
      throw new Error('無法載入 SQLite JS 解析元件，請確認網路連線後重試。');
    }
  }

  const wasmUrls = [
    'https://cdn.jsdelivr.net/npm/sql.js@1.12.0/dist/sql-wasm.wasm',
    'https://unpkg.com/sql.js@1.12.0/dist/sql-wasm.wasm',
  ];
  let wasmBinary: ArrayBuffer | undefined;
  for (const url of wasmUrls) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (res.ok) {
        wasmBinary = await res.arrayBuffer();
        break;
      }
    } catch {
      // try next CDN
    } finally {
      clearTimeout(timer);
    }
  }
  if (!wasmBinary) {
    throw new Error('無法載入 SQLite WASM 解析元件（連線逾時或被阻擋），請稍後重試。');
  }

  const SQL = await win.initSqlJs({ wasmBinary });

  const db = new SQL.Database(dbBytes);
  try {
    const result = db.exec('SELECT flds FROM notes');
    if (!result || result.length === 0) return '';

    const rows = result[0].values;
    await report(`正在整理 ${rows.length} 筆單字卡...`);
    const lines: string[] = [];
    const seen = new Set<string>();

    for (const row of rows) {
      const flds = String(row[0] ?? '');
      const parts = flds.split('\x1f');
      if (parts.length < 2) continue;

      const rawFront = cleanAnkiFront(parts[0]);
      // 部分 Anki 牌組的 parts[1] 可能是音標／標籤，自動往後找真正含中文釋義的欄位
      let rawBack = '';
      for (let i = 1; i < parts.length; i++) {
        const plain = stripHtml(parts[i]);
        if (!plain) continue;
        // 略過純標籤／音標欄（如 "outstanding [aʊt'stændɪŋ] (高研四六托 4000/2714 -K3)"）
        const withoutTags = plain
          .replace(/\[[^\]]*\]/g, ' ')
          .replace(/[（(][^）)]*(?:研四六|托雅|高研|四六|\d+\/\d+)[^）)]*[）)]/g, ' ')
          .trim();
        if (!/[\u4e00-\u9fff]/.test(withoutTags)) continue;
        rawBack = cleanAnkiBack(parts[i]);
        if (rawBack && /[\u4e00-\u9fff]/.test(rawBack)) break;
      }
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
