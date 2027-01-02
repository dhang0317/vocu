import { toTraditionalTW } from '@/lib/zhConvert';
import { normalizeVocabEntry } from './textUtils';

export interface ParsedVocabEntry {
  term: string;
  pos: string;
  definition: string;
}

const POS_REGEX =
  /\b(n\.|v\.|vt\.|vi\.|adj\.|adv\.|prep\.|conj\.|pron\.|interj\.|phr\.|aux\.|art\.|num\.|n\.\/v\.|v\.\/n\.|adj\.\/adv\.|n|v|vt|vi|adj|adv|prep|conj|phr)\b/i;

function isValidPosList(raw: string): boolean {
  const tokens = raw.split(/[,/\s]+/).map((t) => t.trim()).filter(Boolean);
  return tokens.length > 0 && tokens.every((t) => POS_REGEX.test(t));
}

function splitCsvLine(line: string): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

function isHeaderOrNoise(line: string): boolean {
  const lower = line.toLowerCase().trim();
  if (!lower) return true;
  if (/^(?:page\s*\d+|-\s*\d+\s*-|\d+)$/i.test(lower)) return true;
  if (/^(?:term|word|vocabulary|單字|字詞)[,\t|]/i.test(lower)) return true;
  if (/^[\|\-\s:=]+$/.test(lower)) return true;
  return false;
}

export function parseVocabText(rawText: string): ParsedVocabEntry[] {
  const trimmed = rawText.trim();
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      const arr = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.words)
          ? parsed.words
          : null;
      if (arr) {
        const jsonEntries: ParsedVocabEntry[] = [];
        const jsonSeen = new Set<string>();
        for (const item of arr) {
          if (!item || typeof item !== 'object') continue;
          const obj = item as Record<string, unknown>;
          const term = String(obj.term || obj.word || '').trim();
          const definition = String(obj.definition || obj.meaning || obj.zh || '').trim();
          const pos = String(obj.pos || 'n.').trim() || 'n.';
          if (!term || !definition) continue;
          const normalized = normalizeVocabEntry({ term, pos, definition: toTraditionalTW(definition) });
          if (!normalized) continue;
          const key = normalized.term.toLowerCase();
          if (jsonSeen.has(key)) continue;
          jsonSeen.add(key);
          jsonEntries.push(normalized);
        }
        if (jsonEntries.length > 0) return jsonEntries;
      }
    } catch {
      // Fallback to line-based text/CSV parsing
    }
  }

  const cleanText = rawText.replace(/^\uFEFF/, '');
  const lines = cleanText.split(/\r?\n/);
  const entries: ParsedVocabEntry[] = [];
  const seen = new Set<string>();
  const pushNormalized = (term: string, pos: string, definition: string) => {
    const normalized = normalizeVocabEntry({ term, pos, definition });
    if (!normalized) return;
    const key = normalized.term.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      entries.push(normalized);
    }
  };

  // Header-aware multi-column CSV detection (e.g. "level","set","word","pos","zh",...)
  const firstNonEmptyIdx = lines.findIndex((l) => l.trim().length > 0);
  if (firstNonEmptyIdx >= 0 && lines[firstNonEmptyIdx].includes(',')) {
    const headerCols = splitCsvLine(lines[firstNonEmptyIdx]).map((c) =>
      c.replace(/^["']|["']$/g, '').trim().toLowerCase()
    );
    const termIdx = headerCols.findIndex((c) =>
      ['word', 'term', 'vocabulary', 'vocab', 'english', 'en', '單字', '字詞'].includes(c)
    );
    const defIdx = headerCols.findIndex((c) =>
      ['zh', 'definition', 'meaning', 'chinese', 'translation', '中文', '釋義', '解釋'].includes(c)
    );
    const posIdx = headerCols.findIndex((c) =>
      ['pos', 'part_of_speech', 'partofspeech', '詞性'].includes(c)
    );
    if (termIdx >= 0 && defIdx >= 0) {
      for (let i = firstNonEmptyIdx + 1; i < lines.length; i++) {
        const raw = lines[i].trim();
        if (!raw) continue;
        const cols = splitCsvLine(raw).map((c) => c.replace(/^["']|["']$/g, '').trim());
        const term = cols[termIdx] || '';
        const definition = cols[defIdx] || '';
        const pos = (posIdx >= 0 ? cols[posIdx] : '') || 'n.';
        if (!term || !definition || !/[a-zA-Z]/.test(term)) continue;
        pushNormalized(term, pos, definition);
      }
      if (entries.length > 0) return entries;
    }
  }

  for (let idx = 0; idx < lines.length; idx++) {
    let line = lines[idx].trim();
    if (!line || isHeaderOrNoise(line)) continue;

    // Strip leading markdown table pipes
    if (line.startsWith('|') && line.endsWith('|')) {
      line = line.slice(1, -1).trim();
    }

    // Strip leading list numbering or bullets: "1. ", "12) ", "(1) ", "• ", "- ", "* "
    line = line
      .replace(/^(?:\(\d+\)|\d+[\.\):、]|[•●▪▸\-*])\s+/, '')
      .trim();
    if (!line || isHeaderOrNoise(line)) continue;

    // Multi-line PDF format: Line 1 = "agenda (n.)", Line 2 = "議程"
    const multiLineHeader = line.match(
      /^([a-zA-Z][a-zA-Z0-9\s\-'/]+?)\s*[（(]\s*([a-zA-Z./\s]+)\s*[）)]\s*$/
    );
    if (multiLineHeader && POS_REGEX.test(multiLineHeader[2])) {
      let nextIdx = idx + 1;
      while (nextIdx < lines.length && !lines[nextIdx].trim()) nextIdx++;
      const nextLine = nextIdx < lines.length ? lines[nextIdx].trim() : '';
      if (nextLine && /[\u4e00-\u9fff]/.test(nextLine) && !/^[a-zA-Z]/.test(nextLine)) {
        const term = multiLineHeader[1].trim();
        const pos = multiLineHeader[2].trim();
        if (term) pushNormalized(term, pos, nextLine);
        idx = nextIdx;
        continue;
      }
    }

    // Multi-entry line: e.g. "observe [v.] 觀察 lecture [n., v.] 演講；斥責"
    // or "rescue [v., n.] 搜救 pave the way for [phr.] 為 ... 創造條件"
    const multiEntryMatches = Array.from(
      line.matchAll(/([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ0-9\s\-'/.]*?)\s*[\[(]\s*([a-zA-Z./,\s]+)\s*[\])]\s*/g)
    ).filter((m) => isValidPosList(m[2]));
    if (multiEntryMatches.length >= 2) {
      let pushedAny = false;
      for (let mIdx = 0; mIdx < multiEntryMatches.length; mIdx++) {
        const m = multiEntryMatches[mIdx];
        const mTerm = m[1].trim();
        const mPos = m[2].trim();
        const defStart = (m.index ?? 0) + m[0].length;
        const defEnd =
          mIdx + 1 < multiEntryMatches.length
            ? (multiEntryMatches[mIdx + 1].index ?? line.length)
            : line.length;
        const mDef = line.slice(defStart, defEnd).trim();
        if (mTerm && mDef && /[\u4e00-\u9fff]/.test(mDef)) {
          pushNormalized(mTerm, mPos, mDef);
          pushedAny = true;
        }
      }
      if (pushedAny) continue;
    }

    let term = '';
    let pos = '';
    let definition = '';

    // 1. Delimiter-based: pipe | or tab \t
    if (line.includes('|') || line.includes('\t')) {
      const sep = line.includes('|') ? '|' : '\t';
      const cols = line.split(sep).map((c) => c.trim()).filter(Boolean);
      if (cols.length >= 3) {
        term = cols[0];
        pos = cols[1];
        definition = cols.slice(2).join(' ');
      } else if (cols.length === 2) {
        term = cols[0];
        const second = cols[1];
        const posMatch = second.match(/^(\(?[a-z./]+\.?\)?)\s+(.+)$/i);
        if (posMatch && POS_REGEX.test(posMatch[1])) {
          pos = posMatch[1].replace(/[()]/g, '');
          definition = posMatch[2].trim();
        } else {
          definition = second;
        }
      }
    }
    // 2. CSV (comma-separated, only if it looks like CSV columns and not a line with commas inside [pos]/(pos))
    else if (
      line.includes(',') &&
      !/[\[(][^\])]*,[^\])]*[\])]/.test(line) &&
      splitCsvLine(line).length >= 2 &&
      /[a-zA-Z]/.test(splitCsvLine(line)[0])
    ) {
      const cols = splitCsvLine(line).filter(Boolean);
      if (cols.length >= 3 && POS_REGEX.test(cols[1])) {
        term = cols[0];
        pos = cols[1];
        definition = cols.slice(2).join(', ');
      } else if (cols.length >= 2 && /[\u4e00-\u9fff]/.test(cols.slice(1).join(''))) {
        term = cols[0];
        const rest = cols.slice(1).join(', ');
        const posMatch = rest.match(/^(\(?[a-z./]+\.?\)?)\s+(.+)$/i);
        if (posMatch && POS_REGEX.test(posMatch[1])) {
          pos = posMatch[1].replace(/[()]/g, '');
          definition = posMatch[2].trim();
        } else {
          definition = rest;
        }
      }
    }

    // 3. Fallback: natural text / PDF line ("word (n.) 中文", "word [adj., n.] 中文", "word - n. 中文", "word: 中文", "word 中文")
    if (!term || !definition) {
      // Split at first CJK character
      const cjkIdx = line.search(/[\u4e00-\u9fff]/);
      if (cjkIdx > 0) {
        let left = line.slice(0, cjkIdx).trim();
        const right = line.slice(cjkIdx).trim();

        // Strip trailing separators from left: ":", "-", "—", "=", "/"
        left = left.replace(/[\s:\-—=–/]+$/, '').trim();

        // Extract POS from end of left: e.g. "abandon (v.)", "abandon [vt.]", "funeral [adj., n.]", or "abandon v."
        const bracketPos = left.match(/[\(\[]\s*([a-z./,\s]+\.?)\s*[\)\]]\s*$/i);
        if (
          bracketPos &&
          bracketPos[1]
            .split(/[,/\s]+/)
            .filter(Boolean)
            .every((p) => POS_REGEX.test(p))
        ) {
          pos = bracketPos[1].trim();
          left = left.slice(0, bracketPos.index).replace(/[\s:\-—=–]+$/, '').trim();
        } else {
          const inlinePos = left.match(/\s+([a-z./]+\.?)\s*$/i);
          if (inlinePos && POS_REGEX.test(inlinePos[1])) {
            pos = inlinePos[1].trim();
            left = left.slice(0, inlinePos.index).replace(/[\s:\-—=–]+$/, '').trim();
          }
        }

        // Remove phonetic transcriptions like /əˈbændən/ or [əˈbændən]
        left = left.replace(/\/[^/]+\/|\[[^\]]+\]/g, '').trim();

        term = left;
        definition = right;
      }
    }

    term = term.replace(/^["']|["']$/g, '').trim();
    pos = pos.replace(/^["']|["']$/g, '').trim();
    definition = definition.replace(/^["']|["']$/g, '').trim();

    if (term && definition && /[a-zA-Z]/.test(term)) {
      // Split concatenated multi-entry lines while ignoring A / B / sb / sth placeholders
      const segments = definition.split(
        /(?<=[\u4e00-\u9fff；，、）)])\s+(?=(?!(?:sb|sth|adj|adv|etc|one)\b)[A-Za-z][A-Za-z\-']{2,}(?:\s+[A-Za-z][A-Za-z\-']{2,})*\s+(?:[\[(][^\])]+[\])]\s+)?[\u4e00-\u9fff])/i
      );
      if (segments.length > 1) {
        pushNormalized(term, pos, segments[0]);
        for (let s = 1; s < segments.length; s++) {
          const seg = segments[s].trim();
          const cjkPos = seg.search(/[\u4e00-\u9fff]/);
          if (cjkPos > 0) {
            let segTerm = seg.slice(0, cjkPos).replace(/[\s:\-—=–/]+$/, '').trim();
            let segPos = '';
            const bp = segTerm.match(/[\(\[]\s*([a-z./,\s]+\.?)\s*[\)\]]\s*$/i);
            if (bp && bp[1].split(/[,/\s]+/).filter(Boolean).every((p) => POS_REGEX.test(p))) {
              segPos = bp[1].trim();
              segTerm = segTerm.slice(0, bp.index).replace(/[\s:\-—=–]+$/, '').trim();
            }
            pushNormalized(segTerm, segPos, seg.slice(cjkPos));
          }
        }
      } else {
        pushNormalized(term, pos, definition);
      }
    }
  }

  return entries;
}

export async function extractTextFromPdfFile(file: File): Promise<string> {
  const pdfjsLib = await import('pdfjs-dist');
  pdfjsLib.GlobalWorkerOptions.workerSrc = `https://unpkg.com/pdfjs-dist@${pdfjsLib.version}/build/pdf.worker.min.mjs`;

  const arrayBuffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  const pageTexts: string[] = [];

  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();

    // Group text items by Y coordinate to reconstruct lines accurately
    const linesByY = new Map<number, Array<{ x: number; str: string }>>();
    for (const item of content.items) {
      if (!('str' in item) || !item.str.trim()) continue;
      const transform = item.transform as number[];
      const x = transform[4];
      const y = Math.round(transform[5] / 3) * 3; // 3px tolerance for same line
      if (!linesByY.has(y)) linesByY.set(y, []);
      linesByY.get(y)!.push({ x, str: item.str });
    }

    const sortedYs = Array.from(linesByY.keys()).sort((a, b) => b - a);
    const pageLines = sortedYs.map((y) =>
      linesByY
        .get(y)!
        .sort((a, b) => a.x - b.x)
        .map((i) => i.str)
        .join(' ')
    );
    pageTexts.push(pageLines.join('\n'));
  }

  return pageTexts.join('\n');
}
