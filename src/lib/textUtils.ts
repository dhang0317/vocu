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
  // 截斷句尾冗餘的片語釋義說明（如「S + had scarcely + p.p. + when-子句 表示「一……就……」。」）
  text = text.replace(
    /(?:^|([。！？；]))\s*[^。！？\n]*[A-Za-z][^。！？\n]*?(?:表示|意指|意思(?:是|為)|指的是|是指|即|為)\s*[「『"'（(][^」』"'）)]+[」』"'）)]。?\s*$/u,
    (_, punct) => punct || ''
  );

  if (options?.stripPrefix) {
    text = text
      .replace(/^(?:[\[【]\s*第?\s*\d+\s*題?\s*[\]】]\s*)+/u, '')
      .replace(/^(?:整句翻譯|句子翻譯|中文翻譯|中譯|翻譯|句意|原句中譯)\s*[：:]\s*/u, '');
  }

  return text.trim();
}

/**
 * 將單字／片語正規化為「核心比對鍵」，忽略大小寫、開頭冠詞、文法佔位符
 * （sb / sth / ... / + / -子句）與連字號／標點差異。
 */
export function normalizePhraseKey(raw: string): string {
  if (!raw) return '';
  let s = raw.toLowerCase();
  // 移除常見中文文法標註（例如「-子句」「子句」）
  s = s.replace(/[-－]?\s*子句/g, ' ');
  // 將連字號直接接合（V-ing -> ving），避免被拆成兩個 token
  s = s.replace(/([a-z])-([a-z])/g, '$1$2');
  // 縮寫去點（p.p. -> pp, e.g. -> eg）
  s = s.replace(/([a-z])\.(?=[a-z]|\b)/g, '$1');
  // 移除文法佔位符
  s = s.replace(/\b(?:sb's|one's|sb|sth|someone|something)\b/g, ' ');
  // 移除省略號、加號、斜線與其他非字母數字字元
  s = s.replace(/[+~/\\.,;:!?'"`…—–\-()\[\]{}]/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  // 移除開頭冠詞（a / an / the）
  s = s.replace(/^(?:a|an|the)\s+/g, '').trim();
  return s;
}

/**
 * 回傳單字／片語的所有等價核心比對鍵：
 * 同時包含「移除括號內容」與「保留括號內文字」兩種版本，
 * 讓 "from the cradle to the grave" 與 "from (the) cradle to the grave" 都能互相命中。
 */
export function getCanonicalPhraseKeys(raw: string): string[] {
  if (!raw) return [];
  const keys = new Set<string>();
  const withoutParens = normalizePhraseKey(raw.replace(/\([^)]*\)/g, ' '));
  const withParens = normalizePhraseKey(raw);
  if (withoutParens) keys.add(withoutParens);
  if (withParens) keys.add(withParens);
  return Array.from(keys);
}


/** 清理釋義：移除混入的其他單字條目（英文 + 中文）、尾端多餘數字標籤，並合併 CJK 間多餘空白 */
export function sanitizeDefinition(raw: string): string {
  let d = (raw || '').trim();
  // 截斷「中文 後接英文單字 再接中文」的混入條目
  const m = d.match(/^([\s\S]*?[\u4e00-\u9fff；，、）)])\s+[A-Za-z][A-Za-z\-']*(?:\s+[A-Za-z][A-Za-z\-']*)?\s+[\u4e00-\u9fff]/);
  if (m) d = m[1].trim();
  // 移除中文／括號後方混入的孤立數字（例如分級標籤「500」「700」「900」或頁碼）
  d = d.replace(/([\u4e00-\u9fff；，、）)])\s+\d+(?:\s*[-~～]\s*\d+)?\s*$/u, '$1');
  // 合併 CJK 之間的空白
  d = d.replace(/([\u4e00-\u9fff；，、（）])\s+(?=[\u4e00-\u9fff；，、（）])/g, '$1');
  return d.trim();
}
