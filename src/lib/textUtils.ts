import { toTraditionalTW } from './zhConvert';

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


/** 清理釋義：移除混入的其他單字條目（英文 + 中文）、分級數字標籤（如 500 / 850+），並合併 CJK 間多餘空白 */
export function sanitizeDefinition(
  raw: string,
  options?: { stripExample?: boolean }
): string {
  let d = (raw || '').trim();
  // 若有「分級標籤 + 英文例句」（如「850+ All contractors must adhere...」），視選項保留或截斷例句
  if (options?.stripExample) {
    d = d.replace(
      /([\u4e00-\u9fff；，、）)])\s+\d+(?:\s*[-~～]\s*\d+)?\+?(?:\s+[A-Z][\s\S]*)?$/u,
      '$1'
    );
    if (d.length <= 400) {
      const exMatch = d.match(
        /^([^\n]{1,120}?)\s+([A-Z][^\u4e00-\u9fff?.!]{3,180}[?.!])(?:\s+([\s\S]*))?$/
      );
      if (exMatch) d = exMatch[1].trim();
    }
  } else {
    // 若後面跟著英文例句，只移除中間的分級標籤數字（如「850+」），保留例句供單字卡拆出
    d = d.replace(
      /([\u4e00-\u9fff；，、）)])\s+\d+(?:\s*[-~～]\s*\d+)?\+?\s+(?=[A-Z])/u,
      '$1 '
    );
  }
  // 截斷「中文 後接英文單字 + 詞性標記 [n.]/(v.) + 中文」的混入條目（例如：坦白 pace [n.] 步調 outdoor [adj.] 戶外的）
  const mPos = d.match(
    /^([\s\S]*?[\u4e00-\u9fff；，、）)])\s+[A-Za-z][A-Za-z\-']{1,}(?:\s+[A-Za-z][A-Za-z\-']{1,})?\s*[\[(](?:n|v|vt|vi|adj|adv|prep|conj|pron|interj|art|aux|num|phr|det|abbr)[a-z./\s]*[\])]\s*[\u4e00-\u9fff]/i
  );
  if (mPos) d = mPos[1].trim();
  // 截斷「中文 後接英文單字 再接中文」的混入條目（排除 A / B / sb / sth 等常見片語佔位符）
  const m = d.match(
    /^([\s\S]*?[\u4e00-\u9fff；，、）)])\s+(?!(?:sb|sth|adj|adv|etc|one)\b)[A-Za-z][A-Za-z\-']{2,}(?:\s+[A-Za-z][A-Za-z\-']{2,})?\s+[\u4e00-\u9fff]/i
  );
  if (m) d = m[1].trim();
  // 移除中文／括號後方混入的孤立數字標籤（例如「500」「700」「850+」「900+」或頁碼）
  d = d.replace(/([\u4e00-\u9fff；，、）)])\s+\d+(?:\s*[-~～]\s*\d+)?\+?\s*$/u, '$1');
  // 移除句尾或括號內混入的 AI／編輯備註（如「（已收錄？跳過改用 couch）」）
  d = d.replace(/\s*[（(][^）)]*(?:已收錄|跳過|改用|重複收錄|略過)[^）)]*[）)]/g, '');
  // 移除括號內的英文同義詞提示（如「（＊puncture；penetrate）」「（unite）」）
  d = d.replace(/\s*[（(]\s*[＊*]?\s*[a-zA-Z][a-zA-Z\s;,，；\-']*\s*[）)]/g, '');
  // 統一半形括號與逗號為全形（）與；
  d = d
    .replace(/\s*\(\s*([^)]+?)\s*\)\s*/g, '（$1）')
    .replace(/\s*[,，]\s*/g, '；')
    .replace(/[；;]{2,}/g, '；')
    .replace(/^\s*[；;]+|[；;]+\s*$/g, '');
  // 移除句尾黏著的中文分級標籤（如「煩躁的中級」「不計其數的中高級」）
  d = d.replace(/([\u4e00-\u9fff；，、）)])\s*(?:中高級|初級|中級|高級|優級)\s*$/u, '$1');
  // 合併 CJK 之間的空白
  d = d.replace(/([\u4e00-\u9fff；，、（）])\s+(?=[\u4e00-\u9fff；，、（）])/g, '$1');
  return d.trim();
}

const FULL_POS_MAP: Record<string, string> = {
  noun: 'n.',
  verb: 'v.',
  adjective: 'adj.',
  adverb: 'adv.',
  preposition: 'prep.',
  conjunction: 'conj.',
  pronoun: 'pron.',
  interjection: 'interj.',
  phrase: 'phr.',
  auxiliary: 'aux.',
};

/** 清理單字標題中混入的詞性（縮寫如 n./v. 或全拼如 noun/verb）與後方中文，並修正預設詞性 */
export function sanitizeTermAndPos(
  rawTerm: string,
  rawPos?: string
): { term: string; pos: string } {
  const original = (rawTerm || '').trim();
  let term = original;
  let extractedPos = '';

  const posToken =
    '(?:n\\.|v\\.|vt\\.|vi\\.|adj\\.|adv\\.|prep\\.|conj\\.|pron\\.|phr\\.|aux\\.|interj\\.|noun|verb|adjective|adverb|preposition|conjunction|pronoun|interjection|phrase|auxiliary)';
  const posMatch = term.match(
    new RegExp(`\\s+(${posToken}(?:\\s*[/,]\\s*${posToken})*)(?:\\s|$)[\\s\\S]*$`, 'i')
  );
  if (posMatch && posMatch.index !== undefined) {
    extractedPos = posMatch[1]
      .split(/\s*[/,]\s*/)
      .map((part) => {
        const key = part.toLowerCase();
        return FULL_POS_MAP[key] || key;
      })
      .join('/');
    term = term.slice(0, posMatch.index).trim();
  }

  term = term.replace(/\s+[\u4e00-\u9fff][\s\S]*$/, '').trim() || original;

  const existingPos = (rawPos || '').trim();
  const pos =
    extractedPos && (!existingPos || existingPos.toLowerCase() === 'n.')
      ? extractedPos
      : existingPos;

  return { term, pos };
}

/**
 * 統一的單字條目正規化管線（供手動匯入、PDF、APKG、CSV/JSON 與顯示層共用）：
 * 1. 移除 HTML、音標、音效標記、Anki 雜訊段落與開頭編號
 * 2. 抽取縮寫或全拼詞性（如 verb → v.）並校正預設詞性
 * 3. 清理釋義中的分級標籤（500 / 850+）、混入的其他單字條目與多餘 CJK 空白
 */
export function normalizeVocabEntry(input: {
  term: string;
  pos?: string;
  definition: string;
}): { term: string; pos: string; definition: string } | null {
  const stripBasicNoise = (raw: string) =>
    (raw || '')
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

  const rawTerm = stripBasicNoise(input.term)
    .replace(/^(?:\(\d+\)|\d+[\.\):、]|[•●▪▸\-*])\s+/, '')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\/([^/\s][^/]*)\/(?=\s|$)/g, (match, phonetic: string) =>
      /[ˈˌːˑəɪʊɛɔæɑʌɜɝɚŋθðʃʒɹɾɫʔɒɐɨʉɯɤɵœøʏɲɳʎʁχħʕ]/u.test(phonetic) ? ' ' : match
    )
    .replace(/[（(][^）)]*(?:研四六|托雅|高研|四六|TOEIC|\d+\/\d+)[^）)]*[）)]/gi, ' ')
    .replace(/^["']|["']$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  const rawDef = stripBasicNoise(input.definition)
    .replace(/(?:分布|分佈)\s*[：:][\s\S]*$/u, '')
    .replace(/[【\[]\s*(?:记|記|助记|助記|例|词源|詞源|辨析|派|同|反)\s*[】\]][\s\S]*$/u, '')
    .replace(/(?:→|->)\s*(?:词源|詞源)[\s\S]*$/u, '')
    .replace(/^["']|["']$/g, '')
    .trim();

  const { term, pos: cleanedPos } = sanitizeTermAndPos(rawTerm, input.pos);
  if (!term || !/[a-zA-Z]/.test(term)) return null;

  let pos = cleanedPos;
  let definition = sanitizeDefinition(rawDef, { stripExample: true });

  // 若釋義開頭帶有詞性縮寫（如 "adj. 一絲不苟的"），拆出來補進 pos
  const leadPos = definition.match(
    /^(n\.|v\.|vt\.|vi\.|adj\.|adv\.|prep\.|conj\.|pron\.|phr\.|aux\.|interj\.)\s+([\s\S]+)$/i
  );
  if (leadPos) {
    if (!pos || pos.toLowerCase() === 'n.') pos = leadPos[1].toLowerCase();
    definition = leadPos[2].trim();
  }

  if (!definition) return null;
  return { term, pos: pos || 'n.', definition: toTraditionalTW(definition) };
}


