import * as OpenCC from 'opencc-js';

let converter: ((text: string) => string) | null = null;

/**
 * 將簡體中文轉為台灣正體與常用詞彙（OpenCC s2twp）。
 * 延遲初始化一次並快取，無外部 API 依賴。
 */
export function toTraditionalTW(text: string): string {
  const input = text || '';
  if (!input || !/[\u4e00-\u9fff]/.test(input)) return input;
  try {
    if (!converter) {
      converter = OpenCC.Converter({ from: 'cn', to: 'twp' });
    }
    return converter(input);
  } catch {
    return input;
  }
}
