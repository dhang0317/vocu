import * as OpenCC from 'opencc-js';

let converter: ((text: string) => string) | null = null;

const TW_FIXUPS: Array<[RegExp, string]> = [
  [/沒精打採/g, '沒精打采'],
  [/無精打採/g, '無精打采'],
  [/幹擾/g, '干擾'],
  [/幹預/g, '干預'],
  [/遠徵/g, '遠征'],
  [/花崗巖/g, '花崗岩'],
  [/巖層/g, '岩層'],
  [/準許/g, '准許'],
  [/資料機/g, '數據機'],
];

/**
 * 將簡體中文轉為台灣正體與常用詞彙（OpenCC s2twp），並修正常見的過度轉換詞。
 * 延遲初始化一次並快取，無外部 API 依賴。
 */
export function toTraditionalTW(text: string): string {
  const input = text || '';
  if (!input || !/[\u4e00-\u9fff]/.test(input)) return input;
  try {
    if (!converter) {
      converter = OpenCC.Converter({ from: 'cn', to: 'twp' });
    }
    let out = converter(input);
    for (const [pattern, replacement] of TW_FIXUPS) {
      out = out.replace(pattern, replacement);
    }
    return out;
  } catch {
    return input;
  }
}
