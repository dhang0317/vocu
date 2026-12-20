/**
 * 從題庫 explanation 欄位中剝除寫死的選項解析、考點說明等測驗用區塊，
 * 只保留乾淨的整句中文翻譯與語境說明，供單字卡與即時生成選項釋義的選擇題共用。
 */
export function cleanSentenceTranslation(
  raw: string,
  options?: { stripPrefix?: boolean }
): string {
  if (!raw) return '';
  let text = raw.trim();

  // 截斷選擇題選項解析、選項釋義、考點說明等與單句翻譯無關的區塊
  text = text.replace(
    /[\s\n|｜—－]*((?:各?選項(?:解析|釋義|說明)|其他選項|干擾項|本題考點|解題關鍵|考點解析|解析)\s*[：:][\s\S]*)$/u,
    ''
  );
  // 若殘留 (A) ... (B) ... 類型的選項列舉也一併截斷
  text = text.replace(/[\s\n]*[（(]A[）)][\s\S]*$/u, '');

  if (options?.stripPrefix) {
    text = text.replace(/^(?:整句翻譯|句子翻譯|中文翻譯|中譯|翻譯|句意|原句中譯)\s*[：:]\s*/u, '');
  }

  return text.trim();
}
