import { NextRequest, NextResponse } from 'next/server';
import {
  loadWorkspaceFromFirestore,
  saveWorkspaceToFirestore,
  updateWorkspaceTransaction,
  saveMcpQuizzesToSubcollection,
  deleteMcpQuizzesFromSubcollection,
  loadMcpQuizzesFromSubcollection,
  migrateLegacyQuizzesToBuckets,
} from '@/lib/firestoreSync';
import {
  INITIAL_WORD_SETS,
  INITIAL_WORDS,
  INITIAL_PRACTICE_LOGS,
  INITIAL_QUIZ_BANK,
  INITIAL_USER_SETTINGS,
} from '@/lib/seedData';
import { analyzeWordPriority, getSentenceComplexity } from '@/lib/quizEngine';
import { computeQuestionHash } from '@/lib/masking';
import { buildTermSet, validateQuizAgainstTerms } from '@/lib/quizValidation';
import { getCanonicalPhraseKeys } from '@/lib/textUtils';
import { QuizItem } from '@/types/vocu';

export const maxDuration = 30;

function normalizePhraseFormula(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[（(][^）)]*[）)]/g, ' ')
    .replace(/\b(?:sb\.|sth\.|sb|sth|someone|something|one's|oneself)\b/gi, ' ')
    .replace(/^(?:to|be)\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function getLemmaCandidates(raw: string): string[] {
  const t = raw.trim().toLowerCase();
  if (!t) return [];
  const cands = new Set<string>([t]);
  const normPhrase = normalizePhraseFormula(t);
  if (normPhrase) cands.add(normPhrase);

  const addInflections = (word: string) => {
    if (word.endsWith('ies') && word.length > 4) cands.add(word.slice(0, -3) + 'y');
    if (word.endsWith('ied') && word.length > 4) cands.add(word.slice(0, -3) + 'y');
    if (word.endsWith('es') && word.length > 3) cands.add(word.slice(0, -2));
    if (word.endsWith('s') && !word.endsWith('ss') && word.length > 3) cands.add(word.slice(0, -1));
    if (word.endsWith('ed') && word.length > 3) {
      const stem = word.slice(0, -2);
      cands.add(stem);
      cands.add(word.slice(0, -1));
      if (stem.length > 2 && stem[stem.length - 1] === stem[stem.length - 2]) {
        cands.add(stem.slice(0, -1));
      }
    }
    if (word.endsWith('ing') && word.length > 4) {
      const stem = word.slice(0, -3);
      cands.add(stem);
      cands.add(stem + 'e');
      if (stem.length > 2 && stem[stem.length - 1] === stem[stem.length - 2]) {
        cands.add(stem.slice(0, -1));
      }
    }
    if (word.endsWith('ier') && word.length > 4) cands.add(word.slice(0, -3) + 'y');
    if (word.endsWith('iest') && word.length > 5) cands.add(word.slice(0, -4) + 'y');
    if (word.endsWith('er') && word.length > 4) {
      cands.add(word.slice(0, -2));
      cands.add(word.slice(0, -1));
    }
    if (word.endsWith('est') && word.length > 5) {
      cands.add(word.slice(0, -3));
      cands.add(word.slice(0, -2));
    }
  };

  addInflections(t);
  if (normPhrase && normPhrase !== t) addInflections(normPhrase);
  return Array.from(cands);
}

function matchTermInMap<T>(
  tMap: Map<string, T> | undefined,
  termRaw: string,
  baseTermRaw?: string
): T | undefined {
  if (!tMap) return undefined;
  const baseKey = baseTermRaw ? baseTermRaw.trim().toLowerCase() : '';
  if (baseKey) {
    for (const cand of getLemmaCandidates(baseKey)) {
      const hit = tMap.get(cand);
      if (hit !== undefined) return hit;
    }
  }
  for (const cand of getLemmaCandidates(termRaw)) {
    const hit = tMap.get(cand);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

function resolveWordSet<T extends { id: string; title: string }>(
  wordSets: T[],
  rawInput: unknown
): T | null {
  const key = typeof rawInput === 'string' ? rawInput.trim() : '';
  if (!key) return null;
  const byId = wordSets.find((ws) => ws.id === key);
  if (byId) return byId;
  const lower = key.toLowerCase();
  return wordSets.find((ws) => ws.title.trim().toLowerCase() === lower) || null;
}

function normalizePosGroups(rawPos: unknown): string[] {
  const s = String(rawPos || '').trim().toLowerCase();
  if (!s) return [];
  const groups = new Set<string>();
  for (const tok of s.split(/[\/\s,;]+/)) {
    const clean = tok.replace(/\.$/, '').trim();
    if (!clean) continue;
    if (clean === 'vt' || clean === 'vi' || clean === 'v') groups.add('v');
    else if (clean === 'a' || clean === 'adj') groups.add('adj');
    else groups.add(clean);
  }
  return Array.from(groups);
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Mcp-Session-Id',
};

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

export async function GET() {
  return NextResponse.json(
    {
      name: 'vocu-mcp-server',
      version: '1.4.0',
      protocol: 'Model Context Protocol (JSON-RPC 2.0 over HTTP)',
      firebaseProjectId: 'vocu-f0d55',
      status: 'ready',
      tools: [
        'get_word_sets',
        'find_word',
        'get_weak_words',
        'get_used_words',
        'check_question_hash',
        'push_quiz_items',
        'update_quiz_items',
        'move_quiz_items',
        'audit_quiz_set_assignments',
        'get_quiz_items',
        'get_archived_quizzes',
        'audit_quiz_quality',
        'diff_word_sets',
        'delete_quiz_items',
        'create_word_set',
        'update_word_set',
        'delete_word_set',
        'add_words',
        'merge_word_sets',
        'migrate_quizzes_to_buckets',
        'update_words',
        'delete_words',
      ],
    },
    { headers: CORS_HEADERS }
  );
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { id, method, params } = body;

    if (method === 'initialize') {
      return NextResponse.json(
        {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: {
              tools: {},
            },
            serverInfo: {
              name: 'Vocu MCP Server',
              version: '1.2.0',
            },
          },
        },
        { headers: CORS_HEADERS }
      );
    }

    if (method === 'notifications/initialized') {
      return NextResponse.json({ jsonrpc: '2.0', id, result: {} }, { headers: CORS_HEADERS });
    }

    if (method === 'tools/list') {
      return NextResponse.json(
        {
          jsonrpc: '2.0',
          id,
          result: {
            tools: [
              {
                name: 'get_word_sets',
                description:
                  '讀取 Vocu 單字集與健康度統計（預設 excludeBelowDivider: true 排除分界線下舊集）。支援 fields: "compact"（最省 token，僅核心統計）| "summary"（預設，完整統計；當 unansweredQuizCount === quizCount 時會省略重複的 unansweredQuizCountsByType）| "full"（含 words 單字列表，向後相容 includeWords）。',
                inputSchema: {
                  type: 'object',
                  properties: {
                    setId: { type: 'string', description: '選填：指定單字集 ID 或精確名稱（找不到會回傳錯誤）' },
                    fields: {
                      type: 'string',
                      enum: ['compact', 'summary', 'full'],
                      description: '選填：回傳欄位精簡度（compact = 僅核心統計；summary = 預設完整統計；full = 含 words 列表）',
                    },
                    setOffset: { type: 'number', description: '選填：單字集列表分頁起始位置，預設 0' },
                    setLimit: {
                      type: 'number',
                      description: '選填：單字集列表每頁筆數上限（未指定 setId 時若省略則沿用 limit，皆省略則不限）',
                    },
                    offset: { type: 'number', description: '選填：單字列表分頁起始位置，預設 0' },
                    limit: {
                      type: 'number',
                      description: '選填：單字列表每頁筆數上限（未指定 setId 且未指定 setLimit 時，亦同步套用於單字集列表）',
                    },
                    includeWords: {
                      type: 'boolean',
                      description: '選填（向後相容別名）：是否回傳 words 陣列；未傳 fields 時生效',
                    },
                    excludeBelowDivider: {
                      type: 'boolean',
                      description: '選填：未指定 setId 時是否排除首頁分界線之下（belowDivider: true）的舊單字集，預設 true（若需全覽請傳 false）',
                    },
                  },
                },
              },
              {
                name: 'find_word',
                description:
                  '跨所有單字集快速搜尋單字、片語或中文釋義關鍵字（自動進行詞形還原與片語正規化），支援單筆 term 或批次 terms 陣列查詢，回傳所屬單字集與各題型題目數分布。',
                inputSchema: {
                  type: 'object',
                  properties: {
                    term: { type: 'string', description: '單筆搜尋：英文單字、片語（支援變化形）或中文釋義關鍵字' },
                    terms: {
                      type: 'array',
                      items: { type: 'string' },
                      description: '批次搜尋：一次查詢多個單字、片語或中文釋義關鍵字',
                    },
                  },
                },
              },
              {
                name: 'get_weak_words',
                description:
                  '讀取作答記錄並回傳「弱點優先」與「尚未測驗」的單字佇列，供 AI 助理出題。setId 支援 ID 或單字集名稱（找不到會明確報錯）；支援 wordsOnly（排除片語與專有名詞）、excludeUsedType（排除該題型已出過的單字）與 offset / limit 分頁。',
                inputSchema: {
                  type: 'object',
                  properties: {
                    setId: { type: 'string', description: '選填：指定單一單字集 ID 或名稱' },
                    setIds: {
                      type: 'array',
                      items: { type: 'string' },
                      description: '選填：一次指定多個單字集 ID 或名稱（例如 ["L7", "L8", "L9"]）',
                    },
                    limit: { type: 'number', description: '回傳筆數上限，預設 10' },
                    offset: { type: 'number', description: '選填：分頁起始位置，預設 0' },
                    wordsOnly: {
                      type: 'boolean',
                      description: '選填：只回傳單一小寫單字（排除片語、專有名詞與縮寫），適合出 letter_hint_cloze',
                    },
                    excludePhrases: {
                      type: 'boolean',
                      description: '選填：僅排除含空格的多字片語（保留大寫單字與縮寫如 DIY）',
                    },
                    excludeParenthetical: {
                      type: 'boolean',
                      description: '選填：排除含括號或不定代名詞佔位符的詞條（如 catch (one\'s) eye、see someone\'s point），保留一般固定片語與縮寫',
                    },
                    type: {
                      type: 'string',
                      enum: ['word_bank_cloze', 'multiple_choice_cloze', 'letter_hint_cloze'],
                      description: '選填：只計算指定題型的題數（與 quizType 相同，推薦使用）',
                    },
                    forQuizType: {
                      type: 'string',
                      enum: ['word_bank_cloze', 'multiple_choice_cloze', 'letter_hint_cloze'],
                      description: '選填：情境快捷參數；自動套用該題型適用的防呆過濾（letter_hint_cloze / word_bank_cloze 自動開啟 wordsOnly 與 excludeParenthetical；multiple_choice_cloze 自動開啟 excludeParenthetical）',
                    },
                    excludeUsedType: {
                      type: 'string',
                      enum: ['word_bank_cloze', 'multiple_choice_cloze', 'letter_hint_cloze'],
                      description: '選填（向後相容別名）：排除單一題型在題庫中已出過的單字',
                    },
                    excludeUsedTypes: {
                      type: 'array',
                      items: { type: 'string', enum: ['word_bank_cloze', 'multiple_choice_cloze', 'letter_hint_cloze'] },
                      description: '選填：一次排除多個已出過的題型（例如 ["multiple_choice_cloze", "letter_hint_cloze"]）',
                    },
                    excludeTypes: {
                      type: 'array',
                      items: { type: 'string', enum: ['word_bank_cloze', 'multiple_choice_cloze', 'letter_hint_cloze'] },
                      description: '選填：excludeUsedTypes 的別名',
                    },
                    targetTypes: {
                      type: 'array',
                      items: { type: 'string', enum: ['word_bank_cloze', 'multiple_choice_cloze', 'letter_hint_cloze'] },
                      description: '選填：指定目標題型陣列，依各單字缺少的目標題型數量（missingTypes.length）由多到少優先排序',
                    },
                    prioritizeLowQuizCount: {
                      type: 'boolean',
                      description: '選填：改以「題庫覆蓋率（題數由少到多）」優先排序，再依弱點層級排序，並於每筆回傳 quizCount',
                    },
                    maxQuizCount: {
                      type: 'number',
                      description: '選填：僅回傳題庫題數 <= maxQuizCount 的單字（例如 0 代表一題都沒有的字）',
                    },
                    quizType: {
                      type: 'string',
                      enum: ['word_bank_cloze', 'multiple_choice_cloze', 'letter_hint_cloze'],
                      description: '選填：搭配 prioritizeLowQuizCount / maxQuizCount 使用，只計算指定題型的題數',
                    },
                    pos: {
                      type: 'string',
                      description: '選填：依詞性篩選（如 n. / v. / adj. / adv.，自動相容 vt./vi. 與有無句點）',
                    },
                    random: {
                      type: 'boolean',
                      description: '選填：隨機抽樣候選單字；搭配 prioritizeLowQuizCount 或 prioritizeGlobalLowQuizCount 時會啟用「分層洗牌」（同題數層級內部洗牌，仍優先補缺口）',
                    },
                    includeGlobalQuizCount: {
                      type: 'boolean',
                      description: '選填：是否回傳全站總題數 globalQuizCount，預設 true（避免總表重複出題）',
                    },
                    globalMaxQuizCount: {
                      type: 'number',
                      description: '選填：僅回傳「全站總題數 <= globalMaxQuizCount」的單字（例如 0 代表全站任何單字集都還沒出過題）',
                    },
                    onlyZeroQuizWords: {
                      type: 'boolean',
                      description: '選填：快捷篩選，等同 maxQuizCount: 0，直擊該單字集 zeroQuizWordCount 的缺口',
                    },
                    onlyGlobalZeroQuizWords: {
                      type: 'boolean',
                      description: '選填：快捷篩選，等同 globalMaxQuizCount: 0，只撈全站任何單字集都還沒出過題的單字（避免總表重複出題）',
                    },
                    includeSameSetDistractors: {
                      type: 'boolean',
                      description: '選填：每筆回傳單字順便附帶最多 6 個同單字集、同詞性的可用干擾項候選（sameSetDistractors，自動相容 v/vt./vi.），省去額外呼叫 get_word_sets',
                    },
                    excludeBelowDivider: {
                      type: 'boolean',
                      description: '選填：未指定 setId 時是否自動排除首頁分界線之下（已收納）的舊單字集，預設 true',
                    },
                    prioritizeGlobalLowQuizCount: {
                      type: 'boolean',
                      description: '選填：改以「全站總題數 globalQuizCount 由少到多」優先排序，避免總表對子集已題目爆量的單字重複出題',
                    },
                    includeExistingSentences: {
                      type: 'boolean',
                      description: '選填：每筆單字順便附帶最多 3 句既有題幹（existingSentences），出題前一眼避開重複語境',
                    },
                    balancedPosForCloze: {
                      type: 'boolean',
                      description: '選填：設為 true 時自動依文意選填黃金比例（3 動 / 3 名 / 3 形 / 1 副，不足則由其他候選補齊）挑選 10 個單字，一鍵湊齊 word_bank_cloze',
                    },
                  },
                },
              },
              {
                name: 'get_used_words',
                description:
                  '取得「已出字表」，依不同題型（word_bank_cloze、multiple_choice_cloze、letter_hint_cloze）分別列出目前題庫中已經出過的單字與次數。支援 setId 依單字集篩選，以及 offset / limit 分頁讀取，避免題庫龐大時單次回傳過多資料。',
                inputSchema: {
                  type: 'object',
                  properties: {
                    setId: {
                      type: 'string',
                      description: '選填：指定單字集 ID 或名稱，僅統計該單字集底下的已出字表',
                    },
                    type: {
                      type: 'string',
                      enum: ['word_bank_cloze', 'multiple_choice_cloze', 'letter_hint_cloze'],
                      description: '選填：只查詢特定題型的已出字表',
                    },
                    offset: {
                      type: 'number',
                      description: '選填：各題型已出單字陣列的分頁起始位置，預設 0',
                    },
                    limit: {
                      type: 'number',
                      description: '選填：各題型已出單字陣列的單頁回傳上限，預設不限',
                    },
                    groupByLemma: {
                      type: 'boolean',
                      description: '選填：設為 true 時依詞形還原合併統計並附上 variants 明細',
                    },
                    sortBy: {
                      type: 'string',
                      enum: ['alphabetical', 'count_desc', 'count_asc'],
                      description: '選填：排序方式（alphabetical 預設字母序；count_desc 題數由多到少，適合抓過度重複單字；count_asc 題數由少到多）',
                    },
                    excludeBelowDivider: {
                      type: 'boolean',
                      description: '選填：未指定 setId 時是否排除首頁分界線之下（belowDivider: true）的舊單字集，預設 true',
                    },
                  },
                },
              },
              {
                name: 'check_question_hash',
                description:
                  '檢查題幹是否已存在於題庫、作答記錄或封存清單中（同時比對儲存的 questionHash 與由題幹即時重算的雜湊，確保舊題目也能正確命中），避免重複出題',
                inputSchema: {
                  type: 'object',
                  properties: {
                    text: { type: 'string', description: '題幹文字（sentence 或 passage）；單筆檢查用' },
                    texts: {
                      type: 'array',
                      description: '批次檢查：題幹文字陣列，回傳每句的 results（含 index）；提供時優先於 text',
                      items: { type: 'string' },
                    },
                  },
                },
              },
              {
                name: 'push_quiz_items',
                description:
                  '寫入題目至 Vocu 題庫（支援 word_bank_cloze、multiple_choice_cloze、letter_hint_cloze）。內建 questionHash 自動去重（回傳 skippedDuplicates）與目標單字集防呆校驗（回傳 rejectedItems）。multiple_choice_cloze 預設建議省略 options 與 correctLabel，由後端依同單字集同詞性自動抽 3 個干擾項並洗牌；letter_hint_cloze 僅需在 sentence 放純 {{BLANK}}，前端自動算首尾字母提示；word_bank_cloze 強烈建議直接在 passage 內用 10 個 {{單字}} 內嵌正解（例如 Driven by {{curiosity}} ...，並省略 options/answers），由後端自動編號 (1) ______ ～ (10) ______、洗牌產生 A~J 選項與完全對齊的 answers，徹底杜絕答案順序錯位（亦相容傳統 (1) ______ + options/answers 格式）。',
                inputSchema: {
                  type: 'object',
                  properties: {
                    setId: {
                      type: 'string',
                      description: '選填：目標單字集 ID 或名稱（若單題未指定 setId，將套用此值）',
                    },
                    dryRun: {
                      type: 'boolean',
                      description: '選填：設為 true 時僅執行完整預檢與去重比對，不寫入 Firestore，回傳 { dryRun: true, wouldInsertCount, matchedItems, skippedDuplicates, skippedOverQuota, warnings, rejectedItems }',
                    },
                    maxQuizzesPerTerm: {
                      type: 'number',
                      description: '選填：單一單字在目標單字集＋同題型的題數上限（超過時自動略過並回報 skippedOverQuota，避免高頻字過度重複）',
                    },
                    maxGlobalQuizzesPerTerm: {
                      type: 'number',
                      description: '選填：單一單字在全站所有單字集＋同題型的總題數上限（超過時自動略過並回報 skippedOverQuota，徹底避免總表與子集重複塞題）',
                    },
                    promoteToTop: {
                      type: 'boolean',
                      description: '選填：是否將目標單字集移至首頁分界線之上（置頂），預設 false（保留原本的分界線收納位置）',
                    },
                    items: {
                      type: 'array',
                      description:
                        '符合 Vocu QuizItem 格式的題目陣列。各題型內層欄位如下：multiple_choice_cloze 的 options 每筆為 { label: "A"|"B"|"C"|"D", term: string }（亦相容純字串）；word_bank_cloze 的 options 每筆為 { letter: "A"~"J", term: string, pos?: string, definition?: string }，answers 每筆為 { blankNumber: 1~10, optionLetter: "A"~"J", term: string, explanation: string }；letter_hint_cloze 需 sentence（只放純 {{BLANK}}，勿寫首尾字母）、targetTerm, pos, chineseHint, explanation。',
                      items: {
                        type: 'object',
                        properties: {
                          type: {
                            type: 'string',
                            enum: ['word_bank_cloze', 'multiple_choice_cloze', 'letter_hint_cloze'],
                            description: '題型',
                          },
                          setId: { type: 'string', description: '選填：單字集 ID 或名稱' },
                          wordId: { type: 'string', description: '選填：對應單字 ID（可省略，系統會依 targetTerm 自動對應）' },
                          sentence: {
                            type: 'string',
                            description:
                              'multiple_choice_cloze / letter_hint_cloze 必填：含純 {{BLANK}} 佔位符的完整英文句子（勿寫成 t{{BLANK}}e，前端會自動計算首尾字母提示）',
                          },
                          targetTerm: {
                            type: 'string',
                            description: 'multiple_choice_cloze / letter_hint_cloze 必填：空格的正確答案單字（或片語）',
                          },
                          baseTerm: {
                            type: 'string',
                            description: 'letter_hint_cloze 選填：原型單字',
                          },
                          pos: {
                            type: 'string',
                            description: 'letter_hint_cloze 必填：詞性（如 n., v., adj.）',
                          },
                          chineseHint: {
                            type: 'string',
                            description: 'letter_hint_cloze 必填：中文提示釋義',
                          },
                          correctLabel: {
                            type: 'string',
                            enum: ['A', 'B', 'C', 'D'],
                            description: 'multiple_choice_cloze 選填：正確選項代號（可省略，前端會從單字集自動動態抽選 4 個選項並洗牌）',
                          },
                          explanation: {
                            type: 'string',
                            description: 'multiple_choice_cloze / letter_hint_cloze 必填：整句中文翻譯與目標單字語境解析（勿寫死 A/B/C/D 代號）',
                          },
                          complexity: {
                            type: 'string',
                            enum: ['simple', 'complex'],
                            description: 'multiple_choice_cloze / letter_hint_cloze 建議填寫：句子複雜度',
                          },
                          title: {
                            type: 'string',
                            description: 'word_bank_cloze 必填：短文標題',
                          },
                          passage: {
                            type: 'string',
                            description: 'word_bank_cloze 必填：含 (1) ______ ~ (10) ______ 佔位符的英文短文',
                          },
                          options: {
                            type: 'array',
                            description:
                              'multiple_choice_cloze 可省略（前端會自動從同單字集依同詞性優先動態抽選 3 個干擾項與答案洗牌）；word_bank_cloze 必填 10 筆 { letter: "A"~"J", term: string, pos?: string, definition?: string }',
                            items: {
                              type: 'object',
                              properties: {
                                label: { type: 'string', description: 'multiple_choice_cloze 使用：A / B / C / D' },
                                letter: { type: 'string', description: 'word_bank_cloze 使用：A ~ J' },
                                term: { type: 'string', description: '選項英文單字（必須來自目標單字集）' },
                                pos: { type: 'string', description: 'word_bank_cloze 選填：詞性' },
                                definition: { type: 'string', description: 'word_bank_cloze 選填：中文釋義' },
                              },
                              required: ['term'],
                            },
                          },
                          answers: {
                            type: 'array',
                            description: 'word_bank_cloze 必填：長度 10 的解答陣列',
                            items: {
                              type: 'object',
                              properties: {
                                blankNumber: { type: 'number', description: '題號 1 ~ 10' },
                                optionLetter: { type: 'string', description: '對應選項代號 A ~ J（須與 options 一致）' },
                                term: { type: 'string', description: '該格正確英文單字' },
                                explanation: { type: 'string', description: '該格中文翻譯與語境解析' },
                              },
                              required: ['blankNumber', 'optionLetter', 'term', 'explanation'],
                            },
                          },
                        },
                        required: ['type'],
                      },
                    },
                  },
                  required: ['items'],
                },
              },
              {
                name: 'update_quiz_items',
                description:
                  '批次修改已存在於 Vocu 題庫中的題目內容（如修正 sentence/passage 錯字、更新 explanation 解析、調整 options/answers/correctLabel、complexity 或所屬 setId），完整保留原題 id 與作答紀錄，無須刪除重建。',
                inputSchema: {
                  type: 'object',
                  properties: {
                    updates: {
                      type: 'array',
                      description: '要更新的題目清單，每筆必須提供 quizId（或 id）定位目標題目，並填入欲修改的欄位',
                      items: {
                        type: 'object',
                        properties: {
                          quizId: { type: 'string', description: '目標題目 ID（必填，亦可用 id）' },
                          id: { type: 'string', description: '同 quizId（相容欄位）' },
                          setId: { type: 'string', description: '選填：更新所屬單字集 ID 或名稱' },
                          sentence: { type: 'string', description: '選填：更新單句題幹（請保留純 {{BLANK}}）' },
                          passage: { type: 'string', description: '選填：更新文意選填短文' },
                          title: { type: 'string', description: '選填：更新文意選填標題' },
                          targetTerm: { type: 'string', description: '選填：更新目標單字' },
                          baseTerm: { type: 'string', description: '選填：更新原型單字' },
                          pos: { type: 'string', description: '選填：更新詞性' },
                          chineseHint: { type: 'string', description: '選填：更新中文提示' },
                          correctLabel: {
                            type: 'string',
                            enum: ['A', 'B', 'C', 'D'],
                            description: '選填：更新單句四選一正確代號',
                          },
                          explanation: { type: 'string', description: '選填：更新中文翻譯與解析' },
                          complexity: {
                            type: 'string',
                            enum: ['simple', 'complex'],
                            description: '選填：更新句子複雜度',
                          },
                          options: {
                            type: 'array',
                            description: '選填：更新選項陣列',
                            items: { type: 'object' },
                          },
                          answers: {
                            type: 'array',
                            description: '選填：更新文意選填解答陣列',
                            items: { type: 'object' },
                          },
                        },
                      },
                    },
                  },
                  required: ['updates'],
                },
              },
              {
                name: 'move_quiz_items',
                description:
                  '批次將多筆題目（quizIds）一鍵搬移至指定的目標單字集（targetSetId，支援 ID 或名稱），並自動重新綁定對應的 wordId，免去逐筆展開 updates 陣列。',
                inputSchema: {
                  type: 'object',
                  properties: {
                    quizIds: {
                      type: 'array',
                      description: '要搬移的題目 ID 陣列',
                      items: { type: 'string' },
                    },
                    targetSetId: {
                      type: 'string',
                      description: '目標單字集 ID 或名稱',
                    },
                  },
                  required: ['quizIds', 'targetSetId'],
                },
              },
              {
                name: 'audit_quiz_set_assignments',
                description:
                  '偵測題庫中是否有題目被加錯單字集或原單字集已被刪除。注意：若題目原本所屬的單字集已被刪除（如舊段考單字集），刪除該單字集的殘留題目請設 deleteDeletedSetQuizzes: true（避免因為常見字與現有單字集重疊而誤判為 ambiguous 亂搬移）；若確定要搬移錯放題目，未指定 preferredSetIds 時系統會自動依首頁置頂（分界線之上）與單字集排列順序自動決定優先歸屬。',
                inputSchema: {
                  type: 'object',
                  properties: {
                    setId: {
                      type: 'string',
                      description: '選填：只檢查指定來源單字集 ID 或名稱底下的題目（支援傳入已刪除的舊 setId）',
                    },
                    candidateSetId: {
                      type: 'string',
                      description: '選填：只篩選出建議／候選單字集包含此 ID 或名稱的異常題目（例如 setId="聖經二段", candidateSetId="二段總單字"）',
                    },
                    autoFix: {
                      type: 'boolean',
                      description: '選填：是否自動將錯放題目搬回目標單字集（含依首頁置頂順序自動歸位的多重候選題），預設 false（僅預覽報告）',
                    },
                    deleteOrphans: {
                      type: 'boolean',
                      description: '選填：是否一併刪除「無對應單字（orphan）」的孤兒題（已內建英文詞形還原比對，不會誤刪複數／過去式），預設 false',
                    },
                    deleteDeletedSetQuizzes: {
                      type: 'boolean',
                      description:
                        '選填：是否直接清除「所屬 setId 已不存在（已被刪除的舊單字集）」的所有殘留題目（不論單字是否與現有單字集重疊），預設 false；當 deleteOrphans: true 且未傳 preferredSetIds 時亦建議開啟，避免舊單字集殘留題被誤當成 ambiguous',
                    },
                    preferredSetIds: {
                      type: 'array',
                      description:
                        '選填：優先歸屬單字集清單（ID 或名稱，依優先權由高到低排列）。若省略，當 autoFix: true 時會自動以「分界線之上（置頂常用）單字集優先、依首頁排列順序」自動歸位，不再卡在 ambiguous。',
                      items: { type: 'string' },
                    },
                    limit: {
                      type: 'number',
                      description: '選填：報告中每類異常清單最多回傳筆數，預設 50',
                    },
                    offset: {
                      type: 'number',
                      description: '選填：異常清單分頁起始位置，預設 0（搭配 category 與 limit 使用）',
                    },
                    category: {
                      type: 'string',
                      enum: ['all', 'exact', 'ambiguous', 'orphan'],
                      description: '選填：只回傳指定異常類型的清單（exact 可精準歸位／ambiguous 多重候選／orphan 孤兒題），預設 all',
                    },
                  },
                },
              },
              {
                name: 'add_words',
                description: '新增單字或片語到指定的 Vocu 單字集（setId 支援 ID 或精確名稱，找不到會明確報錯，不再靜默寫入第一個單字集）',
                inputSchema: {
                  type: 'object',
                  properties: {
                    setId: { type: 'string', description: '必填：目標單字集 ID 或精確名稱' },
                    promoteToTop: {
                      type: 'boolean',
                      description: '選填：是否將目標單字集移至首頁分界線之上（置頂），預設 false（保留原本的分界線收納位置）',
                    },
                    words: {
                      type: 'array',
                      description: '要新增的單字陣列，每筆包含 term, pos, definition',
                      items: {
                        type: 'object',
                        properties: {
                          term: { type: 'string' },
                          pos: { type: 'string' },
                          definition: { type: 'string' },
                        },
                        required: ['term', 'definition'],
                      },
                    },
                  },
                  required: ['words'],
                },
              },
              {
                name: 'merge_word_sets',
                description:
                  '將多個來源單字集（sourceSetIds）的所有單字在後端單次交易內合併並自動去重寫入目標單字集（targetSetId）。避免分批呼叫 add_words 產生併發覆蓋或漏字。',
                inputSchema: {
                  type: 'object',
                  properties: {
                    sourceSetIds: {
                      type: 'array',
                      description: '來源單字集 ID 或名稱陣列（依序合併）',
                      items: { type: 'string' },
                    },
                    targetSetId: {
                      type: 'string',
                      description: '目標單字集 ID 或名稱',
                    },
                    deduplicate: {
                      type: 'boolean',
                      description: '選填：是否依英文詞條（不分大小寫）自動去重，預設 true',
                    },
                    includeQuizzes: {
                      type: 'boolean',
                      description: '選填：是否連帶將來源單字集的題目複製到目標單字集（自動依 questionHash 去重），預設 false',
                    },
                    promoteToTop: {
                      type: 'boolean',
                      description: '選填：是否將目標單字集移至首頁分界線之上（置頂），預設 false',
                    },
                  },
                  required: ['sourceSetIds', 'targetSetId'],
                },
              },
              {
                name: 'migrate_quizzes_to_buckets',
                description:
                  '將舊版逐題存放的 quizzes 子集合一次性打包遷移至 200 題分桶的 quiz_buckets（並清除舊文件），可將日後 Firestore 題庫讀取與寫入額度消耗降低約 200 倍。',
                inputSchema: {
                  type: 'object',
                  properties: {
                    deleteLegacy: {
                      type: 'boolean',
                      description: '選填：遷移成功後是否清空舊 quizzes 子集合以節省日後讀取額度，預設 true',
                    },
                    batchLimit: {
                      type: 'number',
                      description: '選填：單次遷移的舊題目上限（預設 500，避免 Vercel 30 秒逾時）；若回傳 hasMore: true 請重複呼叫直到 false',
                    },
                  },
                },
              },
              {
                name: 'update_words',
                description:
                  '批次修改現有單字的拼字（newTerm）、詞性（pos）、中文釋義（definition）或所屬單字集（newSetId），完整保留該單字的作答紀錄與既有題目，無須先刪再建。',
                inputSchema: {
                  type: 'object',
                  properties: {
                    updates: {
                      type: 'array',
                      description: '要修改的單字清單，每筆可透過 wordId 或 term（可搭配 setId）定位目標單字',
                      items: {
                        type: 'object',
                        properties: {
                          wordId: { type: 'string', description: '選填：目標單字 ID（建議優先使用）' },
                          setId: { type: 'string', description: '選填：搭配 term 定位目標單字所屬的單字集 ID 或名稱' },
                          term: { type: 'string', description: '選填：目標單字目前的英文詞條（未提供 wordId 時必填）' },
                          newTerm: { type: 'string', description: '選填：修改後的英文詞條' },
                          pos: { type: 'string', description: '選填：修改後的詞性（如 n., v., adj., phr.）' },
                          definition: { type: 'string', description: '選填：修改後的中文釋義' },
                          newSetId: { type: 'string', description: '選填：將單字移動到另一個單字集（ID 或名稱）' },
                          resetStats: { type: 'boolean', description: '選填：設為 true 時一併重置該單字的錯誤次數與作答熟練度（wrongCount: 0, consecutiveCorrect: 0, lastSeenAt: null）' },
                          syncAllSets: { type: 'boolean', description: '選填：設為 true 且以 term 定位時，同步更新全站所有單字集裡的同名單字（例如統一釋義或詞性）' },
                        },
                      },
                    },
                  },
                  required: ['updates'],
                },
              },
              {
                name: 'delete_words',
                description:
                  '刪除指定的單筆或多筆單字（支援傳入 wordIds 或 terms，可搭配 setId 限定單字集），並同步清除該單字相關的作答記錄與單句題目',
                inputSchema: {
                  type: 'object',
                  properties: {
                    setId: {
                      type: 'string',
                      description: '選填：限定要刪除單字的單字集 ID 或名稱（搭配 terms 使用）',
                    },
                    wordIds: {
                      type: 'array',
                      description: '選填：要刪除的單字 ID 陣列',
                      items: { type: 'string' },
                    },
                    terms: {
                      type: 'array',
                      description: '選填：要刪除的英文單字／片語陣列（不分大小寫）',
                      items: { type: 'string' },
                    },
                  },
                },
              },
              {
                name: 'create_word_set',
                description: '建立一個全新的 Vocu 單字集分類卡片，並回傳新建的 setId',
                inputSchema: {
                  type: 'object',
                  properties: {
                    title: { type: 'string', description: '單字集名稱（例如：二段總單字）' },
                    color: {
                      type: 'string',
                      description: '選填：標籤顏色 Hex（介面已改為極簡黑白，預設 #FFFFFF）',
                    },
                    allowDuplicate: {
                      type: 'boolean',
                      description: '選填：是否允許建立同名單字集，預設 false（若已有同名單字集會直接回傳既有 setId）',
                    },
                  },
                  required: ['title'],
                },
              },
              {
                name: 'update_word_set',
                description:
                  '修改現有 Vocu 單字集的名稱（title）、顏色（color）或是否收納至分界線之下（belowDivider），完整保留底下所有單字、題目與作答紀錄。',
                inputSchema: {
                  type: 'object',
                  properties: {
                    setId: {
                      type: 'string',
                      description: '要修改的單字集 ID 或目前名稱',
                    },
                    title: { type: 'string', description: '選填：新的單字集名稱' },
                    color: { type: 'string', description: '選填：新的標籤顏色 Hex' },
                    belowDivider: {
                      type: 'boolean',
                      description: '選填：true = 移至分界線之下（收納）；false = 移至分界線之上（置頂常用）',
                    },
                  },
                  required: ['setId'],
                },
              },
              {
                name: 'delete_word_set',
                description:
                  '刪除指定的 Vocu 單字集卡片（支援傳入 setId 或單字集名稱），並同步清除該單字集底下的所有單字與題目',
                inputSchema: {
                  type: 'object',
                  properties: {
                    setId: {
                      type: 'string',
                      description: '要刪除的單字集 ID 或名稱（例如：第六課）',
                    },
                  },
                  required: ['setId'],
                },
              },
              {
                name: 'delete_quiz_items',
                description: '刪除已上傳至 Vocu Firestore 題庫的題目；支援傳入 quizIds 陣列，或傳入 filter 條件批次刪除（搭配 dryRun: true 可先預覽筆數不實際刪除）。',
                inputSchema: {
                  type: 'object',
                  properties: {
                    quizIds: {
                      type: 'array',
                      description: '選填：要刪除的題目 ID 陣列',
                      items: { type: 'string' },
                    },
                    filter: {
                      type: 'object',
                      description: '選填：依條件批次刪除（未提供 quizIds 時生效）',
                      properties: {
                        setId: { type: 'string', description: '指定單字集 ID 或名稱' },
                        type: { type: 'string', description: '指定題型（含 other）' },
                        targetTerm: { type: 'string', description: '指定目標單字（含詞形還原）' },
                        isAnswered: { type: 'boolean', description: '篩選是否已作答' },
                        isArchived: { type: 'boolean', description: '篩選是否已封存' },
                      },
                    },
                    dryRun: {
                      type: 'boolean',
                      description: '選填：設為 true 時僅回傳預計刪除筆數與樣本 ID，不實際刪除',
                    },
                  },
                },
              },
              {
                name: 'get_quiz_items',
                description:
                  '分頁讀取目前已上傳至 Vocu Firestore 題庫的題目列表（支援 setId, type, targetTerm, query, fields, offset, limit, includeDetails）。設 fields: "compact" 只回傳 id/setId/type/targetTerm/isAnswered/isArchived（大幅節省 token）；設 fields: "full" 或 includeDetails: true 回傳完整題目結構。',
                inputSchema: {
                  type: 'object',
                  properties: {
                    setId: { type: 'string', description: '選填：指定單字集 ID 或名稱' },
                    type: { type: 'string', description: '選填：篩選題型 (word_bank_cloze | multiple_choice_cloze | letter_hint_cloze | other；other 會撈出所有非標準三題型的異常/舊版題目)' },
                    targetTerm: { type: 'string', description: '選填：依目標單字精確／詞形還原篩選題目' },
                    query: { type: 'string', description: '選填：依關鍵字模糊搜尋 targetTerm、題幹或標題' },
                    fields: {
                      type: 'string',
                      enum: ['compact', 'summary', 'review', 'full'],
                      description: '選填：回傳欄位精簡度（compact = 不含題幹；summary = 預設含題幹；review = 含題幹與 explanation 解析但不含完整 options；full = 完整題目結構）',
                    },
                    offset: { type: 'number', description: '分頁起始索引，預設 0' },
                    limit: { type: 'number', description: '單頁回傳筆數上限，預設不限' },
                    isArchived: {
                      type: 'boolean',
                      description: '選填：篩選是否已封存（預設 false 排除已封存題；設 true 僅查已封存題）',
                    },
                    includeArchived: {
                      type: 'boolean',
                      description: '選填：設為 true 時同時包含已封存與未封存題目',
                    },
                    random: {
                      type: 'boolean',
                      description: '選填：設為 true 時隨機洗牌題目後再分頁，適合快速抽樣檢查出題品質',
                    },
                    excludeBelowDivider: {
                      type: 'boolean',
                      description: '選填：未指定 setId 時是否自動排除首頁分界線之下（已收納）的舊單字集，預設 true',
                    },
                    isAnswered: {
                      type: 'boolean',
                      description: '選填：篩選是否已作答（true = 僅已作答，false = 僅未作答）',
                    },
                    includeDetails: {
                      type: 'boolean',
                      description: '選填：同 fields: "full"，預設 false',
                    },
                  },
                },
              },
              {
                name: 'get_archived_quizzes',
                description: '讀取所有已被使用者「答對自動封存」的題目清單（含 id, questionHash, targetTerm, sentenceOrPassage）',
                inputSchema: {
                  type: 'object',
                  properties: {
                    limit: { type: 'number', description: '選填：回傳筆數上限，預設不限' },
                    offset: { type: 'number', description: '選填：分頁起點，預設 0（先列有題幹的，再列僅剩 hash 的）' },
                    scope: { type: 'string', description: '選填：all（預設）/ withText（僅有題幹）/ hashOnly（僅剩 hash，題幹已不在題庫）' },
                  },
                },
              },
              {
                name: 'audit_quiz_quality',
                description: '掃描題庫健康度與格式異常（缺 {{BLANK}}、letter_hint_cloze 題幹殘留首尾字母、word_bank_cloze 空格/選項數異常、動態單選題解析寫死選項代號），支援分頁與單字集篩選。',
                inputSchema: {
                  type: 'object',
                  properties: {
                    setId: { type: 'string', description: '選填：限定單字集 ID 或名稱' },
                    type: { type: 'string', description: '選填：限定題型' },
                    excludeBelowDivider: { type: 'boolean', description: '選填：未指定 setId 時是否排除分界線下舊集，預設 true' },
                    offset: { type: 'number', description: '選填：異常清單分頁起點，預設 0' },
                    limit: { type: 'number', description: '選填：異常清單每頁筆數，預設 50' },
                  },
                },
              },
              {
                name: 'diff_word_sets',
                description: '比對來源單字集（sourceSetIds）與目標單字集（targetSetId），回傳來源有但目標缺少的單字清單（missingWords），方便檢查總表同步缺口。',
                inputSchema: {
                  type: 'object',
                  properties: {
                    sourceSetIds: {
                      type: 'array',
                      items: { type: 'string' },
                      description: '來源單字集 ID 或名稱陣列',
                    },
                    targetSetId: { type: 'string', description: '目標單字集 ID 或名稱' },
                  },
                  required: ['sourceSetIds', 'targetSetId'],
                },
              },
            ],
          },
        },
        { headers: CORS_HEADERS }
      );
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const args = params?.arguments || {};

      const usesOwnTransaction =
        toolName === 'add_words' ||
        toolName === 'merge_word_sets' ||
        toolName === 'migrate_quizzes_to_buckets';
      const workspace = (!usesOwnTransaction && (await loadWorkspaceFromFirestore())) || {
        wordSets: INITIAL_WORD_SETS,
        words: INITIAL_WORDS,
        practiceLogs: INITIAL_PRACTICE_LOGS,
        quizBank: INITIAL_QUIZ_BANK,
        settings: INITIAL_USER_SETTINGS,
        updatedAt: new Date().toISOString(),
      };

      if (toolName === 'get_word_sets') {
        let sets = workspace.wordSets;
        if (typeof args.setId === 'string' && args.setId.trim()) {
          const matched = resolveWordSet(workspace.wordSets, args.setId);
          if (!matched) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                result: {
                  isError: true,
                  content: [{ type: 'text', text: `找不到單字集：${args.setId.trim()}（請傳入單字集 ID 或精確名稱）` }],
                },
              },
              { headers: CORS_HEADERS }
            );
          }
          sets = [matched];
        } else if (args.excludeBelowDivider !== false) {
          sets = sets.filter((ws) => ws.belowDivider !== true);
        }

        const subQuizzes = await loadMcpQuizzesFromSubcollection();
        const mergedQuizzes = new Map<string, QuizItem>();
        [...workspace.quizBank, ...subQuizzes].forEach((q) => mergedQuizzes.set(q.id, q));
        const answeredHashes = new Set((workspace.practiceLogs || []).map((l) => l.questionHash).filter((h): h is string => Boolean(h && h.trim())));
        const quizStatsBySetId = new Map<
          string,
          {
            total: number;
            multiple_choice_cloze: number;
            letter_hint_cloze: number;
            word_bank_cloze: number;
            other: number;
            unansweredTotal: number;
            unanswered_mc: number;
            unanswered_lh: number;
            unanswered_wb: number;
            unanswered_other: number;
          }
        >();
        for (const q of mergedQuizzes.values()) {
          if (!quizStatsBySetId.has(q.setId)) {
            quizStatsBySetId.set(q.setId, {
              total: 0,
              multiple_choice_cloze: 0,
              letter_hint_cloze: 0,
              word_bank_cloze: 0,
              other: 0,
              unansweredTotal: 0,
              unanswered_mc: 0,
              unanswered_lh: 0,
              unanswered_wb: 0,
              unanswered_other: 0,
            });
          }
          const st = quizStatsBySetId.get(q.setId)!;
          const isUnanswered = !q.questionHash || !answeredHashes.has(q.questionHash);
          st.total++;
          if (isUnanswered) st.unansweredTotal++;
          if (q.type === 'multiple_choice_cloze') {
            st.multiple_choice_cloze++;
            if (isUnanswered) st.unanswered_mc++;
          } else if (q.type === 'letter_hint_cloze') {
            st.letter_hint_cloze++;
            if (isUnanswered) st.unanswered_lh++;
          } else if (q.type === 'word_bank_cloze') {
            st.word_bank_cloze++;
            if (isUnanswered) st.unanswered_wb++;
          } else {
            st.other++;
            if (isUnanswered) st.unanswered_other++;
          }
        }

        const coveredTermsBySetId = new Map<string, Set<string>>();
        const coveredGlobalTerms = new Set<string>();
        const addCovered = (sid: string, term: string) => {
          if (!coveredTermsBySetId.has(sid)) coveredTermsBySetId.set(sid, new Set());
          const bag = coveredTermsBySetId.get(sid)!;
          for (const c of getLemmaCandidates(term)) {
            bag.add(c);
            coveredGlobalTerms.add(c);
          }
        };
        for (const q of mergedQuizzes.values()) {
          if (q.type === 'word_bank_cloze') {
            for (const ans of q.answers ?? []) {
              const t = typeof ans === 'string' ? ans : String((ans as unknown as Record<string, unknown>)?.term || '');
              if (t.trim()) addCovered(q.setId, t);
            }
          } else if ('targetTerm' in q && q.targetTerm) {
            addCovered(q.setId, String(q.targetTerm));
          }
        }

        const allSetsWithCount = sets.map((s) => {
          const qs = quizStatsBySetId.get(s.id) || {
            total: 0,
            multiple_choice_cloze: 0,
            letter_hint_cloze: 0,
            word_bank_cloze: 0,
            other: 0,
            unansweredTotal: 0,
            unanswered_mc: 0,
            unanswered_lh: 0,
            unanswered_wb: 0,
            unanswered_other: 0,
          };
          const setWords = workspace.words.filter((w) => w.setId === s.id);
          const wordCount = setWords.length;
          const covered = coveredTermsBySetId.get(s.id);
          const zeroQuizWordCount = covered
            ? setWords.filter((w) => !getLemmaCandidates(String(w.term || '')).some((c) => covered.has(c))).length
            : wordCount;
          const globalZeroQuizWordCount = setWords.filter(
            (w) => !getLemmaCandidates(String(w.term || '')).some((c) => coveredGlobalTerms.has(c))
          ).length;
          const avgQuizzesPerWord = wordCount > 0 ? Number((qs.total / wordCount).toFixed(2)) : 0;
          const fieldsMode =
            args.fields === 'compact' || args.fields === 'summary' || args.fields === 'full'
              ? args.fields
              : undefined;
          if (fieldsMode === 'compact') {
            return {
              id: s.id,
              title: s.title,
              belowDivider: Boolean(s.belowDivider),
              wordCount,
              quizCount: qs.total,
              zeroQuizWordCount,
              globalZeroQuizWordCount,
            };
          }
          return {
            ...s,
            wordCount,
            quizCount: qs.total,
            zeroQuizWordCount,
            globalZeroQuizWordCount,
            avgQuizzesPerWord,
            unansweredQuizCount: qs.unansweredTotal,
            ...(qs.unansweredTotal !== qs.total
              ? {
                  unansweredQuizCountsByType: {
                    multiple_choice_cloze: qs.unanswered_mc,
                    letter_hint_cloze: qs.unanswered_lh,
                    word_bank_cloze: qs.unanswered_wb,
                    other: qs.unanswered_other,
                  },
                }
              : {}),
            quizCountsByType: {
              multiple_choice_cloze: qs.multiple_choice_cloze,
              letter_hint_cloze: qs.letter_hint_cloze,
              word_bank_cloze: qs.word_bank_cloze,
              other: qs.other,
            },
          };
        });
        const matchedSetIds = new Set(sets.map((s) => s.id));
        const allWords = workspace.words.filter((w) => matchedSetIds.has(w.setId));

        const rawOffset = typeof args.offset === 'number' ? Math.floor(args.offset) : 0;
        const offset = Math.max(0, rawOffset);
        const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : Infinity;

        const rawSetOffset =
          typeof args.setOffset === 'number'
            ? Math.floor(args.setOffset)
            : !args.setId
              ? offset
              : 0;
        const setOffset = Math.max(0, rawSetOffset);
        const setLimit =
          typeof args.setLimit === 'number' && args.setLimit > 0
            ? Math.floor(args.setLimit)
            : !args.setId && Number.isFinite(limit)
              ? limit
              : Infinity;

        const pagedSets = Number.isFinite(setLimit)
          ? allSetsWithCount.slice(setOffset, setOffset + setLimit)
          : allSetsWithCount.slice(setOffset);
        const wordSetsHasMore = setOffset + pagedSets.length < allSetsWithCount.length;
        const wordSetsNextOffset = wordSetsHasMore ? setOffset + pagedSets.length : null;

        const includeWords =
          args.fields === 'full'
            ? true
            : args.fields === 'compact' || args.fields === 'summary'
              ? false
              : typeof args.includeWords === 'boolean'
                ? args.includeWords
                : Boolean(args.setId);
        const pagedWords = includeWords
          ? Number.isFinite(limit)
            ? allWords.slice(offset, offset + limit)
            : allWords.slice(offset)
          : [];
        const hasMore = includeWords ? offset + pagedWords.length < allWords.length : false;
        const nextOffset = hasMore ? offset + pagedWords.length : null;

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    totalWordSets: allSetsWithCount.length,
                    setOffset,
                    setLimit: Number.isFinite(setLimit) ? setLimit : null,
                    wordSetsHasMore,
                    wordSetsNextOffset,
                    totalWords: allWords.length,
                    wordSets: pagedSets,
                    ...(includeWords
                      ? {
                          offset,
                          limit: Number.isFinite(limit) ? limit : null,
                          hasMore,
                          nextOffset,
                          words: pagedWords.map(({ id, setId, term, pos, definition }) => ({
                            id,
                            setId,
                            term,
                            pos,
                            definition,
                          })),
                        }
                      : {}),
                  }),
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'find_word') {
        const batchTerms = Array.isArray(args.terms)
          ? (args.terms as unknown[]).map((t) => String(t || '').trim()).filter(Boolean)
          : [];
        const singleTerm = String(args.term || '').trim();
        const queries = batchTerms.length > 0 ? batchTerms : singleTerm ? [singleTerm] : [];
        if (queries.length === 0) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [{ type: 'text', text: '請提供要搜尋的 term 或 terms 陣列。' }],
              },
            },
            { headers: CORS_HEADERS }
          );
        }

        const setTitleById = new Map(workspace.wordSets.map((s) => [s.id, s.title]));
        const subQuizzes = await loadMcpQuizzesFromSubcollection();
        const mergedQuizzes = new Map<string, QuizItem>();
        [...workspace.quizBank, ...subQuizzes].forEach((q) => mergedQuizzes.set(q.id, q));
        const allQuizzes = Array.from(mergedQuizzes.values());

        const runQuery = (rawTerm: string) => {
          const isNonAscii = /[^\x00-\x7F]/.test(rawTerm);
          const lowerRaw = rawTerm.toLowerCase();
          const queryCands = new Set(getLemmaCandidates(rawTerm));

          const matchedWords = workspace.words.filter((w) => {
            if (isNonAscii) {
              return String(w.definition || '').toLowerCase().includes(lowerRaw);
            }
            const wCands = getLemmaCandidates(String(w.term || ''));
            return wCands.some((c) => queryCands.has(c));
          });

          const sameSetTermCount = new Map<string, number>();
          const validWordIdsBySet = new Map<string, Set<string>>();
          for (const w of workspace.words) {
            const k = `${w.setId}::${String(w.term || '').trim().toLowerCase()}`;
            sameSetTermCount.set(k, (sameSetTermCount.get(k) || 0) + 1);
            if (!validWordIdsBySet.has(w.setId)) validWordIdsBySet.set(w.setId, new Set());
            validWordIdsBySet.get(w.setId)!.add(w.id);
          }

          const matches = matchedWords.map((w) => {
            const wCands = new Set(getLemmaCandidates(String(w.term || '')));
            const setWordIds = validWordIdsBySet.get(w.setId);
            const hasDuplicateTermInSet =
              (sameSetTermCount.get(`${w.setId}::${String(w.term || '').trim().toLowerCase()}`) || 0) > 1;
            let mc = 0;
            let lh = 0;
            let wb = 0;
            for (const q of allQuizzes) {
              if (q.setId !== w.setId) continue;
              if (q.type === 'word_bank_cloze') {
                const hit = (q.answers || []).some((a) => {
                  const t = typeof a === 'string' ? a : String((a as unknown as Record<string, unknown>)?.term || '');
                  return getLemmaCandidates(t).some((c) => wCands.has(c));
                });
                if (hit) wb++;
              } else {
                const hasExplicitValidWordId = Boolean(q.wordId && setWordIds?.has(q.wordId));
                const hit = hasExplicitValidWordId
                  ? q.wordId === w.id
                  : getLemmaCandidates(String(q.targetTerm || '')).some((c) => wCands.has(c));
                if (hit) {
                  if (q.type === 'multiple_choice_cloze') mc++;
                  else if (q.type === 'letter_hint_cloze') lh++;
                }
              }
            }
            return {
              setId: w.setId,
              setTitle: setTitleById.get(w.setId) || w.setId,
              wordId: w.id,
              term: w.term,
              pos: w.pos,
              definition: w.definition,
              ...(hasDuplicateTermInSet ? { hasDuplicateTermInSet: true } : {}),
              quizCount: mc + lh + wb,
              quizCountsByType: {
                multiple_choice_cloze: mc,
                letter_hint_cloze: lh,
                word_bank_cloze: wb,
              },
            };
          });

          return { query: rawTerm, matchCount: matches.length, matches };
        };

        const payload =
          batchTerms.length > 0
            ? { totalQueries: queries.length, results: queries.map(runQuery) }
            : runQuery(queries[0]);

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(payload) }],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'get_weak_words') {
        const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : 10;
        const offset = typeof args.offset === 'number' && args.offset > 0 ? Math.floor(args.offset) : 0;
        const scopedSetIds = new Set<string>();
        const rawSetKeys: string[] = [];
        if (Array.isArray(args.setIds)) {
          for (const k of args.setIds as unknown[]) {
            const sKey = String(k || '').trim();
            if (sKey) rawSetKeys.push(sKey);
          }
        }
        if (typeof args.setId === 'string' && args.setId.trim()) {
          rawSetKeys.push(args.setId.trim());
        }
        for (const rawKey of rawSetKeys) {
          const matchedSet = resolveWordSet(workspace.wordSets, rawKey);
          if (!matchedSet) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                result: {
                  isError: true,
                  content: [{ type: 'text', text: `找不到單字集：${rawKey}（請傳入單字集 ID 或名稱）` }],
                },
              },
              { headers: CORS_HEADERS }
            );
          }
          scopedSetIds.add(matchedSet.id);
        }
        const scopedSetId: string | null = scopedSetIds.size === 1 ? Array.from(scopedSetIds)[0] : null;
        const hasScope = scopedSetIds.size > 0;

        const excludeBelowDivider =
          typeof args.excludeBelowDivider === 'boolean' ? args.excludeBelowDivider : !hasScope;
        const belowDividerSetIds = excludeBelowDivider
          ? new Set(workspace.wordSets.filter((ws) => ws.belowDivider === true).map((ws) => ws.id))
          : null;

        let targetWords = hasScope
          ? workspace.words.filter((w) => scopedSetIds.has(w.setId))
          : workspace.words;
        if (belowDividerSetIds && belowDividerSetIds.size > 0) {
          targetWords = targetWords.filter((w) => !belowDividerSetIds.has(w.setId));
        }

        const forQuizType = typeof args.forQuizType === 'string' ? args.forQuizType.trim() : '';
        const isLetterHintQuery =
          forQuizType === 'letter_hint_cloze' ||
          (typeof args.type === 'string' && args.type.trim() === 'letter_hint_cloze') ||
          (typeof args.quizType === 'string' && args.quizType.trim() === 'letter_hint_cloze');
        const isWordBankQuery = forQuizType === 'word_bank_cloze';
        const isMcQuery = forQuizType === 'multiple_choice_cloze';
        const isBalancedCloze = args.balancedPosForCloze === true;
        const effectiveWordsOnly =
          typeof args.wordsOnly === 'boolean'
            ? args.wordsOnly
            : isLetterHintQuery || isWordBankQuery || isBalancedCloze;
        const effectiveExcludeParenthetical =
          typeof args.excludeParenthetical === 'boolean'
            ? args.excludeParenthetical
            : isLetterHintQuery || isWordBankQuery || isMcQuery || isBalancedCloze;

        if (effectiveWordsOnly) {
          targetWords = targetWords.filter((w) => {
            const t = String(w.term || '').trim();
            return /^[a-z][a-z'-]*$/i.test(t) && t === t.toLowerCase();
          });
        } else if (args.excludePhrases === true) {
          targetWords = targetWords.filter((w) => !/\s/.test(String(w.term || '').trim()));
        }
        if (effectiveExcludeParenthetical) {
          targetWords = targetWords.filter((w) => {
            const t = String(w.term || '').trim();
            return !/[()]/.test(t) && !/\b(?:someone|one|something|sb|sth)(?:'s)?\b/i.test(t);
          });
        }

        const requestedPosGroups = normalizePosGroups(args.pos);
        if (requestedPosGroups.length > 0) {
          const reqSet = new Set(requestedPosGroups);
          targetWords = targetWords.filter((w) => normalizePosGroups(w.pos).some((g) => reqSet.has(g)));
        }

        const excludedTypesSet = new Set<string>();
        if (typeof args.excludeUsedType === 'string' && args.excludeUsedType.trim()) {
          excludedTypesSet.add(args.excludeUsedType.trim());
        }
        for (const arr of [args.excludeUsedTypes, args.excludeTypes]) {
          if (Array.isArray(arr)) {
            for (const v of arr as unknown[]) {
              const sv = String(v || '').trim();
              if (sv) excludedTypesSet.add(sv);
            }
          }
        }
        if (excludedTypesSet.size > 0) {
          const usedTerms = new Set<string>();
          const subQ = await loadMcpQuizzesFromSubcollection();
          for (const q of [...workspace.quizBank, ...subQ]) {
            if (!excludedTypesSet.has(q.type)) continue;
            if (hasScope && !scopedSetIds.has(q.setId)) continue;
            if (q.type === 'word_bank_cloze') {
              for (const ans of q.answers ?? []) {
                const t = typeof ans === 'string' ? ans : String((ans as unknown as Record<string, unknown>)?.term || '');
                for (const c of getLemmaCandidates(t)) usedTerms.add(c);
              }
            } else if ('targetTerm' in q && q.targetTerm) {
              for (const c of getLemmaCandidates(String(q.targetTerm))) usedTerms.add(c);
            }
          }
          targetWords = targetWords.filter((w) => !getLemmaCandidates(String(w.term || '')).some((c) => usedTerms.has(c)));
        }

        const prioritizeLowQuizCount = args.prioritizeLowQuizCount === true;
        const onlyZeroQuizWords = args.onlyZeroQuizWords === true;
        const hasMaxQuizCount =
          onlyZeroQuizWords || (typeof args.maxQuizCount === 'number' && Number.isFinite(args.maxQuizCount));
        const maxQuizCount = onlyZeroQuizWords
          ? 0
          : typeof args.maxQuizCount === 'number' && Number.isFinite(args.maxQuizCount)
            ? Math.floor(args.maxQuizCount as number)
            : Infinity;
        const includeGlobalQuizCount = args.includeGlobalQuizCount !== false;
        const onlyGlobalZeroQuizWords = args.onlyGlobalZeroQuizWords === true;
        const hasGlobalMaxQuizCount =
          onlyGlobalZeroQuizWords ||
          (typeof args.globalMaxQuizCount === 'number' && Number.isFinite(args.globalMaxQuizCount));
        const globalMaxQuizCount = onlyGlobalZeroQuizWords
          ? 0
          : typeof args.globalMaxQuizCount === 'number' && Number.isFinite(args.globalMaxQuizCount)
            ? Math.floor(args.globalMaxQuizCount as number)
            : Infinity;
        const countQuizType =
          typeof args.type === 'string' && args.type.trim()
            ? args.type.trim()
            : typeof args.quizType === 'string'
              ? args.quizType.trim()
              : '';
        const targetTypes: string[] = Array.isArray(args.targetTypes)
          ? (args.targetTypes as unknown[]).map((v) => String(v || '').trim()).filter(Boolean)
          : [];
        const allStandardTypes = ['multiple_choice_cloze', 'letter_hint_cloze', 'word_bank_cloze'] as const;
        const prioritizeGlobalLowQuizCount = args.prioritizeGlobalLowQuizCount === true;
        const includeExistingSentences = args.includeExistingSentences === true;
        const needLocalCount = true;
        const needGlobalCount = includeGlobalQuizCount || hasGlobalMaxQuizCount || prioritizeGlobalLowQuizCount;

        let quizCountByWordKey: Map<string, number> | null = null;
        let quizCountsByTypeByWordKey: Map<string, { multiple_choice_cloze: number; letter_hint_cloze: number; word_bank_cloze: number }> | null = null;
        let globalQuizCountByLemma: Map<string, number> | null = null;
        const existingSentencesByLemma = includeExistingSentences ? new Map<string, string[]>() : null;
        if (needLocalCount || needGlobalCount) {
          if (needLocalCount) {
            quizCountByWordKey = new Map<string, number>();
            quizCountsByTypeByWordKey = new Map();
          }
          if (needGlobalCount) globalQuizCountByLemma = new Map<string, number>();
          const subQ = await loadMcpQuizzesFromSubcollection();
          const mergedQ = new Map<string, QuizItem>();
          [...workspace.quizBank, ...subQ].forEach((q) => mergedQ.set(q.id, q));
          const canonBySetLemma = new Map<string, string>();
          const canonGlobalLemma = new Map<string, string>();
          for (const w of targetWords) {
            const base = String(w.term || '').trim().toLowerCase();
            if (!base) continue;
            canonBySetLemma.set(`${w.setId}::${base}`, base);
            canonGlobalLemma.set(base, base);
            for (const c of getLemmaCandidates(base)) {
              const ck = `${w.setId}::${c}`;
              if (!canonBySetLemma.has(ck)) canonBySetLemma.set(ck, base);
              if (!canonGlobalLemma.has(c)) canonGlobalLemma.set(c, base);
            }
          }
          const bump = (sid: string, term: string, qType?: string) => {
            const rawLower = term.trim().toLowerCase();
            if (quizCountByWordKey && (!hasScope || scopedSetIds.has(sid))) {
              let resolved = canonBySetLemma.get(`${sid}::${rawLower}`);
              if (!resolved) {
                for (const c of getLemmaCandidates(rawLower)) {
                  const hit = canonBySetLemma.get(`${sid}::${c}`);
                  if (hit) {
                    resolved = hit;
                    break;
                  }
                }
              }
              const k = `${sid}::${resolved || rawLower}`;
              if (!countQuizType || qType === countQuizType) {
                quizCountByWordKey.set(k, (quizCountByWordKey.get(k) || 0) + 1);
              }
              if (quizCountsByTypeByWordKey && (qType === 'multiple_choice_cloze' || qType === 'letter_hint_cloze' || qType === 'word_bank_cloze')) {
                if (!quizCountsByTypeByWordKey.has(k)) {
                  quizCountsByTypeByWordKey.set(k, { multiple_choice_cloze: 0, letter_hint_cloze: 0, word_bank_cloze: 0 });
                }
                quizCountsByTypeByWordKey.get(k)![qType]++;
              }
            }
            if (globalQuizCountByLemma) {
              let gResolved = canonGlobalLemma.get(rawLower);
              if (!gResolved) {
                for (const c of getLemmaCandidates(rawLower)) {
                  const hit = canonGlobalLemma.get(c);
                  if (hit) {
                    gResolved = hit;
                    break;
                  }
                }
              }
              const gk = gResolved || rawLower;
              globalQuizCountByLemma.set(gk, (globalQuizCountByLemma.get(gk) || 0) + 1);
            }
          };
          for (const q of mergedQ.values()) {
            if (!needGlobalCount && hasScope && !scopedSetIds.has(q.setId)) continue;
            // countQuizType applied in bump so quizCountsByType stays complete
            if (q.type === 'word_bank_cloze') {
              for (const ans of q.answers ?? []) {
                const t = typeof ans === 'string' ? ans : String((ans as unknown as Record<string, unknown>)?.term || '');
                if (t.trim()) bump(q.setId, t, q.type);
              }
            } else if ('targetTerm' in q && q.targetTerm) {
              bump(q.setId, String(q.targetTerm), q.type);
              if (existingSentencesByLemma && q.sentence) {
                const rawLower = String(q.targetTerm).trim().toLowerCase();
                let gKey = canonGlobalLemma.get(rawLower);
                if (!gKey) {
                  for (const c of getLemmaCandidates(rawLower)) {
                    const hit = canonGlobalLemma.get(c);
                    if (hit) { gKey = hit; break; }
                  }
                }
                const k = gKey || rawLower;
                const list = existingSentencesByLemma.get(k) || [];
                if (list.length < 3) {
                  const cleanS = String(q.sentence)
                    .replace(/[a-zA-Z]*\{\{BLANK\}\}[a-zA-Z]*/g, '{{BLANK}}')
                    .replace(/[a-zA-Z]*_{3,}[a-zA-Z]*/g, '{{BLANK}}')
                    .trim();
                  if (cleanS && !list.includes(cleanS)) {
                    list.push(cleanS);
                    existingSentencesByLemma.set(k, list);
                  }
                }
              }
            }
          }
        }

        const setTitleById = new Map(workspace.wordSets.map((ws) => [ws.id, ws.title]));
        const includeSameSetDistractors = args.includeSameSetDistractors === true;
        const wordsBySetPos = new Map<string, Array<{ term: string; pos: string; definition: string; posCount: number }>>();
        if (includeSameSetDistractors) {
          for (const w of workspace.words) {
            const groups = normalizePosGroups(w.pos);
            const posCount = groups.length || 1;
            for (const g of groups.length > 0 ? groups : ['']) {
              const key = `${w.setId}::${g}`;
              if (!wordsBySetPos.has(key)) wordsBySetPos.set(key, []);
              wordsBySetPos.get(key)!.push({ term: w.term, pos: w.pos, definition: w.definition, posCount });
            }
          }
          for (const list of wordsBySetPos.values()) {
            list.sort((a, b) => a.posCount - b.posCount);
          }
        }

        const cooldownThreshold = workspace.settings?.cooldownThreshold ?? 15;
        let analyzedAll = targetWords.map((w) => {
          const base = analyzeWordPriority(w, workspace.practiceLogs, cooldownThreshold);
          const extra: Record<string, unknown> = {
            setTitle: setTitleById.get(w.setId) || w.setId,
          };
          const lowerTerm = String(w.term || '').trim().toLowerCase();
          if (quizCountByWordKey) {
            const wk = `${w.setId}::${lowerTerm}`;
            extra.quizCount = quizCountByWordKey.get(wk) || 0;
            const byT = quizCountsByTypeByWordKey?.get(wk) || {
              multiple_choice_cloze: 0,
              letter_hint_cloze: 0,
              word_bank_cloze: 0,
            };
            extra.quizCountsByType = byT;
            const checkTypes = targetTypes.length > 0 ? targetTypes : Array.from(allStandardTypes);
            extra.missingTypes = checkTypes.filter((t) => (byT as Record<string, number>)[t] === 0);
          }
          if (globalQuizCountByLemma) {
            extra.globalQuizCount = globalQuizCountByLemma.get(lowerTerm) || 0;
          }
          if (existingSentencesByLemma) {
            extra.existingSentences = existingSentencesByLemma.get(lowerTerm) || [];
          }
          if (includeSameSetDistractors) {
            const groups = normalizePosGroups(w.pos);
            const seenTerms = new Set<string>([lowerTerm]);
            const targetIsSingleLowerWord = /^[a-z][a-z'-]*$/.test(String(w.term || '').trim());
            const strictSingleLower = args.wordsOnly === true || targetIsSingleLowerWord;
            const noPhrases = args.excludePhrases === true || strictSingleLower;
            const picked: Array<{ term: string; pos: string; definition: string }> = [];
            const tryAddFromGroup = (g: string, maxCount: number, isFallback = false) => {
              for (const c of wordsBySetPos.get(`${w.setId}::${g}`) || []) {
                const ct = c.term.trim();
                const cl = ct.toLowerCase();
                if (seenTerms.has(cl)) continue;
                if (/[()]/.test(ct)) continue;
                if ((noPhrases || isFallback) && /\s/.test(ct)) continue;
                if ((strictSingleLower || isFallback) && !/^[a-z][a-z'-]*$/.test(ct)) continue;
                seenTerms.add(cl);
                picked.push({ term: c.term, pos: c.pos, definition: c.definition });
                if (picked.length >= maxCount) break;
              }
            };
            for (const g of groups.length > 0 ? groups : ['']) {
              tryAddFromGroup(g, 6);
              if (picked.length >= 6) break;
            }
            let distractorFallback = false;
            if (picked.length < 3) {
              const fallbackMap: Record<string, string[]> = {
                abbr: ['n'],
                prep: ['adv', 'conj'],
                conj: ['adv', 'prep'],
                pron: ['n'],
                int: ['adv', 'adj'],
              };
              const fbGroups = new Set<string>();
              for (const g of groups) {
                for (const fg of fallbackMap[g] || []) fbGroups.add(fg);
              }
              for (const fg of fbGroups) {
                if (picked.length >= 3) break;
                const before = picked.length;
                tryAddFromGroup(fg, 3, true);
                if (picked.length > before) distractorFallback = true;
              }
              if (picked.length < 3) {
                for (const [k] of wordsBySetPos.entries()) {
                  if (!k.startsWith(`${w.setId}::`)) continue;
                  const g = k.slice(w.setId.length + 2);
                  const before = picked.length;
                  tryAddFromGroup(g, 3, true);
                  if (picked.length > before) distractorFallback = true;
                  if (picked.length >= 3) break;
                }
              }
            }
            extra.sameSetDistractors = picked;
            if (distractorFallback) {
              extra.distractorFallback = true;
              extra.insufficientSamePosDistractors = true;
            }
          }
          return { ...base, ...extra };
        });

        if (hasMaxQuizCount) {
          analyzedAll = analyzedAll.filter((item) => ((item as { quizCount?: number }).quizCount ?? 0) <= maxQuizCount);
        }
        if (hasGlobalMaxQuizCount) {
          analyzedAll = analyzedAll.filter(
            (item) => ((item as { globalQuizCount?: number }).globalQuizCount ?? 0) <= globalMaxQuizCount
          );
        }

        const useRandom = args.random === true;
        const shuffleInPlace = <T,>(arr: T[]) => {
          for (let i = arr.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [arr[i], arr[j]] = [arr[j], arr[i]];
          }
          return arr;
        };
        let sorted = analyzedAll;
        if (useRandom && (prioritizeGlobalLowQuizCount || prioritizeLowQuizCount)) {
          const buckets = new Map<number, typeof analyzedAll>();
          for (const item of analyzedAll) {
            const key = prioritizeGlobalLowQuizCount
              ? ((item as { globalQuizCount?: number }).globalQuizCount ?? 0)
              : ((item as { quizCount?: number }).quizCount ?? 0);
            if (!buckets.has(key)) buckets.set(key, []);
            buckets.get(key)!.push(item);
          }
          sorted = Array.from(buckets.keys())
            .sort((a, b) => a - b)
            .flatMap((k) => shuffleInPlace(buckets.get(k)!));
        } else if (useRandom) {
          sorted = shuffleInPlace([...analyzedAll]);
        } else {
          sorted = analyzedAll.sort((a, b) => {
            if (targetTypes.length > 0) {
              const ma = ((a as { missingTypes?: string[] }).missingTypes || []).length;
              const mb = ((b as { missingTypes?: string[] }).missingTypes || []).length;
              if (ma !== mb) return mb - ma;
            }
            const qa = (a as { quizCount?: number }).quizCount ?? 0;
            const qb = (b as { quizCount?: number }).quizCount ?? 0;
            const ga = (a as { globalQuizCount?: number }).globalQuizCount ?? 0;
            const gb = (b as { globalQuizCount?: number }).globalQuizCount ?? 0;
            if (prioritizeGlobalLowQuizCount) {
              if (ga !== gb) return ga - gb;
              if (qa !== qb) return qa - qb;
              return a.priorityTier - b.priorityTier;
            }
            if (prioritizeLowQuizCount) {
              if (qa !== qb) return qa - qb;
              return a.priorityTier - b.priorityTier;
            }
            if (a.priorityTier !== b.priorityTier) return a.priorityTier - b.priorityTier;
            return qa - qb;
          });
        }
        let analyzed = sorted.slice(offset, offset + limit);
        if (args.balancedPosForCloze === true) {
          const quotas: Array<[string, number]> = [
            ['v', 3],
            ['n', 3],
            ['adj', 3],
            ['adv', 1],
          ];
          const pickedIds = new Set<string>();
          const balanced: typeof sorted = [];
          for (const [posKey, quota] of quotas) {
            let count = 0;
            for (const item of sorted) {
              if (count >= quota) break;
              if (pickedIds.has(item.word.id)) continue;
              if (normalizePosGroups(item.word.pos).includes(posKey)) {
                pickedIds.add(item.word.id);
                balanced.push(item);
                count++;
              }
            }
          }
          const targetLen = typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : 10;
          for (const item of sorted) {
            if (balanced.length >= targetLen) break;
            if (pickedIds.has(item.word.id)) continue;
            pickedIds.add(item.word.id);
            balanced.push(item);
          }
          analyzed = balanced;
        }
        const hasMore = args.balancedPosForCloze === true ? false : offset + analyzed.length < sorted.length;

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    setId: scopedSetId,
                    totalCandidates: sorted.length,
                    offset,
                    limit,
                    hasMore,
                    nextOffset: hasMore ? offset + analyzed.length : null,
                    words: analyzed,
                  }),
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'get_used_words') {
        const filterType = typeof args.type === 'string' ? args.type.trim() : '';
        let scopedSetId: string | null = null;
        if (typeof args.setId === 'string' && args.setId.trim()) {
          const rawKey = args.setId.trim();
          const matchedSet = workspace.wordSets.find(
            (s) => s.id === rawKey || s.title.trim().toLowerCase() === rawKey.toLowerCase()
          );
          if (!matchedSet) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                error: { code: -32602, message: `找不到單字集：${rawKey}` },
              },
              { headers: CORS_HEADERS }
            );
          }
          scopedSetId = matchedSet.id;
        }

        const rawOffset = typeof args.offset === 'number' ? Math.floor(args.offset) : 0;
        const offset = Math.max(0, rawOffset);
        const limit =
          typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : Infinity;

        const byType: Record<string, Map<string, number>> = {
          word_bank_cloze: new Map(),
          multiple_choice_cloze: new Map(),
          letter_hint_cloze: new Map(),
        };
        const rawByType: Record<string, Map<string, number>> = {
          word_bank_cloze: new Map(),
          multiple_choice_cloze: new Map(),
          letter_hint_cloze: new Map(),
        };

        const subQuizzes = await loadMcpQuizzesFromSubcollection();
        const mergedMap = new Map<string, (typeof workspace.quizBank)[number]>();
        [...workspace.quizBank, ...subQuizzes].forEach((q) => mergedMap.set(q.id, q));

        const canonTermMap = new Map<string, string>();
        const relevantWords = scopedSetId
          ? workspace.words.filter((w) => w.setId === scopedSetId)
          : workspace.words;
        for (const w of relevantWords) {
          const base = String(w.term || '').trim().toLowerCase();
          if (!base) continue;
          canonTermMap.set(base, base);
        }
        for (const w of relevantWords) {
          const base = String(w.term || '').trim().toLowerCase();
          if (!base) continue;
          for (const c of getLemmaCandidates(base)) {
            if (!canonTermMap.has(c)) canonTermMap.set(c, base);
          }
        }
        const toCanonicalTerm = (raw: string): string => {
          const lower = raw.trim().toLowerCase();
          const direct = canonTermMap.get(lower);
          if (direct) return direct;
          for (const c of getLemmaCandidates(lower)) {
            const hit = canonTermMap.get(c);
            if (hit) return hit;
          }
          return lower;
        };

        const excludeBelowDivider =
          typeof args.excludeBelowDivider === 'boolean' ? args.excludeBelowDivider : !scopedSetId;
        const belowIds = excludeBelowDivider
          ? new Set(workspace.wordSets.filter((ws) => ws.belowDivider === true).map((ws) => ws.id))
          : null;

        for (const q of mergedMap.values()) {
          if (scopedSetId && q.setId !== scopedSetId) continue;
          if (belowIds && belowIds.has(q.setId)) continue;
          if (!byType[q.type]) continue;
          if (q.type === 'word_bank_cloze') {
            const extractedTerms = new Set<string>();
            for (const opt of q.options ?? []) {
              const raw = opt as unknown;
              let t = '';
              if (typeof raw === 'string') {
                t = raw.replace(/^(?:\([A-J]\)\s*|[A-J][\.\)\:]\s*|[A-J]\s+)/i, '').trim();
              } else if (raw && typeof raw === 'object') {
                const obj = raw as Record<string, unknown>;
                t = String(obj.term || obj.word || obj.text || obj.value || '').trim();
              }
              if (t && !/^[A-J]$/i.test(t)) extractedTerms.add(t.toLowerCase());
            }
            for (const ans of q.answers ?? []) {
              const raw = ans as unknown;
              let t = '';
              if (typeof raw === 'string') {
                t = raw.replace(/^(?:\([A-J]\)\s*|[A-J][\.\)\:]\s*|[A-J]\s+)/i, '').trim();
              } else if (raw && typeof raw === 'object') {
                const obj = raw as Record<string, unknown>;
                t = String(obj.term || obj.word || obj.answer || obj.text || obj.value || '').trim();
              }
              if (t && !/^[A-J]$/i.test(t)) extractedTerms.add(t.toLowerCase());
            }
            for (const rawKey of extractedTerms) {
              rawByType[q.type].set(rawKey, (rawByType[q.type].get(rawKey) ?? 0) + 1);
            }
            const canonExtracted = new Set(Array.from(extractedTerms).map(toCanonicalTerm));
            for (const key of canonExtracted) {
              byType[q.type].set(key, (byType[q.type].get(key) ?? 0) + 1);
            }
          } else if ('targetTerm' in q && q.targetTerm) {
            const term = String(q.targetTerm).trim();
            if (term) {
              const rawLower = term.toLowerCase();
              rawByType[q.type].set(rawLower, (rawByType[q.type].get(rawLower) ?? 0) + 1);
              const key = toCanonicalTerm(term);
              byType[q.type].set(key, (byType[q.type].get(key) ?? 0) + 1);
            }
          }
        }

        const groupByLemma = args.groupByLemma === true;
        const sortBy = String(args.sortBy || 'alphabetical');
        const compareEntry = (a: { term: string; count: number }, b: { term: string; count: number }) => {
          if (sortBy === 'count_desc') return b.count - a.count || a.term.localeCompare(b.term);
          if (sortBy === 'count_asc') return a.count - b.count || a.term.localeCompare(b.term);
          return a.term.localeCompare(b.term);
        };
        const formatMap = (m: Map<string, number>, rawM?: Map<string, number>) => {
          let allEntries: Array<{ term: string; count: number; variants?: Array<{ term: string; count: number }> }>;
          if (groupByLemma && rawM) {
            const grouped = new Map<string, { total: number; variants: Array<{ term: string; count: number }> }>();
            for (const [rawTerm, count] of rawM.entries()) {
              const canon = toCanonicalTerm(rawTerm);
              const cands = getLemmaCandidates(canon).sort((a, b) => a.length - b.length || a.localeCompare(b));
              const root = cands[0] || canon;
              if (!grouped.has(root)) grouped.set(root, { total: 0, variants: [] });
              const g = grouped.get(root)!;
              g.total += count;
              g.variants.push({ term: rawTerm, count });
            }
            allEntries = Array.from(grouped.entries())
              .map(([term, info]) => ({
                term,
                count: info.total,
                variants: info.variants.sort((a, b) => b.count - a.count || a.term.localeCompare(b.term)),
              }))
              .sort(compareEntry);
          } else {
            allEntries = Array.from(m.entries())
              .map(([term, count]) => ({ term, count }))
              .sort(compareEntry);
          }
          const paged = Number.isFinite(limit)
            ? allEntries.slice(offset, offset + limit)
            : allEntries.slice(offset);
          const hasMore = offset + paged.length < allEntries.length;
          return {
            uniqueCount: allEntries.length,
            offset,
            limit: Number.isFinite(limit) ? limit : null,
            returnedCount: paged.length,
            hasMore,
            nextOffset: hasMore ? offset + paged.length : null,
            terms: paged,
          };
        };

        const payload = filterType && byType[filterType]
          ? { setId: scopedSetId, [filterType]: formatMap(byType[filterType], rawByType[filterType]) }
          : {
              setId: scopedSetId,
              word_bank_cloze: formatMap(byType.word_bank_cloze, rawByType.word_bank_cloze),
              multiple_choice_cloze: formatMap(byType.multiple_choice_cloze, rawByType.multiple_choice_cloze),
              letter_hint_cloze: formatMap(byType.letter_hint_cloze, rawByType.letter_hint_cloze),
            };

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(payload) }],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'check_question_hash') {
        const normalizeStemForHash = (s: string) =>
          s
            .replace(/[\u2018\u2019]/g, "'")
            .replace(/[\u201C\u201D]/g, '"')
            .trim();
        const subQuizzes = await loadMcpQuizzesFromSubcollection();
        const allQuizzes = [...workspace.quizBank, ...subQuizzes];
        const archivedHashes = new Set(
          Object.entries(workspace.settings?.questionRatings || {})
            .filter(([, score]) => score >= 4)
            .map(([h]) => h)
        );
        const logHashes = new Set(workspace.practiceLogs.map((l) => l.questionHash));
        const stemHashesByQuiz = allQuizzes.map((q) => {
          const stem = q.type === 'word_bank_cloze' ? q.passage : q.sentence || '';
          return {
            q,
            hashes: stem
              ? new Set([computeQuestionHash(stem), computeQuestionHash(normalizeStemForHash(stem))])
              : new Set<string>(),
          };
        });

        const checkOne = (rawText: string) => {
          const hash = computeQuestionHash(rawText);
          const normalizedHash = computeQuestionHash(normalizeStemForHash(rawText));
          const matchedQuizzes = stemHashesByQuiz
            .filter(
              ({ q, hashes }) =>
                q.questionHash === hash ||
                q.questionHash === normalizedHash ||
                hashes.has(hash) ||
                hashes.has(normalizedHash)
            )
            .map(({ q }) => q);
          const candidateHashes = new Set<string>([hash, normalizedHash]);
          for (const q of matchedQuizzes) {
            if (q.questionHash) candidateHashes.add(q.questionHash);
          }
          const inLogs = Array.from(candidateHashes).some((h) => logHashes.has(h));
          const inBank = matchedQuizzes.length > 0;
          const isArchived = Array.from(candidateHashes).some((h) => archivedHashes.has(h));
          return {
            questionHash: hash,
            alreadyExistsOrAnswered: inLogs || inBank || isArchived,
            inPracticeLogs: inLogs,
            inQuizBank: inBank,
            isArchived,
            matchedQuizIds: matchedQuizzes.map((q) => q.id),
          };
        };

        const payload = Array.isArray(args.texts)
          ? {
              results: (args.texts as unknown[]).map((t, index) => ({
                index,
                ...checkOne(String(t || '')),
              })),
            }
          : checkOne(String(args.text || ''));

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: JSON.stringify(payload) }] },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'push_quiz_items') {
        const incoming = (Array.isArray(args.items) ? args.items : []) as QuizItem[];
        const isDryRun = args.dryRun === true;

        if (incoming.length === 0) {
          return NextResponse.json(
            { jsonrpc: '2.0', id, error: { code: -32602, message: 'items 陣列不可為空。' } },
            { headers: CORS_HEADERS }
          );
        }

        const setById = new Map(workspace.wordSets.map((s) => [s.id, s]));
        const setByTitle = new Map(
          workspace.wordSets.map((s) => [s.title.trim().toLowerCase(), s])
        );
        const wordsBySetId = new Map<string, Set<string>>();
        for (const w of workspace.words) {
          if (!wordsBySetId.has(w.setId)) wordsBySetId.set(w.setId, new Set());
          wordsBySetId.get(w.setId)!.add(w.term.trim().toLowerCase());
        }
        const resolveItemSetId = (rawSetId?: string): string | null => {
          const raw = (rawSetId || (typeof args.setId === 'string' ? args.setId : '') || '').trim();
          if (!raw) return workspace.wordSets[0]?.id || 'set-core-academic';
          if (setById.has(raw)) return raw;
          const byTitle = setByTitle.get(raw.toLowerCase());
          return byTitle?.id || null;
        };

        // Pre-save validation across entire batch with structured breakdown
        const lemmaTermsCache = new Map<string, Set<string>>();
        let rejectedByMissingSet = 0;
        let rejectedByMissingWord = 0;
        const rejectedItems: Array<{
          index: number;
          targetTerm: string;
          reasonCode: string;
          detail: string;
        }> = [];

        for (let i = 0; i < incoming.length; i++) {
          const item = incoming[i];
          const targetTermLabel =
            item.type === 'word_bank_cloze' ? String(item.title || '') : String(item.targetTerm || '');
          const targetSetId = resolveItemSetId(item.setId);
          if (!targetSetId) {
            rejectedByMissingSet++;
            if (rejectedItems.length < 20) {
              rejectedItems.push({
                index: i,
                targetTerm: targetTermLabel,
                reasonCode: 'MISSING_SET',
                detail: `找不到單字集 "${item.setId || args.setId}"`,
              });
            }
            continue;
          }
          let lemmaTerms = lemmaTermsCache.get(targetSetId);
          if (!lemmaTerms) {
            lemmaTerms = buildTermSet(workspace.words.filter((w) => w.setId === targetSetId));
            lemmaTermsCache.set(targetSetId, lemmaTerms);
          }
          const verr = validateQuizAgainstTerms(item as unknown as Record<string, unknown>, lemmaTerms);
          if (verr) {
            rejectedByMissingWord++;
            if (rejectedItems.length < 20) {
              const reasonCode = verr.includes('選項') ? 'OPTION_NOT_IN_SET' : 'TARGET_NOT_IN_SET';
              rejectedItems.push({
                index: i,
                targetTerm: targetTermLabel,
                reasonCode,
                detail: verr,
              });
            }
          }
        }

        if (rejectedByMissingSet > 0 || rejectedByMissingWord > 0) {
          if (isDryRun) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                result: {
                  content: [
                    {
                      type: 'text',
                      text: JSON.stringify({
                        dryRun: true,
                        wouldInsertCount: 0,
                        skippedDuplicates: [],
                        rejectedItems,
                        totalIncoming: incoming.length,
                        rejectedTotal: rejectedByMissingSet + rejectedByMissingWord,
                      }),
                    },
                  ],
                },
              },
              { headers: CORS_HEADERS }
            );
          }
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      error: 'Pre-save validation failed（未寫入任何題目）',
                      totalIncoming: incoming.length,
                      rejectedTotal: rejectedByMissingSet + rejectedByMissingWord,
                      rejectedByMissingSet,
                      rejectedByMissingWord,
                      rejectedItems,
                    }),
                  },
                ],
              },
            },
            { headers: CORS_HEADERS }
          );
        }

        // Pre-save format validation for all quiz types
        for (let i = 0; i < incoming.length; i++) {
          const item = incoming[i];
          const targetSetId = resolveItemSetId(item.setId)!;
          const allowedTerms = wordsBySetId.get(targetSetId);
          if (item.type === 'word_bank_cloze') {
            // 支援內嵌標記語法：在 passage 直接寫 10 個 {{word}}（或 {{1:word}}），由後端自動轉成 (1) ______ ～ (10) ______ 並對齊 answers，徹底杜絕空格與答案錯位
            if (typeof item.passage === 'string' && /\{\{[^}]+\}\}/.test(item.passage)) {
              const inlineMatches = [...item.passage.matchAll(/\{\{\s*(?:\d+\s*[:：]\s*)?([^}]+?)\s*\}\}/g)];
              if (inlineMatches.length === 10) {
                const extractedTerms = inlineMatches.map((m) => m[1].trim());
                let blankIdx = 0;
                item.passage = item.passage.replace(/\{\{\s*(?:\d+\s*[:：]\s*)?[^}]+?\s*\}\}/g, () => {
                  blankIdx += 1;
                  return `(${blankIdx}) ______`;
                });
                const existingAnswers = Array.isArray(item.answers) ? item.answers : [];
                item.answers = extractedTerms.map((term, idx) => {
                  const raw = existingAnswers[idx] as unknown as Record<string, unknown> | string | undefined;
                  const explanation =
                    raw && typeof raw === 'object' ? String(raw.explanation || '').trim() : '';
                  return {
                    blankNumber: idx + 1,
                    optionLetter: '',
                    wordId: '',
                    term,
                    explanation,
                  };
                });
                item.options = [];
              }
            }

            const blankMatches = item.passage?.match(/\(\d+\)\s*______/g) || [];
            if (blankMatches.length !== 10) {
              return NextResponse.json(
                {
                  jsonrpc: '2.0',
                  id,
                  error: {
                    code: -32602,
                    message: `Pre-save validation failed: 文意選填短文必須嚴格包含 10 個空格佔位符 (1) ______ ～ (10) ______（或 10 個內嵌 {{單字}} 標記），目前偵測到 ${blankMatches.length} 個。`,
                  },
                },
                { headers: CORS_HEADERS }
              );
            }
            if ((!Array.isArray(item.options) || item.options.length === 0) && Array.isArray(item.answers) && item.answers.length === 10) {
              const letters = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'];
              const setWords = workspace.words.filter((w) => w.setId === targetSetId);
              const findSetWord = (t: string) => {
                const cands = new Set(getLemmaCandidates(t));
                return setWords.find((w) => getLemmaCandidates(w.term).some((c) => cands.has(c)));
              };
              const shuffledIndices = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
              for (let k = shuffledIndices.length - 1; k > 0; k--) {
                const r = Math.floor(Math.random() * (k + 1));
                [shuffledIndices[k], shuffledIndices[r]] = [shuffledIndices[r], shuffledIndices[k]];
              }
              const letterByAnsIdx = new Map<number, string>();
              const builtOptions = shuffledIndices.map((ansIdx, optPos) => {
                const rawAns = item.answers[ansIdx] as unknown as Record<string, unknown>;
                const ansTerm = typeof rawAns === 'string' ? rawAns : String(rawAns?.term || '').trim();
                const matchedW = findSetWord(ansTerm);
                const letter = letters[optPos];
                letterByAnsIdx.set(ansIdx, letter);
                return {
                  letter,
                  wordId: matchedW?.id || `w-auto-${ansIdx}`,
                  term: ansTerm || matchedW?.term || '',
                  pos: matchedW?.pos || 'n.',
                  definition: matchedW?.definition || '',
                };
              });
              item.options = builtOptions as typeof item.options;
              item.answers = item.answers.map((rawAns, ansIdx) => {
                const obj = typeof rawAns === 'string' ? { term: rawAns } : (rawAns as unknown as Record<string, unknown>);
                const ansTerm = String(obj.term || '').trim();
                const matchedW = findSetWord(ansTerm);
                return {
                  blankNumber: ansIdx + 1,
                  optionLetter: letterByAnsIdx.get(ansIdx) || letters[ansIdx],
                  wordId: matchedW?.id || `w-auto-${ansIdx}`,
                  term: ansTerm,
                  explanation: String(obj.explanation || '').trim(),
                };
              });
            }
            if (!Array.isArray(item.options) || item.options.length !== 10 || !Array.isArray(item.answers) || item.answers.length !== 10) {
              return NextResponse.json(
                {
                  jsonrpc: '2.0',
                  id,
                  error: {
                    code: -32602,
                    message: 'Pre-save validation failed: options 與 answers 陣列長度必須皆為 10。',
                  },
                },
                { headers: CORS_HEADERS }
              );
            }
            const uniqueTerms = new Set(
              item.options
                .map((o) => {
                  const raw = o as unknown;
                  if (typeof raw === 'string') return raw.replace(/^(?:\([A-J]\)\s*|[A-J][\.\)\:]\s*|[A-J]\s+)/i, '').trim().toLowerCase();
                  const obj = (raw || {}) as Record<string, unknown>;
                  return String(obj.term || obj.word || obj.text || obj.value || '').trim().toLowerCase();
                })
                .filter(Boolean)
            );
            if (uniqueTerms.size !== 10) {
              return NextResponse.json(
                {
                  jsonrpc: '2.0',
                  id,
                  error: {
                    code: -32602,
                    message: 'Pre-save validation failed: 10 個選項單字不可重複。',
                  },
                },
                { headers: CORS_HEADERS }
              );
            }
            if (allowedTerms && allowedTerms.size > 0) {
              for (const optTerm of uniqueTerms) {
                const matched =
                  allowedTerms.has(optTerm) ||
                  getLemmaCandidates(optTerm).some((c) => allowedTerms.has(c));
                if (!matched) {
                  return NextResponse.json(
                    {
                      jsonrpc: '2.0',
                      id,
                      error: {
                        code: -32602,
                        message: `Pre-save validation failed (第 ${i + 1} 題): 選項 "${optTerm}" 不在目標單字集內，所有選項皆須來自單字集內的單字（支援變化形）。`,
                      },
                    },
                    { headers: CORS_HEADERS }
                  );
                }
              }
            }
            // Validate and auto-verify that answers[j].optionLetter matches answers[j].term in options
            const wbLetters = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'];
            const optMapByLetter = new Map<string, string>();
            item.options.slice(0, 10).forEach((o, idx) => {
              const raw = o as unknown;
              let letter = wbLetters[idx];
              let term = '';
              if (typeof raw === 'string') {
                term = raw.replace(/^(?:\([A-J]\)\s*|[A-J][\.\)\:]\s*|[A-J]\s+)/i, '').trim().toLowerCase();
              } else if (raw && typeof raw === 'object') {
                const obj = raw as Record<string, unknown>;
                letter = String(obj.letter || obj.label || wbLetters[idx]).replace(/[()]/g, '').toUpperCase().slice(0, 1);
                term = String(obj.term || obj.word || obj.text || obj.value || '').trim().toLowerCase();
              }
              if (letter && term) optMapByLetter.set(letter, term);
            });
            for (const ans of item.answers) {
              const aObj = (ans || {}) as unknown as Record<string, unknown>;
              const bNum = Number(aObj.blankNumber || aObj.blank_index || 0);
              const aLetter = String(aObj.optionLetter || aObj.letter || aObj.answer || '').replace(/[()]/g, '').toUpperCase().slice(0, 1);
              const aTerm = String(aObj.term || aObj.word || aObj.text || '').replace(/^(?:\([A-J]\)\s*|[A-J][\.\)\:]\s*|[A-J]\s+)/i, '').trim().toLowerCase();
              const aExplanation = String(aObj.explanation || '').trim();
              if (!aExplanation) {
                return NextResponse.json(
                  {
                    jsonrpc: '2.0',
                    id,
                    error: {
                      code: -32602,
                      message: `Pre-save validation failed (第 ${i + 1} 題 第 ${bNum} 格): 缺少 explanation 中文翻譯與解析，請為每一格提供完整中文說明。`,
                    },
                  },
                  { headers: CORS_HEADERS }
                );
              }
              const optTermForLetter = optMapByLetter.get(aLetter);
              if (aTerm && optTermForLetter && aTerm !== optTermForLetter) {
                return NextResponse.json(
                  {
                    jsonrpc: '2.0',
                    id,
                    error: {
                      code: -32602,
                      message: `Pre-save validation failed (第 ${i + 1} 題 第 ${bNum} 格): answers 中的 optionLetter (${aLetter}) 對應到 options 的 "${optTermForLetter}"，但 answers.term 卻是 "${aTerm}"（選項洗牌後未同步更新答案代號）。請確保 optionLetter 與 options 完全一致。`,
                    },
                  },
                  { headers: CORS_HEADERS }
                );
              }
            }
          } else {
            // 單句題型 (letter_hint_cloze / multiple_choice_cloze) 嚴格校驗
            const explanation = String(item.explanation || '').trim();
            if (!explanation) {
              return NextResponse.json(
                {
                  jsonrpc: '2.0',
                  id,
                  error: {
                    code: -32602,
                    message: `Pre-save validation failed (第 ${i + 1} 題): 缺少 explanation 欄位，請提供整句中文翻譯與各選項中文釋義。`,
                  },
                },
                { headers: CORS_HEADERS }
              );
            }
            const term = String(item.targetTerm || '').trim();
            if (!term || /^\d+$/.test(term)) {
              return NextResponse.json(
                {
                  jsonrpc: '2.0',
                  id,
                  error: {
                    code: -32602,
                    message: `Pre-save validation failed (第 ${i + 1} 題): targetTerm 不可為空或純數字。`,
                  },
                },
                { headers: CORS_HEADERS }
              );
            }
            const rawComplexity = (item as { complexity?: unknown }).complexity;
            if (
              rawComplexity !== undefined &&
              rawComplexity !== 'simple' &&
              rawComplexity !== 'complex'
            ) {
              return NextResponse.json(
                {
                  jsonrpc: '2.0',
                  id,
                  error: {
                    code: -32602,
                    message: `Pre-save validation failed (第 ${i + 1} 題): complexity 只能是 \"simple\" 或 \"complex\"。`,
                  },
                },
                { headers: CORS_HEADERS }
              );
            }
            const sentence = String(item.sentence || '').trim();
            if (!sentence || sentence.includes('【文意選填')) {
              return NextResponse.json(
                {
                  jsonrpc: '2.0',
                  id,
                  error: {
                    code: -32602,
                    message: `Pre-save validation failed (第 ${i + 1} 題): 單句題型必須有完整 sentence，且不可混入文意選填短文。`,
                  },
                },
                { headers: CORS_HEADERS }
              );
            }
            const sanitizedCheckSentence = sentence
              .replace(/[a-zA-Z]*\{\{BLANK\}\}[a-zA-Z]*/g, '{{BLANK}}')
              .replace(/[a-zA-Z]*_{3,}[a-zA-Z]*/g, '{{BLANK}}');
            const blankCount = (sanitizedCheckSentence.match(/\{\{BLANK\}\}/g) || []).length;
            if (blankCount !== 1) {
              return NextResponse.json(
                {
                  jsonrpc: '2.0',
                  id,
                  error: {
                    code: -32602,
                    message: `Pre-save validation failed (第 ${i + 1} 題): 單句題型 sentence 必須嚴格包含 1 個 {{BLANK}}，目前偵測到 ${blankCount} 個。`,
                  },
                },
                { headers: CORS_HEADERS }
              );
            }
            if (allowedTerms && allowedTerms.size > 0) {
              const targetTermMap = new Map<string, boolean>();
              for (const t of allowedTerms) {
                targetTermMap.set(t, true);
                const np = normalizePhraseFormula(t);
                if (np) targetTermMap.set(np, true);
              }
              const baseTerm = 'baseTerm' in item ? String(item.baseTerm || '') : '';
              if (!matchTermInMap(targetTermMap, term, baseTerm)) {
                const actualSets: string[] = [];
                for (const [sid, tSet] of wordsBySetId.entries()) {
                  if (sid === targetSetId) continue;
                  const sMap = new Map<string, boolean>();
                  for (const t of tSet) {
                    sMap.set(t, true);
                    const np = normalizePhraseFormula(t);
                    if (np) sMap.set(np, true);
                  }
                  if (matchTermInMap(sMap, term, baseTerm)) {
                    const sObj = setById.get(sid);
                    actualSets.push(sObj ? `${sObj.title} (${sid})` : sid);
                  }
                }
                const targetSetTitle = setById.get(targetSetId)?.title || targetSetId;
                const hint =
                  actualSets.length > 0
                    ? `該字實際存在於：${actualSets.join('、')}。`
                    : '全庫所有單字集皆未收錄此字，請先確認拼字或新增至單字集。';
                return NextResponse.json(
                  {
                    jsonrpc: '2.0',
                    id,
                    error: {
                      code: -32602,
                      message: `Pre-save validation failed (第 ${i + 1} 題): targetTerm "${term}" 不存在於目標單字集「${targetSetTitle}」中。${hint}`,
                    },
                  },
                  { headers: CORS_HEADERS }
                );
              }
            }
            if (
              item.type === 'letter_hint_cloze' &&
              (/\s+/.test(term) || String(item.pos || '').toLowerCase().includes('phr'))
            ) {
              return NextResponse.json(
                {
                  jsonrpc: '2.0',
                  id,
                  error: {
                    code: -32602,
                    message: `Pre-save validation failed (第 ${i + 1} 題): letter_hint_cloze（文意字彙）僅支援「單字」，不可推入多字片語（"${term}"），片語請改用 multiple_choice_cloze。`,
                  },
                },
                { headers: CORS_HEADERS }
              );
            }
            if (item.type === 'multiple_choice_cloze' && Array.isArray(item.options) && item.options.length > 0) {
              const opts = item.options;
              const extractMcTerm = (o: unknown) => {
                if (typeof o === 'string') return o.trim();
                if (o && typeof o === 'object') {
                  const obj = o as Record<string, unknown>;
                  return String(obj.term || obj.word || obj.text || obj.value || '').trim();
                }
                return '';
              };
              const validOpts = opts.filter((o) => {
                const t = extractMcTerm(o);
                return t !== '' && t !== '.';
              });
              if (validOpts.length !== 4) {
                return NextResponse.json(
                  {
                    jsonrpc: '2.0',
                    id,
                    error: {
                      code: -32602,
                      message: `Pre-save validation failed (第 ${i + 1} 題): multiple_choice_cloze 若提供 options 則必須包含 4 個有效選項（亦可省略 options，由前端自動從單字集隨機抽選干擾項）。`,
                    },
                  },
                  { headers: CORS_HEADERS }
                );
              }
              if (allowedTerms && allowedTerms.size > 0) {
                for (const o of validOpts) {
                  const t = extractMcTerm(o).toLowerCase();
                  if (t && !allowedTerms.has(t)) {
                    return NextResponse.json(
                      {
                        jsonrpc: '2.0',
                        id,
                        error: {
                          code: -32602,
                          message: `Pre-save validation failed (第 ${i + 1} 題): 選項 "${t}" 不在目標單字集內，所有選項皆須來自單字集內的單字。`,
                        },
                      },
                      { headers: CORS_HEADERS }
                    );
                  }
                }
              }
            }
          }
        }

        const wordById = new Map(workspace.words.map((w) => [w.id, w]));
        const wordByTerm = new Map(
          workspace.words.map((w) => [w.term.trim().toLowerCase(), w])
        );

        const sanitizeSingleSentenceBlank = (rawSentence: string) =>
          rawSentence
            .replace(/[a-zA-Z]*\{\{BLANK\}\}[a-zA-Z]*/g, '{{BLANK}}')
            .replace(/[a-zA-Z]*_{3,}[a-zA-Z]*/g, '{{BLANK}}')
            .trim();

        const normalizedIncoming = incoming.map((item, idx) => {
          const cleanSentence =
            item.type !== 'word_bank_cloze' && item.sentence
              ? sanitizeSingleSentenceBlank(String(item.sentence))
              : undefined;
          const fallbackText =
            item.type === 'word_bank_cloze' ? item.passage : cleanSentence || item.sentence;

          // Resolve setId (accepts exact id or set title, falls back to top-level args.setId or first set)
          let resolvedSetId =
            item.setId || (typeof args.setId === 'string' ? args.setId : undefined);
          if (!resolvedSetId || !setById.has(resolvedSetId)) {
            const byTitle = resolvedSetId
              ? setByTitle.get(resolvedSetId.trim().toLowerCase())
              : undefined;
            resolvedSetId = byTitle?.id || workspace.wordSets[0]?.id || 'set-core-academic';
          }

          // Resolve wordId for single-word quizzes
          let extraWordPatch: Record<string, string> = {};
          if (item.type !== 'word_bank_cloze') {
            let resolvedWordId = item.wordId;
            if (!resolvedWordId || !wordById.has(resolvedWordId)) {
              const targetKey = item.targetTerm ? item.targetTerm.trim().toLowerCase() : '';
              const matchedWord = targetKey
                ? workspace.words.find(
                    (w) => w.setId === resolvedSetId && w.term.trim().toLowerCase() === targetKey
                  ) || wordByTerm.get(targetKey)
                : undefined;
              if (matchedWord) {
                resolvedWordId = matchedWord.id;
                if (!item.setId && !args.setId) resolvedSetId = matchedWord.setId;
              }
            }
            if (resolvedWordId) {
              extraWordPatch = { wordId: resolvedWordId };
            }
          }

          // 單句四選一選項正規化為 { label: 'A'|'B'|'C'|'D', term }
          const mcLabels = ['A', 'B', 'C', 'D'] as const;
          const mcOptionsPatch =
            item.type === 'multiple_choice_cloze' && Array.isArray(item.options)
              ? {
                  options: item.options.slice(0, 4).map((o, optIdx) => {
                    const rawOpt = o as unknown;
                    if (typeof rawOpt === 'string') {
                      return { label: mcLabels[optIdx], term: rawOpt.trim() };
                    }
                    const obj = (rawOpt || {}) as Record<string, unknown>;
                    const rawLabel = String(obj.label || obj.letter || mcLabels[optIdx])
                      .replace(/[()]/g, '')
                      .trim()
                      .toUpperCase()
                      .slice(0, 1);
                    const label = (mcLabels.includes(rawLabel as (typeof mcLabels)[number])
                      ? rawLabel
                      : mcLabels[optIdx]) as 'A' | 'B' | 'C' | 'D';
                    const term = String(obj.term || obj.word || obj.text || obj.value || '').trim();
                    return { label, term };
                  }),
                }
              : {};

          const sentencePatch = cleanSentence !== undefined ? { sentence: cleanSentence } : {};

          // 單句題型補上句子複雜度標記（AI 未提供時依字數推估）
          const complexityPatch =
            item.type !== 'word_bank_cloze'
              ? {
                  complexity: getSentenceComplexity({
                    complexity: (item as { complexity?: 'simple' | 'complex' }).complexity,
                    sentence: cleanSentence || item.sentence,
                  }),
                }
              : {};

          return {
            ...item,
            ...sentencePatch,
            ...extraWordPatch,
            ...mcOptionsPatch,
            ...complexityPatch,
            setId: resolvedSetId,
            id: item.id || `quiz-mcp-${Date.now()}-${idx}`,
            questionHash:
              item.questionHash ||
              computeQuestionHash(String(fallbackText || `${Date.now()}-${idx}`)),
            createdAt: item.createdAt || new Date().toISOString(),
            source: item.source || ('mcp_agent' as const),
          };
        });

        // Built-in questionHash dedup (same normalization as check_question_hash)
        const existingSubQuizzes = await loadMcpQuizzesFromSubcollection();
        const existingHashes = new Set<string>();
        for (const q of [...workspace.quizBank, ...existingSubQuizzes]) {
          if (q.questionHash) existingHashes.add(q.questionHash);
        }
        for (const l of workspace.practiceLogs || []) {
          if (l.questionHash) existingHashes.add(l.questionHash);
        }
        for (const [h, score] of Object.entries(workspace.settings?.questionRatings || {})) {
          if (score >= 4) existingHashes.add(h);
        }

        const maxQuizzesPerTerm =
          typeof args.maxQuizzesPerTerm === 'number' && args.maxQuizzesPerTerm > 0
            ? Math.floor(args.maxQuizzesPerTerm)
            : Infinity;
        const maxGlobalQuizzesPerTerm =
          typeof args.maxGlobalQuizzesPerTerm === 'number' && args.maxGlobalQuizzesPerTerm > 0
            ? Math.floor(args.maxGlobalQuizzesPerTerm)
            : Infinity;
        const termTypeCountMap = new Map<string, number>();
        const globalTermTypeCountMap = new Map<string, number>();
        if (Number.isFinite(maxQuizzesPerTerm) || Number.isFinite(maxGlobalQuizzesPerTerm)) {
          for (const q of [...workspace.quizBank, ...existingSubQuizzes]) {
            if (q.type !== 'word_bank_cloze' && 'targetTerm' in q && q.targetTerm) {
              const baseLower = String(('baseTerm' in q && q.baseTerm) || q.targetTerm).trim().toLowerCase();
              if (Number.isFinite(maxQuizzesPerTerm)) {
                const tKey = `${q.setId}::${q.type}::${baseLower}`;
                termTypeCountMap.set(tKey, (termTypeCountMap.get(tKey) || 0) + 1);
              }
              if (Number.isFinite(maxGlobalQuizzesPerTerm)) {
                const gKey = `${q.type}::${baseLower}`;
                globalTermTypeCountMap.set(gKey, (globalTermTypeCountMap.get(gKey) || 0) + 1);
              }
            }
          }
        }

        const dedupedIncoming: QuizItem[] = [];
        const dedupedOrigIndices: number[] = [];
        const skippedDuplicates: Array<{ index: number; targetTerm: string; questionHash: string; code: string }> = [];
        let skippedDuplicatesCount = 0;
        const skippedOverQuota: Array<{ index: number; targetTerm: string; existingCount: number; limit: number; code: string }> = [];
        let skippedOverQuotaCount = 0;

        (normalizedIncoming as QuizItem[]).forEach((q, idx) => {
          if (q.questionHash && existingHashes.has(q.questionHash)) {
            skippedDuplicatesCount++;
            if (skippedDuplicates.length < 10) {
              skippedDuplicates.push({
                index: idx,
                targetTerm: q.type === 'word_bank_cloze' ? q.title : q.targetTerm,
                questionHash: q.questionHash,
                code: 'duplicate_hash',
              });
            }
            return;
          }
          if (q.type !== 'word_bank_cloze' && 'targetTerm' in q && q.targetTerm) {
            const baseLower = String(('baseTerm' in q && q.baseTerm) || q.targetTerm).trim().toLowerCase();
            if (Number.isFinite(maxQuizzesPerTerm)) {
              const tKey = `${q.setId}::${q.type}::${baseLower}`;
              const curCount = termTypeCountMap.get(tKey) || 0;
              if (curCount >= maxQuizzesPerTerm) {
                skippedOverQuotaCount++;
                if (skippedOverQuota.length < 20) {
                  skippedOverQuota.push({
                    index: idx,
                    targetTerm: q.targetTerm,
                    existingCount: curCount,
                    limit: maxQuizzesPerTerm,
                    code: 'OVER_QUOTA',
                  });
                }
                return;
              }
              termTypeCountMap.set(tKey, curCount + 1);
            }
            if (Number.isFinite(maxGlobalQuizzesPerTerm)) {
              const gKey = `${q.type}::${baseLower}`;
              const curG = globalTermTypeCountMap.get(gKey) || 0;
              if (curG >= maxGlobalQuizzesPerTerm) {
                skippedOverQuotaCount++;
                if (skippedOverQuota.length < 20) {
                  skippedOverQuota.push({
                    index: idx,
                    targetTerm: q.targetTerm,
                    existingCount: curG,
                    limit: maxGlobalQuizzesPerTerm,
                    code: 'GLOBAL_OVER_QUOTA',
                  });
                }
                return;
              }
              globalTermTypeCountMap.set(gKey, curG + 1);
            }
          }
          if (q.questionHash) existingHashes.add(q.questionHash);
          dedupedIncoming.push(q);
          dedupedOrigIndices.push(idx);
        });

        // Check same-POS distractor sufficiency for multiple_choice_cloze items omitting options
        const warnings: Array<{ index: number; targetTerm: string; code: string; detail: string }> = [];
        const wordsBySetIdList = new Map<string, typeof workspace.words>();
        for (const w of workspace.words) {
          if (!wordsBySetIdList.has(w.setId)) wordsBySetIdList.set(w.setId, []);
          wordsBySetIdList.get(w.setId)!.push(w);
        }
        dedupedIncoming.forEach((q, idx) => {
          if (q.type === 'multiple_choice_cloze' && (!Array.isArray(q.options) || q.options.length === 0)) {
            const setW = wordsBySetIdList.get(q.setId) || [];
            const tLower = String(q.targetTerm || '').trim().toLowerCase();
            const matchedW =
              setW.find((w) => w.id === q.wordId) ||
              setW.find((w) => w.term.trim().toLowerCase() === tLower);
            const targetPos = matchedW?.pos || '';
            const qPosGroups = new Set(normalizePosGroups(targetPos));
            if (qPosGroups.size > 0) {
              const samePosCount = setW.filter((w) => {
                if (w.term.trim().toLowerCase() === tLower) return false;
                return normalizePosGroups(w.pos).some((g) => qPosGroups.has(g));
              }).length;
              if (samePosCount < 3) {
                warnings.push({
                  index: idx,
                  targetTerm: q.targetTerm,
                  code: 'INSUFFICIENT_SAME_POS_DISTRACTORS',
                  detail: `目標單字集同詞性（${targetPos}）干擾項僅 ${samePosCount} 個（不足 3 個），前端動態抽選項時會降級混用其他詞性。`,
                });
              }
            }
          }
        });

        if (isDryRun) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      dryRun: true,
                      wouldInsertCount: dedupedIncoming.length,
                      matchedItems: dedupedIncoming.slice(0, 20).map((q, posIdx) => {
                        const origIndex = dedupedOrigIndices[posIdx] ?? posIdx;
                        if (q.type === 'word_bank_cloze') {
                          return { index: origIndex, type: q.type, targetTerm: q.title };
                        }
                        const setW = wordsBySetIdList.get(q.setId) || [];
                        const qCands = new Set(getLemmaCandidates(String(q.targetTerm || '')));
                        const matchedW =
                          setW.find((w) => w.id === q.wordId) ||
                          setW.find((w) => w.term.trim().toLowerCase() === String(q.targetTerm || '').trim().toLowerCase()) ||
                          setW.find((w) => getLemmaCandidates(w.term).some((c) => qCands.has(c)));
                        return {
                          index: origIndex,
                          type: q.type,
                          targetTerm: q.targetTerm,
                          matchedBaseTerm: matchedW?.term || ('baseTerm' in q && q.baseTerm) || q.targetTerm,
                          wordId: matchedW?.id || q.wordId,
                        };
                      }),
                      skippedDuplicatesCount,
                      skippedDuplicates,
                      ...(skippedOverQuotaCount > 0 ? { skippedOverQuotaCount, skippedOverQuota } : {}),
                      rejectedItems: [],
                      ...(warnings.length > 0 ? { warnings } : {}),
                    }),
                  },
                ],
              },
            },
            { headers: CORS_HEADERS }
          );
        }

        if (dedupedIncoming.length > 0) {
          const saveRes = await saveMcpQuizzesToSubcollection(dedupedIncoming);
          if (!saveRes.ok) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                result: {
                  isError: true,
                  content: [{ type: 'text', text: `Firestore 寫入失敗: ${saveRes.error}` }],
                },
              },
              { headers: CORS_HEADERS }
            );
          }
        }

        // 預設保留單字集原本的分界線收納位置；僅在明確傳入 promoteToTop: true 時才置頂移至分界線之上
        const promoteToTop = args.promoteToTop === true;
        if (promoteToTop && dedupedIncoming.length > 0) {
          const touchedSetIds = new Set(dedupedIncoming.map((q) => q.setId));
          const promotedSets = workspace.wordSets.map((s) =>
            touchedSetIds.has(s.id) ? { ...s, belowDivider: false } : s
          );
          const reorderedSets = [
            ...promotedSets.filter((s) => touchedSetIds.has(s.id)),
            ...promotedSets.filter((s) => !touchedSetIds.has(s.id)),
          ];
          await saveWorkspaceToFirestore({
            ...workspace,
            wordSets: reorderedSets,
            updatedAt: new Date().toISOString(),
          });
        }

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    savedCount: dedupedIncoming.length,
                    skippedDuplicatesCount,
                    ...(skippedDuplicates.length > 0 ? { skippedDuplicates } : {}),
                    ...(skippedOverQuotaCount > 0 ? { skippedOverQuotaCount, skippedOverQuota } : {}),
                    ...(warnings.length > 0 ? { warnings } : {}),
                    promotedToTop: promoteToTop && dedupedIncoming.length > 0,
                  }),
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'update_quiz_items') {
        const rawUpdates = Array.isArray(args.updates) ? args.updates : [];
        if (rawUpdates.length === 0) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: 'updates 陣列不可為空。' },
            },
            { headers: CORS_HEADERS }
          );
        }

        const resolveSetId = (raw?: string): string | null => {
          if (!raw || !raw.trim()) return null;
          const key = raw.trim();
          const matched = workspace.wordSets.find(
            (s) => s.id === key || s.title.trim().toLowerCase() === key.toLowerCase()
          );
          return matched ? matched.id : null;
        };

        const sanitizeSingleSentenceBlank = (rawSentence: string) =>
          rawSentence
            .replace(/[a-zA-Z]*\{\{BLANK\}\}[a-zA-Z]*/g, '{{BLANK}}')
            .replace(/[a-zA-Z]*_{3,}[a-zA-Z]*/g, '{{BLANK}}')
            .trim();

        const subQuizzes = await loadMcpQuizzesFromSubcollection();
        const subMap = new Map(subQuizzes.map((q) => [q.id, q]));
        const mainIndexMap = new Map(workspace.quizBank.map((q, idx) => [q.id, idx]));
        const nextMainBank = [...workspace.quizBank];
        let mainBankModified = false;
        const subItemsToSave: QuizItem[] = [];
        const updatedSummary: Array<{ id: string; type: string; setId: string }> = [];
        const notFound: string[] = [];

        const mcLabels = ['A', 'B', 'C', 'D'] as const;

        for (const patch of rawUpdates as Array<Record<string, unknown>>) {
          const targetId = String(patch.quizId || patch.id || '').trim();
          if (!targetId) continue;

          const fromSub = subMap.get(targetId);
          const mainIdx = mainIndexMap.get(targetId);
          const existing = fromSub || (mainIdx !== undefined ? nextMainBank[mainIdx] : undefined);

          if (!existing) {
            notFound.push(targetId);
            continue;
          }

          const nextSetId =
            typeof patch.setId === 'string' && patch.setId.trim()
              ? resolveSetId(patch.setId) || existing.setId
              : existing.setId;

          let nextItem: QuizItem;
          if (existing.type === 'word_bank_cloze') {
            const nextPassage =
              typeof patch.passage === 'string' && patch.passage.trim()
                ? patch.passage.trim()
                : existing.passage;
            nextItem = {
              ...existing,
              setId: nextSetId,
              title:
                typeof patch.title === 'string' && patch.title.trim()
                  ? patch.title.trim()
                  : existing.title,
              passage: nextPassage,
              options: Array.isArray(patch.options)
                ? (patch.options as typeof existing.options)
                : existing.options,
              answers: Array.isArray(patch.answers)
                ? (patch.answers as typeof existing.answers)
                : existing.answers,
              questionHash:
                typeof patch.passage === 'string' && patch.passage.trim()
                  ? computeQuestionHash(nextPassage)
                  : existing.questionHash,
            };
          } else if (existing.type === 'multiple_choice_cloze') {
            const nextSentence =
              typeof patch.sentence === 'string' && patch.sentence.trim()
                ? sanitizeSingleSentenceBlank(patch.sentence)
                : existing.sentence;
            const nextOptions = Array.isArray(patch.options)
              ? patch.options.slice(0, 4).map((o, optIdx) => {
                  const rawOpt = o as unknown;
                  if (typeof rawOpt === 'string') {
                    return { label: mcLabels[optIdx], term: rawOpt.trim() };
                  }
                  const obj = (rawOpt || {}) as Record<string, unknown>;
                  const rawLabel = String(obj.label || obj.letter || mcLabels[optIdx])
                    .replace(/[()]/g, '')
                    .trim()
                    .toUpperCase()
                    .slice(0, 1);
                  const label = (mcLabels.includes(rawLabel as (typeof mcLabels)[number])
                    ? rawLabel
                    : mcLabels[optIdx]) as 'A' | 'B' | 'C' | 'D';
                  const term = String(obj.term || obj.word || obj.text || obj.value || '').trim();
                  return { label, term };
                })
              : existing.options;
            const rawCorrect =
              typeof patch.correctLabel === 'string'
                ? patch.correctLabel.trim().toUpperCase()
                : '';
            const nextCorrectLabel = (mcLabels.includes(rawCorrect as (typeof mcLabels)[number])
              ? rawCorrect
              : existing.correctLabel) as 'A' | 'B' | 'C' | 'D';
            const nextComplexity =
              patch.complexity === 'simple' || patch.complexity === 'complex'
                ? patch.complexity
                : existing.complexity;

            nextItem = {
              ...existing,
              setId: nextSetId,
              sentence: nextSentence,
              options: nextOptions,
              correctLabel: nextCorrectLabel,
              targetTerm:
                typeof patch.targetTerm === 'string' && patch.targetTerm.trim()
                  ? patch.targetTerm.trim()
                  : existing.targetTerm,
              explanation:
                typeof patch.explanation === 'string' && patch.explanation.trim()
                  ? patch.explanation.trim()
                  : existing.explanation,
              ...(nextComplexity ? { complexity: nextComplexity } : {}),
              questionHash:
                typeof patch.sentence === 'string' && patch.sentence.trim()
                  ? computeQuestionHash(nextSentence)
                  : existing.questionHash,
            };
          } else {
            const nextSentence =
              typeof patch.sentence === 'string' && patch.sentence.trim()
                ? sanitizeSingleSentenceBlank(patch.sentence)
                : existing.sentence;
            const nextComplexity =
              patch.complexity === 'simple' || patch.complexity === 'complex'
                ? patch.complexity
                : existing.complexity;

            nextItem = {
              ...existing,
              setId: nextSetId,
              sentence: nextSentence,
              targetTerm:
                typeof patch.targetTerm === 'string' && patch.targetTerm.trim()
                  ? patch.targetTerm.trim()
                  : existing.targetTerm,
              baseTerm:
                typeof patch.baseTerm === 'string' && patch.baseTerm.trim()
                  ? patch.baseTerm.trim()
                  : existing.baseTerm,
              pos:
                typeof patch.pos === 'string' && patch.pos.trim()
                  ? patch.pos.trim()
                  : existing.pos,
              chineseHint:
                typeof patch.chineseHint === 'string' && patch.chineseHint.trim()
                  ? patch.chineseHint.trim()
                  : existing.chineseHint,
              explanation:
                typeof patch.explanation === 'string' && patch.explanation.trim()
                  ? patch.explanation.trim()
                  : existing.explanation,
              ...(nextComplexity ? { complexity: nextComplexity } : {}),
              questionHash:
                typeof patch.sentence === 'string' && patch.sentence.trim()
                  ? computeQuestionHash(nextSentence)
                  : existing.questionHash,
            };
          }

          if (fromSub) {
            subMap.set(targetId, nextItem);
            subItemsToSave.push(nextItem);
          } else if (mainIdx !== undefined) {
            nextMainBank[mainIdx] = nextItem;
            mainBankModified = true;
          }
          updatedSummary.push({ id: nextItem.id, type: nextItem.type, setId: nextItem.setId });
        }

        if (subItemsToSave.length > 0) {
          const subRes = await saveMcpQuizzesToSubcollection(subItemsToSave);
          if (!subRes.ok) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                error: { code: -32603, message: `更新題庫子集合失敗: ${subRes.error}` },
              },
              { status: 500, headers: CORS_HEADERS }
            );
          }
        }

        if (mainBankModified) {
          const mainRes = await saveWorkspaceToFirestore({
            ...workspace,
            quizBank: nextMainBank,
            updatedAt: new Date().toISOString(),
          });
          if (!mainRes.ok) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                error: { code: -32603, message: `更新主題庫失敗: ${mainRes.error}` },
              },
              { status: 500, headers: CORS_HEADERS }
            );
          }
        }

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    updatedCount: updatedSummary.length,
                    updatedQuizzes: updatedSummary,
                    notFound,
                  }),
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'add_words') {
        const rawSetId = typeof args.setId === 'string' && args.setId.trim() ? args.setId.trim() : '';
        const incomingWords = Array.isArray(args.words) ? args.words : [];
        const promoteToTop = args.promoteToTop === true;
        const nowTs = Date.now();
        const randSuffix = Math.random().toString(36).slice(2, 7);

        const txRes = await updateWorkspaceTransaction((current) => {
          const baseWorkspace = current || {
            wordSets: INITIAL_WORD_SETS,
            words: INITIAL_WORDS,
            practiceLogs: INITIAL_PRACTICE_LOGS,
            quizBank: INITIAL_QUIZ_BANK,
            settings: INITIAL_USER_SETTINGS,
            updatedAt: new Date().toISOString(),
          };
          if (!rawSetId) {
            return { error: '請指定目標單字集 setId（支援單字集 ID 或精確名稱），不可省略。' };
          }
          const matchedSet = resolveWordSet(baseWorkspace.wordSets, rawSetId);
          if (!matchedSet) {
            return { error: `找不到單字集：${rawSetId}（請傳入單字集 ID 或精確名稱）` };
          }
          const targetSetId = matchedSet.id;

          const existingKeys = new Set<string>();
          for (const ew of baseWorkspace.words) {
            if (ew.setId !== targetSetId) continue;
            for (const k of getCanonicalPhraseKeys(ew.term)) existingKeys.add(k);
          }

          const skippedDuplicates: Array<{ term: string; matchedKey: string }> = [];
          const created: Array<{
            id: string;
            setId: string;
            term: string;
            pos: string;
            definition: string;
            wrongCount: number;
            consecutiveCorrect: number;
            lastSeenAt: null;
          }> = [];

          incomingWords
            .filter((w: { term?: string; definition?: string }) => w?.term && w?.definition)
            .forEach((w: { term: string; pos?: string; definition: string }, idx: number) => {
              const cleanTerm = String(w.term).trim();
              const keys = getCanonicalPhraseKeys(cleanTerm);
              const dupKey = keys.find((k) => existingKeys.has(k));
              if (dupKey) {
                skippedDuplicates.push({ term: cleanTerm, matchedKey: dupKey });
                return;
              }
              for (const k of keys) existingKeys.add(k);
              created.push({
                id: `w-mcp-${nowTs}-${randSuffix}-${idx}`,
                setId: targetSetId,
                term: cleanTerm,
                pos: String(w.pos || 'n.').trim(),
                definition: String(w.definition).trim(),
                wrongCount: 0,
                consecutiveCorrect: 0,
                lastSeenAt: null,
              });
            });

          const updatedWords = [...created, ...baseWorkspace.words];
          let nextWordSets = baseWorkspace.wordSets;
          if (promoteToTop) {
            const promotedSets = baseWorkspace.wordSets.map((s) =>
              s.id === targetSetId ? { ...s, belowDivider: false } : s
            );
            nextWordSets = [
              ...promotedSets.filter((s) => s.id === targetSetId),
              ...promotedSets.filter((s) => s.id !== targetSetId),
            ];
          }
          const totalWordsInSet = updatedWords.filter((w) => w.setId === targetSetId).length;
          return {
            next: {
              ...baseWorkspace,
              wordSets: nextWordSets,
              words: updatedWords,
              updatedAt: new Date().toISOString(),
            },
            result: {
              targetSetId,
              addedCount: created.length,
              skippedDuplicateCount: skippedDuplicates.length,
              skippedDuplicates,
              totalWordsInSet,
            },
          };
        });

        if (!txRes.ok || !txRes.result) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: `Firestore 寫入失敗（單字未儲存）: ${txRes.error || '未知錯誤'}`,
                  },
                ],
              },
            },
            { headers: CORS_HEADERS }
          );
        }

        const { targetSetId, addedCount, totalWordsInSet } = txRes.result;
        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: promoteToTop
                    ? `成功新增 ${addedCount} 筆單字至單字集 (${targetSetId})，目前該單字集實際總字數為 ${totalWordsInSet} 筆，並已將該單字集置於分界線之上。`
                    : `成功新增 ${addedCount} 筆單字至單字集 (${targetSetId})，目前該單字集實際總字數為 ${totalWordsInSet} 筆（已保留單字集原本的分界線位置）。`,
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'merge_word_sets') {
        const rawSourceIds = Array.isArray(args.sourceSetIds)
          ? args.sourceSetIds.map((s: unknown) => String(s || '').trim()).filter(Boolean)
          : [];
        const rawTargetId = typeof args.targetSetId === 'string' ? args.targetSetId.trim() : '';
        const deduplicate = args.deduplicate !== false;
        const promoteToTop = args.promoteToTop === true;

        if (!rawTargetId || rawSourceIds.length === 0) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: '必須提供 sourceSetIds（非空陣列）與 targetSetId' },
            },
            { status: 400, headers: CORS_HEADERS }
          );
        }

        const nowTs = Date.now();
        const randSuffix = Math.random().toString(36).slice(2, 7);

        const txRes = await updateWorkspaceTransaction((current) => {
          const baseWorkspace = current || {
            wordSets: INITIAL_WORD_SETS,
            words: INITIAL_WORDS,
            practiceLogs: INITIAL_PRACTICE_LOGS,
            quizBank: INITIAL_QUIZ_BANK,
            settings: INITIAL_USER_SETTINGS,
            updatedAt: new Date().toISOString(),
          };

          const findSet = (ref: string) =>
            baseWorkspace.wordSets.find(
              (s) => s.id === ref || s.title.trim().toLowerCase() === ref.toLowerCase()
            );

          const targetSet = findSet(rawTargetId);
          if (!targetSet) {
            return { error: `找不到目標單字集：${rawTargetId}` };
          }

          const existingTerms = new Set(
            baseWorkspace.words
              .filter((w) => w.setId === targetSet.id)
              .map((w) => w.term.trim().toLowerCase())
          );

          const created: typeof baseWorkspace.words = [];
          const breakdown: Array<{
            sourceSetId: string;
            sourceTitle: string;
            originalCount: number;
            addedCount: number;
            skippedDuplicates: string[];
          }> = [];
          const notFoundSources: string[] = [];

          let idxCounter = 0;
          for (const srcRef of rawSourceIds) {
            const srcSet = findSet(srcRef);
            if (!srcSet) {
              notFoundSources.push(srcRef);
              continue;
            }
            if (srcSet.id === targetSet.id) continue;

            const srcWords = baseWorkspace.words.filter((w) => w.setId === srcSet.id);
            let addedCount = 0;
            const skippedDuplicates: string[] = [];

            for (const w of srcWords) {
              const key = w.term.trim().toLowerCase();
              if (deduplicate && existingTerms.has(key)) {
                skippedDuplicates.push(w.term);
                continue;
              }
              existingTerms.add(key);
              created.push({
                id: `w-mcp-${nowTs}-${randSuffix}-${idxCounter++}`,
                setId: targetSet.id,
                term: w.term.trim(),
                pos: w.pos?.trim() || 'n.',
                definition: w.definition.trim(),
                wrongCount: 0,
                consecutiveCorrect: 0,
                lastSeenAt: null,
              });
              addedCount++;
            }

            breakdown.push({
              sourceSetId: srcSet.id,
              sourceTitle: srcSet.title,
              originalCount: srcWords.length,
              addedCount,
              skippedDuplicates,
            });
          }

          const updatedWords = [...created, ...baseWorkspace.words];
          let nextWordSets = baseWorkspace.wordSets;
          if (promoteToTop) {
            const promotedSets = baseWorkspace.wordSets.map((s) =>
              s.id === targetSet.id ? { ...s, belowDivider: false } : s
            );
            nextWordSets = [
              ...promotedSets.filter((s) => s.id === targetSet.id),
              ...promotedSets.filter((s) => s.id !== targetSet.id),
            ];
          }

          const totalWordsInTargetSet = updatedWords.filter((w) => w.setId === targetSet.id).length;

          return {
            next: {
              ...baseWorkspace,
              wordSets: nextWordSets,
              words: updatedWords,
              updatedAt: new Date().toISOString(),
            },
            result: {
              targetSetId: targetSet.id,
              targetTitle: targetSet.title,
              totalAdded: created.length,
              totalWordsInTargetSet,
              breakdown,
              notFoundSources,
            },
          };
        });

        if (!txRes.ok || !txRes.result) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: `合併單字集失敗（資料未變更）: ${txRes.error || '未知錯誤'}`,
                  },
                ],
              },
            },
            { headers: CORS_HEADERS }
          );
        }

        const includeQuizzes = args.includeQuizzes === true;
        let copiedQuizzesCount = 0;
        let skippedDuplicateQuizzesCount = 0;

        if (includeQuizzes) {
          const targetId = txRes.result.targetSetId;
          const mergedSourceIds = new Set(txRes.result.breakdown.map((b) => b.sourceSetId));
          if (mergedSourceIds.size > 0) {
            const subQuizzes = await loadMcpQuizzesFromSubcollection();
            const existingTargetHashes = new Set<string>();
            const sourceQuizzes: QuizItem[] = [];
            for (const q of subQuizzes) {
              if (q.setId === targetId && q.questionHash) {
                existingTargetHashes.add(q.questionHash);
              } else if (mergedSourceIds.has(q.setId)) {
                sourceQuizzes.push(q);
              }
            }
            const toCopy: QuizItem[] = [];
            let qIdx = 0;
            for (const q of sourceQuizzes) {
              if (q.questionHash && existingTargetHashes.has(q.questionHash)) {
                skippedDuplicateQuizzesCount++;
                continue;
              }
              if (q.questionHash) existingTargetHashes.add(q.questionHash);
              toCopy.push({
                ...q,
                id: `quiz-merge-${nowTs}-${randSuffix}-${qIdx++}`,
                setId: targetId,
              });
            }
            if (toCopy.length > 0) {
              const qSave = await saveMcpQuizzesToSubcollection(toCopy);
              if (!qSave.ok) {
                return NextResponse.json(
                  {
                    jsonrpc: '2.0',
                    id,
                    result: {
                      isError: true,
                      content: [
                        {
                          type: 'text',
                          text: `單字已合併，但複製題庫失敗: ${qSave.error || '未知錯誤'}`,
                        },
                      ],
                    },
                  },
                  { headers: CORS_HEADERS }
                );
              }
              copiedQuizzesCount = toCopy.length;
            }
          }
        }

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    ...txRes.result,
                    ...(includeQuizzes ? { copiedQuizzesCount, skippedDuplicateQuizzesCount } : {}),
                  }),
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'migrate_quizzes_to_buckets') {
        const deleteLegacy = args.deleteLegacy !== false;
        const batchLimit =
          typeof args.batchLimit === 'number' && args.batchLimit > 0
            ? Math.floor(args.batchLimit)
            : 500;
        const migRes = await migrateLegacyQuizzesToBuckets(deleteLegacy, batchLimit);
        if (!migRes.ok) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: `遷移舊題庫失敗: ${migRes.error || '未知錯誤'}`,
                  },
                ],
              },
            },
            { headers: CORS_HEADERS }
          );
        }

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    message:
                      migRes.migratedCount === 0
                        ? '舊 quizzes 子集合已為空，無需遷移。'
                        : migRes.hasMore
                          ? `本批已將 ${migRes.migratedCount} 題遷移至 quiz_buckets，並清除 ${migRes.deletedLegacyCount} 筆舊文件；尚有剩餘舊題目（hasMore: true），請繼續呼叫 migrate_quizzes_to_buckets。`
                          : `全部遷移完成！本批將 ${migRes.migratedCount} 題遷移至 quiz_buckets，並清除 ${migRes.deletedLegacyCount} 筆舊文件。`,
                    migratedCount: migRes.migratedCount,
                    deletedLegacyCount: migRes.deletedLegacyCount,
                    hasMore: Boolean(migRes.hasMore),
                  }),
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'create_word_set') {
        const title = String(args.title || '新單字集').trim();
        const allowDuplicate = args.allowDuplicate === true;
        const existingSet = workspace.wordSets.find(
          (s) => s.title.trim().toLowerCase() === title.toLowerCase()
        );
        if (existingSet && !allowDuplicate) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      message: `單字集「${existingSet.title}」已存在，直接回傳既有 setId（若確定要建立同名單字集請傳入 allowDuplicate: true）。`,
                      alreadyExisted: true,
                      setId: existingSet.id,
                      wordSet: existingSet,
                    }),
                  },
                ],
              },
            },
            { headers: CORS_HEADERS }
          );
        }

        const color = String(args.color || '#FFFFFF').trim();
        const icon = String(args.icon || 'book').trim() as
          | 'book'
          | 'graduation-cap'
          | 'briefcase'
          | 'bookmark'
          | 'plane'
          | 'credit-card';

        const newSet = {
          id: `set-mcp-${Date.now()}`,
          title,
          color,
          icon,
          createdAt: new Date().toISOString(),
          belowDivider: false,
        };

        const saveRes = await saveWorkspaceToFirestore({
          ...workspace,
          wordSets: [newSet, ...workspace.wordSets],
          updatedAt: new Date().toISOString(),
        });

        if (!saveRes.ok) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              error: { code: -32603, message: `Firestore 寫入失敗: ${saveRes.error}` },
            },
            { status: 500, headers: CORS_HEADERS }
          );
        }

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(
                    {
                      message: `成功建立全新單字集「${title}」`,
                      setId: newSet.id,
                      wordSet: newSet,
                    }),
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'update_word_set') {
        const rawKey = String(args.setId || '').trim();
        if (!rawKey) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: '請提供要修改的 setId 或目前單字集名稱' },
            },
            { headers: CORS_HEADERS }
          );
        }

        const targetIndex = workspace.wordSets.findIndex(
          (s) => s.id === rawKey || s.title.trim().toLowerCase() === rawKey.toLowerCase()
        );
        if (targetIndex === -1) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: `找不到單字集：${rawKey}` },
            },
            { headers: CORS_HEADERS }
          );
        }

        const existing = workspace.wordSets[targetIndex];
        const validIcons = new Set([
          'book',
          'graduation-cap',
          'briefcase',
          'bookmark',
          'plane',
          'credit-card',
        ]);
        const nextTitle =
          typeof args.title === 'string' && args.title.trim() ? args.title.trim() : existing.title;
        const nextColor =
          typeof args.color === 'string' && args.color.trim() ? args.color.trim() : existing.color;
        const nextIcon =
          typeof args.icon === 'string' && validIcons.has(args.icon.trim())
            ? (args.icon.trim() as typeof existing.icon)
            : existing.icon;
        const nextBelowDivider =
          typeof args.belowDivider === 'boolean' ? args.belowDivider : existing.belowDivider;

        const updatedSet = {
          ...existing,
          title: nextTitle,
          color: nextColor,
          icon: nextIcon,
          ...(nextBelowDivider !== undefined ? { belowDivider: nextBelowDivider } : {}),
        };

        const updatedWordSets = workspace.wordSets.map((s, idx) =>
          idx === targetIndex ? updatedSet : s
        );

        const saveRes = await saveWorkspaceToFirestore({
          ...workspace,
          wordSets: updatedWordSets,
          updatedAt: new Date().toISOString(),
        });

        if (!saveRes.ok) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              error: { code: -32603, message: `更新單字集失敗: ${saveRes.error}` },
            },
            { status: 500, headers: CORS_HEADERS }
          );
        }

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    message: `成功更新單字集「${updatedSet.title}」`,
                    wordSet: updatedSet,
                  }),
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'update_words') {
        const rawUpdates = Array.isArray(args.updates) ? args.updates : [];
        if (rawUpdates.length === 0) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: 'updates 陣列不可為空。' },
            },
            { headers: CORS_HEADERS }
          );
        }

        const resolveSetId = (raw?: string): string | null => {
          if (!raw || !raw.trim()) return null;
          const key = raw.trim();
          const matched = workspace.wordSets.find(
            (s) => s.id === key || s.title.trim().toLowerCase() === key.toLowerCase()
          );
          return matched ? matched.id : null;
        };

        const nextWords = [...workspace.words];
        const updatedRecords: Array<{
          id: string;
          setId: string;
          term: string;
          pos: string;
          definition: string;
        }> = [];
        const notFound: unknown[] = [];

        for (const entry of rawUpdates as Array<Record<string, unknown>>) {
          const wordId = typeof entry.wordId === 'string' ? entry.wordId.trim() : '';
          const term = typeof entry.term === 'string' ? entry.term.trim() : '';
          const scopedSetId =
            typeof entry.setId === 'string' ? resolveSetId(entry.setId) : null;

          const matchedIndices: number[] = [];
          if (entry.syncAllSets === true && term && !wordId) {
            nextWords.forEach((w, i) => {
              if (w.term.trim().toLowerCase() === term.toLowerCase()) matchedIndices.push(i);
            });
          } else {
            const idx = nextWords.findIndex((w) => {
              if (wordId) return w.id === wordId;
              if (!term) return false;
              if (w.term.trim().toLowerCase() !== term.toLowerCase()) return false;
              return !scopedSetId || w.setId === scopedSetId;
            });
            if (idx !== -1) matchedIndices.push(idx);
          }

          if (matchedIndices.length === 0) {
            notFound.push({ wordId: wordId || undefined, term: term || undefined, setId: entry.setId });
            continue;
          }

          const resolvedNewSetId =
            typeof entry.newSetId === 'string' && entry.newSetId.trim()
              ? resolveSetId(entry.newSetId)
              : null;

          for (const idx of matchedIndices) {
            const current = nextWords[idx];
            const updatedWord = {
              ...current,
              term:
                typeof entry.newTerm === 'string' && entry.newTerm.trim()
                  ? entry.newTerm.trim()
                  : current.term,
              pos:
                typeof entry.pos === 'string' && entry.pos.trim()
                  ? entry.pos.trim()
                  : current.pos,
              definition:
                typeof entry.definition === 'string' && entry.definition.trim()
                  ? entry.definition.trim()
                  : current.definition,
              setId: resolvedNewSetId || current.setId,
              ...(entry.resetStats === true
                ? { wrongCount: 0, consecutiveCorrect: 0, lastSeenAt: null }
                : {}),
            };

            nextWords[idx] = updatedWord;
            updatedRecords.push({
              id: updatedWord.id,
              setId: updatedWord.setId,
              term: updatedWord.term,
              pos: updatedWord.pos,
              definition: updatedWord.definition,
            });
          }
        }

        if (updatedRecords.length > 0) {
          const saveRes = await saveWorkspaceToFirestore({
            ...workspace,
            words: nextWords,
            updatedAt: new Date().toISOString(),
          });
          if (!saveRes.ok) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                error: { code: -32603, message: `更新單字失敗: ${saveRes.error}` },
              },
              { status: 500, headers: CORS_HEADERS }
            );
          }
        }

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    updatedCount: updatedRecords.length,
                    updatedWords: updatedRecords,
                    notFound,
                  }),
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'get_quiz_items') {
        const offset = typeof args.offset === 'number' && args.offset >= 0 ? args.offset : 0;
        const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : Infinity;
        const fieldsMode: 'compact' | 'summary' | 'review' | 'full' =
          args.fields === 'compact' ||
          args.fields === 'full' ||
          args.fields === 'summary' ||
          args.fields === 'review'
            ? args.fields
            : args.includeDetails === true
              ? 'full'
              : 'summary';
        const includeDetails = fieldsMode === 'full';
        const subQuizzes = await loadMcpQuizzesFromSubcollection();
        const mergedMap = new Map<string, QuizItem>();
        [...workspace.quizBank, ...subQuizzes].forEach((q) => mergedMap.set(q.id, q));
        let allQuizzes = Array.from(mergedMap.values());
        const totalAllQuizzes = allQuizzes.length;
        const hasSetId = typeof args.setId === 'string' && args.setId.trim().length > 0;
        if (hasSetId) {
          const rawKey = String(args.setId).trim();
          const matchedSet = resolveWordSet(workspace.wordSets, rawKey);
          const resolvedId = matchedSet ? matchedSet.id : rawKey;
          allQuizzes = allQuizzes.filter((q) => q.setId === resolvedId);
        }
        const excludeBelowDivider =
          typeof args.excludeBelowDivider === 'boolean' ? args.excludeBelowDivider : !hasSetId;
        let excludedBelowDividerCount = 0;
        if (excludeBelowDivider) {
          const belowIds = new Set(workspace.wordSets.filter((ws) => ws.belowDivider === true).map((ws) => ws.id));
          if (belowIds.size > 0) {
            const before = allQuizzes.length;
            allQuizzes = allQuizzes.filter((q) => !belowIds.has(q.setId));
            excludedBelowDividerCount = before - allQuizzes.length;
          }
        }
        if (args.type) {
          if (args.type === 'other') {
            allQuizzes = allQuizzes.filter(
              (q) =>
                q.type !== 'word_bank_cloze' &&
                q.type !== 'multiple_choice_cloze' &&
                q.type !== 'letter_hint_cloze'
            );
          } else {
            allQuizzes = allQuizzes.filter((q) => q.type === args.type);
          }
        }
        if (typeof args.targetTerm === 'string' && args.targetTerm.trim()) {
          const targetCands = new Set(getLemmaCandidates(args.targetTerm));
          allQuizzes = allQuizzes.filter((q) => {
            if (q.type === 'word_bank_cloze') {
              return (q.answers || []).some((a) => {
                const t = typeof a === 'string' ? a : String((a as unknown as Record<string, unknown>)?.term || '');
                return getLemmaCandidates(t).some((c) => targetCands.has(c));
              });
            }
            return getLemmaCandidates(String(q.targetTerm || '')).some((c) => targetCands.has(c));
          });
        }
        if (typeof args.query === 'string' && args.query.trim()) {
          const kw = args.query.trim().toLowerCase();
          allQuizzes = allQuizzes.filter((q) => {
            if (q.type === 'word_bank_cloze') {
              return (
                String(q.title || '').toLowerCase().includes(kw) ||
                String(q.passage || '').toLowerCase().includes(kw)
              );
            }
            return (
              String(q.targetTerm || '').toLowerCase().includes(kw) ||
              String(q.sentence || '').toLowerCase().includes(kw)
            );
          });
        }

        const answeredHashes = new Set((workspace.practiceLogs || []).map((l) => l.questionHash).filter((h): h is string => Boolean(h && h.trim())));
        const archivedHashes = new Set(
          Object.entries(workspace.settings?.questionRatings || {})
            .filter(([, score]) => score >= 4)
            .map(([h]) => h)
        );

        if (typeof args.isArchived === 'boolean') {
          allQuizzes = allQuizzes.filter((q) => archivedHashes.has(q.questionHash) === args.isArchived);
        } else if (args.includeArchived !== true) {
          allQuizzes = allQuizzes.filter((q) => !archivedHashes.has(q.questionHash));
        }
        if (typeof args.isAnswered === 'boolean') {
          allQuizzes = allQuizzes.filter((q) => Boolean(q.questionHash && answeredHashes.has(q.questionHash)) === args.isAnswered);
        }

        if (args.random === true) {
          for (let i = allQuizzes.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [allQuizzes[i], allQuizzes[j]] = [allQuizzes[j], allQuizzes[i]];
          }
        }

        const pageItems = allQuizzes.slice(offset, offset + limit);
        const hasMore = offset + pageItems.length < allQuizzes.length;

        const cleanBlankDisplay = (s: string) =>
          s
            .replace(/[a-zA-Z]*\{\{BLANK\}\}[a-zA-Z]*/g, '{{BLANK}}')
            .replace(/[a-zA-Z]*_{3,}[a-zA-Z]*/g, '{{BLANK}}');

        const setTitleById = new Map(workspace.wordSets.map((ws) => [ws.id, ws.title]));
        const items = pageItems.map((q) => {
          const compactBase = {
            id: q.id,
            setId: q.setId,
            setTitle: setTitleById.get(q.setId) || q.setId,
            type: q.type,
            targetTerm: q.type === 'word_bank_cloze' ? q.title : q.targetTerm,
            isAnswered: answeredHashes.has(q.questionHash),
            isArchived: archivedHashes.has(q.questionHash),
          };
          if (fieldsMode === 'compact') return compactBase;
          const cleanStem =
            q.type === 'word_bank_cloze' ? q.passage : cleanBlankDisplay(q.sentence || '');
          if (fieldsMode === 'review') {
            return {
              ...compactBase,
              sentenceOrPassage: cleanStem,
              ...(q.type !== 'word_bank_cloze' && 'chineseHint' in q && q.chineseHint
                ? { chineseHint: q.chineseHint }
                : {}),
              ...(q.type !== 'word_bank_cloze' && 'explanation' in q && q.explanation
                ? { explanation: q.explanation }
                : {}),
            };
          }
          const base = {
            ...compactBase,
            questionHash: q.questionHash,
            sentenceOrPassage: cleanStem,
          };
          if (!includeDetails) return base;
          return {
            ...q,
            ...(q.type !== 'word_bank_cloze' ? { sentence: cleanStem } : {}),
            ...base,
          };
        });

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(
                    {
                      total: allQuizzes.length,
                      totalAllQuizzes,
                      ...(excludedBelowDividerCount > 0 ? { excludedBelowDividerCount } : {}),
                      offset,
                      limit: Number.isFinite(limit) ? limit : null,
                      fields: fieldsMode,
                      includeDetails,
                      hasMore,
                      nextOffset: hasMore ? offset + pageItems.length : null,
                      archivedCount: archivedHashes.size,
                      answeredCount: answeredHashes.size,
                      items,
                    }),
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'audit_quiz_quality') {
        const subQuizzes = await loadMcpQuizzesFromSubcollection();
        const mergedMap = new Map<string, QuizItem>();
        [...workspace.quizBank, ...subQuizzes].forEach((q) => mergedMap.set(q.id, q));
        let pool = Array.from(mergedMap.values());
        const hasSetId = typeof args.setId === 'string' && args.setId.trim().length > 0;
        if (hasSetId) {
          const ms = resolveWordSet(workspace.wordSets, args.setId);
          if (!ms) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                result: { isError: true, content: [{ type: 'text', text: `找不到單字集：${args.setId}` }] },
              },
              { headers: CORS_HEADERS }
            );
          }
          pool = pool.filter((q) => q.setId === ms.id);
        } else if (args.excludeBelowDivider !== false) {
          const belowIds = new Set(workspace.wordSets.filter((ws) => ws.belowDivider === true).map((ws) => ws.id));
          if (belowIds.size > 0) pool = pool.filter((q) => !belowIds.has(q.setId));
        }
        if (typeof args.type === 'string' && args.type.trim()) {
          pool = pool.filter((q) => q.type === args.type.trim());
        }

        const setTitleById = new Map(workspace.wordSets.map((ws) => [ws.id, ws.title]));
        const issues: Array<{ id: string; setId: string; setTitle: string; type: string; targetTerm: string; code: string; detail: string }> = [];
        const countsByCode: Record<string, number> = {};
        const pushIssue = (q: QuizItem, code: string, detail: string) => {
          countsByCode[code] = (countsByCode[code] || 0) + 1;
          issues.push({
            id: q.id,
            setId: q.setId,
            setTitle: setTitleById.get(q.setId) || q.setId,
            type: q.type,
            targetTerm: q.type === 'word_bank_cloze' ? q.title : q.targetTerm,
            code,
            detail,
          });
        };

        for (const q of pool) {
          if (q.type === 'word_bank_cloze') {
            const blanks = (q.passage || '').match(/\(\d+\)\s*______/g) || [];
            if (blanks.length !== 10) {
              pushIssue(q, 'INVALID_WORD_BANK', `短文空格數為 ${blanks.length}（應為 10）`);
            }
            const opts = Array.isArray(q.options) ? q.options : [];
            if (opts.length !== 10) {
              pushIssue(q, 'INVALID_WORD_BANK', `選項數為 ${opts.length}（應為 10）`);
            }
          } else {
            const sent = String(q.sentence || '');
            if (!sent.includes('{{BLANK}}') && !/_{3,}/.test(sent)) {
              pushIssue(q, 'MISSING_BLANK', '題幹缺少 {{BLANK}} 空格');
            }
            if (q.type === 'letter_hint_cloze' && /[a-zA-Z]\{\{BLANK\}\}|\{\{BLANK\}\}[a-zA-Z]/.test(sent)) {
              pushIssue(q, 'LEAKED_LETTER_HINT', 'letter_hint_cloze 題幹將首尾字母黏在 {{BLANK}} 上');
            }
            if (
              q.type === 'multiple_choice_cloze' &&
              (!Array.isArray(q.options) || q.options.length === 0) &&
              /(?:答案(?:選|為|是)|選項)\s*\(?[A-D]\)?/i.test(String(q.explanation || ''))
            ) {
              pushIssue(q, 'HARDCODED_OPTION_LETTER', '動態選項題的 explanation 寫死了固定選項代號 (A-D)');
            }
          }
        }

        const offset = typeof args.offset === 'number' && args.offset > 0 ? Math.floor(args.offset) : 0;
        const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : 50;
        const paged = issues.slice(offset, offset + limit);
        const hasMore = offset + paged.length < issues.length;

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    totalChecked: pool.length,
                    issueCount: issues.length,
                    countsByCode,
                    offset,
                    limit,
                    hasMore,
                    nextOffset: hasMore ? offset + paged.length : null,
                    issues: paged,
                  }),
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'diff_word_sets') {
        const rawSources = Array.isArray(args.sourceSetIds)
          ? (args.sourceSetIds as unknown[]).map((x) => String(x || '').trim()).filter(Boolean)
          : [];
        const targetSet = resolveWordSet(workspace.wordSets, args.targetSetId);
        if (!targetSet || rawSources.length === 0) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              result: { isError: true, content: [{ type: 'text', text: '請提供有效的 sourceSetIds 陣列與 targetSetId。' }] },
            },
            { headers: CORS_HEADERS }
          );
        }
        const targetTerms = new Set<string>();
        for (const w of workspace.words) {
          if (w.setId !== targetSet.id) continue;
          for (const k of getCanonicalPhraseKeys(w.term)) targetTerms.add(k);
        }
        const seenMissing = new Set<string>();
        const missingWords: Array<{ term: string; pos: string; definition: string; fromSetTitle: string }> = [];
        const notFoundSources: string[] = [];
        for (const srcKey of rawSources) {
          const srcSet = resolveWordSet(workspace.wordSets, srcKey);
          if (!srcSet) {
            notFoundSources.push(srcKey);
            continue;
          }
          for (const w of workspace.words.filter((x) => x.setId === srcSet.id)) {
            const keys = getCanonicalPhraseKeys(w.term);
            const alreadyInTarget = keys.some((k) => targetTerms.has(k));
            const alreadyMissing = keys.some((k) => seenMissing.has(k));
            if (!alreadyInTarget && !alreadyMissing) {
              for (const k of keys) seenMissing.add(k);
              missingWords.push({ term: w.term, pos: w.pos, definition: w.definition, fromSetTitle: srcSet.title });
            }
          }
        }
        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    targetSetId: targetSet.id,
                    targetTitle: targetSet.title,
                    missingCount: missingWords.length,
                    notFoundSources,
                    missingWords,
                  }),
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'delete_quiz_items') {
        let quizIds = Array.isArray(args.quizIds)
          ? args.quizIds.map((x: unknown) => String(x).trim()).filter(Boolean)
          : [];
        const filterObj =
          args.filter && typeof args.filter === 'object' ? (args.filter as Record<string, unknown>) : null;
        if (quizIds.length === 0 && filterObj) {
          const subQ = await loadMcpQuizzesFromSubcollection();
          const answeredSet = new Set(
            (workspace.practiceLogs || []).map((l) => l.questionHash).filter((h): h is string => Boolean(h && h.trim()))
          );
          const archivedSet = new Set(
            Object.entries(workspace.settings?.questionRatings || {})
              .filter(([, sc]) => sc >= 4)
              .map(([h]) => h)
          );
          let matched = subQ;
          if (typeof filterObj.setId === 'string' && filterObj.setId.trim()) {
            const ms = resolveWordSet(workspace.wordSets, filterObj.setId);
            if (!ms) {
              return NextResponse.json(
                {
                  jsonrpc: '2.0',
                  id,
                  result: { isError: true, content: [{ type: 'text', text: `找不到單字集：${filterObj.setId}` }] },
                },
                { headers: CORS_HEADERS }
              );
            }
            matched = matched.filter((q) => q.setId === ms.id);
          }
          if (typeof filterObj.type === 'string' && filterObj.type.trim()) {
            const ft = filterObj.type.trim();
            if (ft === 'other') {
              matched = matched.filter(
                (q) =>
                  q.type !== 'word_bank_cloze' &&
                  q.type !== 'multiple_choice_cloze' &&
                  q.type !== 'letter_hint_cloze'
              );
            } else {
              matched = matched.filter((q) => q.type === ft);
            }
          }
          if (typeof filterObj.targetTerm === 'string' && filterObj.targetTerm.trim()) {
            const cands = new Set(getLemmaCandidates(filterObj.targetTerm));
            matched = matched.filter(
              (q) =>
                q.type !== 'word_bank_cloze' &&
                getLemmaCandidates(String(q.targetTerm || '')).some((c) => cands.has(c))
            );
          }
          if (typeof filterObj.isAnswered === 'boolean') {
            matched = matched.filter(
              (q) => Boolean(q.questionHash && answeredSet.has(q.questionHash)) === filterObj.isAnswered
            );
          }
          if (typeof filterObj.isArchived === 'boolean') {
            matched = matched.filter((q) => archivedSet.has(q.questionHash) === filterObj.isArchived);
          }
          quizIds = matched.map((q) => q.id);
        }

        if (args.dryRun === true) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      dryRun: true,
                      wouldDeleteCount: quizIds.length,
                      sampleIds: quizIds.slice(0, 20),
                    }),
                  },
                ],
              },
            },
            { headers: CORS_HEADERS }
          );
        }

        if (quizIds.length === 0) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [{ type: 'text', text: '沒有符合條件的題目可刪除（請提供 quizIds 或 filter）。' }],
              },
            },
            { headers: CORS_HEADERS }
          );
        }

        const delRes = await deleteMcpQuizzesFromSubcollection(quizIds);
        if (!delRes.ok) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              error: { code: -32603, message: `刪除失敗: ${delRes.error}` },
            },
            { headers: CORS_HEADERS }
          );
        }

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: `已成功從題庫刪除 ${quizIds.length} 筆題目。`,
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'delete_words') {
        const rawWordIds = Array.isArray(args.wordIds)
          ? (args.wordIds as unknown[]).map((v) => String(v || '').trim()).filter(Boolean)
          : [];
        const rawTerms = Array.isArray(args.terms)
          ? (args.terms as unknown[])
              .map((v) => String(v || '').trim().toLowerCase())
              .filter(Boolean)
          : [];

        if (rawWordIds.length === 0 && rawTerms.length === 0) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: '請至少提供 wordIds 或 terms 其中一項' },
            },
            { headers: CORS_HEADERS }
          );
        }

        let scopedSetId: string | null = null;
        if (typeof args.setId === 'string' && args.setId.trim()) {
          const rawSetKey = args.setId.trim();
          const matchedSet = workspace.wordSets.find(
            (s) => s.id === rawSetKey || s.title.trim().toLowerCase() === rawSetKey.toLowerCase()
          );
          if (!matchedSet) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                error: { code: -32602, message: `找不到單字集：${rawSetKey}` },
              },
              { headers: CORS_HEADERS }
            );
          }
          scopedSetId = matchedSet.id;
        }

        const idSet = new Set(rawWordIds);
        const termSet = new Set(rawTerms);

        const wordsToDelete = workspace.words.filter((w) => {
          if (idSet.has(w.id)) return true;
          if (termSet.has(w.term.trim().toLowerCase())) {
            return !scopedSetId || w.setId === scopedSetId;
          }
          return false;
        });

        if (wordsToDelete.length === 0) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify(
                      { deletedCount: 0, deletedWords: [], message: '找不到符合條件的單字' },
                      null,
                      2
                    ),
                  },
                ],
              },
            },
            { headers: CORS_HEADERS }
          );
        }

        const deletedIdSet = new Set(wordsToDelete.map((w) => w.id));

        const subQuizzes = await loadMcpQuizzesFromSubcollection();
        const subQuizIdsToDelete = subQuizzes
          .filter((q) => 'wordId' in q && deletedIdSet.has(q.wordId))
          .map((q) => q.id);
        if (subQuizIdsToDelete.length > 0) {
          await deleteMcpQuizzesFromSubcollection(subQuizIdsToDelete);
        }

        const updatedWorkspace = {
          ...workspace,
          words: workspace.words.filter((w) => !deletedIdSet.has(w.id)),
          practiceLogs: workspace.practiceLogs.filter((l) => !deletedIdSet.has(l.wordId)),
          quizBank: workspace.quizBank.filter(
            (q) => !('wordId' in q) || !deletedIdSet.has(q.wordId)
          ),
          updatedAt: new Date().toISOString(),
        };

        const saveRes = await saveWorkspaceToFirestore(updatedWorkspace);
        if (!saveRes.ok) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              error: { code: -32603, message: `刪除單字失敗: ${saveRes.error}` },
            },
            { headers: CORS_HEADERS }
          );
        }

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(
                    {
                      deletedCount: wordsToDelete.length,
                      deletedQuizzesCount: subQuizIdsToDelete.length,
                      deletedWords: wordsToDelete.map((w) => ({
                        id: w.id,
                        setId: w.setId,
                        term: w.term,
                      })),
                    },
                    null,
                    2
                  ),
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'delete_word_set') {
        const rawKey = String(args.setId || '').trim();
        if (!rawKey) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: '請提供要刪除的 setId 或單字集名稱' },
            },
            { headers: CORS_HEADERS }
          );
        }

        const targetSet = workspace.wordSets.find(
          (s) => s.id === rawKey || s.title.trim().toLowerCase() === rawKey.toLowerCase()
        );
        if (!targetSet) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: `找不到單字集：${rawKey}` },
            },
            { headers: CORS_HEADERS }
          );
        }

        const removedWordsCount = workspace.words.filter((w) => w.setId === targetSet.id).length;
        const removedMainQuizzesCount = workspace.quizBank.filter(
          (q) => q.setId === targetSet.id
        ).length;

        const subQuizzes = await loadMcpQuizzesFromSubcollection();
        const removedSubQuizzes = subQuizzes.filter((q) => q.setId === targetSet.id);
        const subQuizIdsToDelete = removedSubQuizzes.map((q) => q.id);
        if (subQuizIdsToDelete.length > 0) {
          await deleteMcpQuizzesFromSubcollection(subQuizIdsToDelete);
        }

        const removedHashes = new Set<string>([
          ...workspace.quizBank.filter((q) => q.setId === targetSet.id).map((q) => q.questionHash),
          ...removedSubQuizzes.map((q) => q.questionHash),
        ]);
        const nextRatings = workspace.settings?.questionRatings
          ? Object.fromEntries(
              Object.entries(workspace.settings.questionRatings).filter(
                ([h]) => !removedHashes.has(h)
              )
            )
          : undefined;

        const updatedWorkspace = {
          ...workspace,
          wordSets: workspace.wordSets.filter((s) => s.id !== targetSet.id),
          words: workspace.words.filter((w) => w.setId !== targetSet.id),
          practiceLogs: workspace.practiceLogs.filter((l) => l.setId !== targetSet.id),
          quizBank: workspace.quizBank.filter((q) => q.setId !== targetSet.id),
          ...(workspace.settings && nextRatings
            ? { settings: { ...workspace.settings, questionRatings: nextRatings } }
            : {}),
          updatedAt: new Date().toISOString(),
        };

        const saveRes = await saveWorkspaceToFirestore(updatedWorkspace);
        if (!saveRes.ok) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              error: { code: -32603, message: `刪除單字集失敗: ${saveRes.error}` },
            },
            { headers: CORS_HEADERS }
          );
        }

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    deletedSetId: targetSet.id,
                    deletedSetTitle: targetSet.title,
                    removedWordsCount,
                    removedQuizzesCount: removedMainQuizzesCount + subQuizIdsToDelete.length,
                  }),
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'get_archived_quizzes') {
        const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : Infinity;
        const archivedHashes = new Set(
          Object.entries(workspace.settings?.questionRatings || {})
            .filter(([, score]) => score >= 4)
            .map(([h]) => h)
        );
        const subQuizzes = await loadMcpQuizzesFromSubcollection();
        const mergedMap = new Map<string, QuizItem>();
        [...workspace.quizBank, ...subQuizzes].forEach((q) => mergedMap.set(q.id, q));
        const withTextQuizzes = Array.from(mergedMap.values()).filter((q) =>
          archivedHashes.has(q.questionHash)
        );
        const textHashes = new Set(withTextQuizzes.map((q) => q.questionHash));
        const logByHash = new Map<string, (typeof workspace.practiceLogs)[number]>();
        (workspace.practiceLogs || []).forEach((l) => {
          if (l.questionHash && !logByHash.has(l.questionHash)) logByHash.set(l.questionHash, l);
        });
        const wordById = new Map(workspace.words.map((w) => [w.id, w.term] as const));
        const cleanBlankDisplay = (s: string) =>
          s
            .replace(/[a-zA-Z]*\{\{BLANK\}\}[a-zA-Z]*/g, '{{BLANK}}')
            .replace(/[a-zA-Z]*_{3,}[a-zA-Z]*/g, '{{BLANK}}');
        const scope = String(args.scope || 'all');
        const offset = typeof args.offset === 'number' && args.offset > 0 ? Math.floor(args.offset) : 0;
        const textItems = withTextQuizzes.map((q) => {
          const sentenceOrPassage =
            q.type === 'word_bank_cloze' ? q.passage : cleanBlankDisplay(q.sentence || '');
          const normalizedQuestionHash = computeQuestionHash(sentenceOrPassage);
          return {
            id: q.id,
            setId: q.setId,
            type: q.type,
            questionHash: q.questionHash,
            ...(normalizedQuestionHash !== q.questionHash ? { normalizedQuestionHash } : {}),
            targetTerm: q.type === 'word_bank_cloze' ? q.title : q.targetTerm,
            sentenceOrPassage,
            textAvailable: true,
          };
        });
        const hashOnlyItems = Array.from(archivedHashes)
          .filter((h) => !textHashes.has(h))
          .map((h) => {
            const l = logByHash.get(h);
            return {
              questionHash: h,
              rating: workspace.settings?.questionRatings?.[h],
              setId: l?.setId,
              type: l?.questionType,
              targetTerm: l ? wordById.get(l.wordId) : undefined,
              sentenceOrPassage: null,
              textAvailable: false,
            };
          });
        const pool =
          scope === 'withText' ? textItems : scope === 'hashOnly' ? hashOnlyItems : [...textItems, ...hashOnlyItems];
        const end = Number.isFinite(limit) ? offset + limit : pool.length;
        const archivedItems = pool.slice(offset, end);
        const hasMore = end < pool.length;

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    archivedTotal: archivedHashes.size,
                    withText: textItems.length,
                    hashOnly: hashOnlyItems.length,
                    note: hashOnlyItems.length > 0 ? 'hashOnly 的題幹已不在題庫，僅保留 hash（防重複出題用），無法還原文字。' : undefined,
                    scope,
                    offset,
                    returnedCount: archivedItems.length,
                    hasMore,
                    nextOffset: hasMore ? end : null,
                    items: archivedItems,
                  }),
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'move_quiz_items') {
        const quizIds = Array.isArray(args.quizIds)
          ? (args.quizIds as unknown[]).map((v) => String(v || '').trim()).filter(Boolean)
          : [];
        const rawTargetSet = String(args.targetSetId || '').trim();
        if (quizIds.length === 0 || !rawTargetSet) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: '請提供 quizIds 陣列與 targetSetId。' },
            },
            { headers: CORS_HEADERS }
          );
        }

        const targetSet = workspace.wordSets.find(
          (s) => s.id === rawTargetSet || s.title.trim().toLowerCase() === rawTargetSet.toLowerCase()
        );
        if (!targetSet) {
          return NextResponse.json(
            {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: `找不到目標單字集：${rawTargetSet}` },
            },
            { headers: CORS_HEADERS }
          );
        }

        const targetTermsMap = new Map<string, string>();
        for (const w of workspace.words) {
          if (w.setId !== targetSet.id) continue;
          const k = String(w.term || '').trim().toLowerCase();
          if (k && !targetTermsMap.has(k)) targetTermsMap.set(k, w.id);
          const np = normalizePhraseFormula(k);
          if (np && !targetTermsMap.has(np)) targetTermsMap.set(np, w.id);
        }

        const subQuizzes = await loadMcpQuizzesFromSubcollection();
        const subMap = new Map(subQuizzes.map((q) => [q.id, q]));
        const mainIndexMap = new Map(workspace.quizBank.map((q, idx) => [q.id, idx]));
        const nextMainBank = [...workspace.quizBank];
        let mainBankModified = false;
        const subItemsToSave: QuizItem[] = [];
        const movedIds: string[] = [];
        const notFoundIds: string[] = [];

        for (const qid of quizIds) {
          const fromSub = subMap.get(qid);
          const mainIdx = mainIndexMap.get(qid);
          const existing = fromSub || (mainIdx !== undefined ? nextMainBank[mainIdx] : undefined);
          if (!existing) {
            notFoundIds.push(qid);
            continue;
          }

          let updated: QuizItem;
          if (existing.type === 'word_bank_cloze') {
            updated = { ...existing, setId: targetSet.id };
          } else {
            const baseTerm = 'baseTerm' in existing ? String(existing.baseTerm || '') : '';
            const reboundWordId = matchTermInMap(targetTermsMap, String(existing.targetTerm || ''), baseTerm);
            updated = {
              ...existing,
              setId: targetSet.id,
              ...(reboundWordId ? { wordId: reboundWordId } : {}),
            };
          }

          if (fromSub) subItemsToSave.push(updated);
          else if (mainIdx !== undefined) {
            nextMainBank[mainIdx] = updated;
            mainBankModified = true;
          }
          movedIds.push(qid);
        }

        if (subItemsToSave.length > 0) {
          const subRes = await saveMcpQuizzesToSubcollection(subItemsToSave);
          if (!subRes.ok) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                error: { code: -32603, message: `批次搬移失敗: ${subRes.error}` },
              },
              { status: 500, headers: CORS_HEADERS }
            );
          }
        }

        if (mainBankModified) {
          const mainRes = await saveWorkspaceToFirestore({
            ...workspace,
            quizBank: nextMainBank,
            updatedAt: new Date().toISOString(),
          });
          if (!mainRes.ok) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                error: { code: -32603, message: `批次搬移主題庫失敗: ${mainRes.error}` },
              },
              { status: 500, headers: CORS_HEADERS }
            );
          }
        }

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    targetSetId: targetSet.id,
                    targetSetTitle: targetSet.title,
                    movedCount: movedIds.length,
                    notFoundCount: notFoundIds.length,
                    notFoundIds,
                  }),
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      if (toolName === 'audit_quiz_set_assignments') {
        const autoFix = args.autoFix === true;
        const deleteOrphans = args.deleteOrphans === true;
        const hasExplicitPreferred =
          Array.isArray(args.preferredSetIds) && args.preferredSetIds.length > 0;
        // 若明確指定 deleteDeletedSetQuizzes，或呼叫 deleteOrphans: true 且未指定要搬移過去的 preferredSetIds，
        // 則將「所屬單字集已被刪除」的殘留題目一律視為孤兒題直接清理，不再因為字彙重疊卡在 ambiguous
        const deleteDeletedSetQuizzes =
          args.deleteDeletedSetQuizzes === true || (deleteOrphans && !hasExplicitPreferred);
        const limit =
          typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : 50;

        const resolveSetKey = (rawKey: string): string | null => {
          const k = rawKey.trim();
          const matched = workspace.wordSets.find(
            (s) => s.id === k || s.title.trim().toLowerCase() === k.toLowerCase()
          );
          return matched ? matched.id : null;
        };

        let scopedSetId: string | null = null;
        if (typeof args.setId === 'string' && args.setId.trim()) {
          // 允許直接傳入已被刪除的舊 setId（如 set-mcp-...）做定向清理
          scopedSetId = resolveSetKey(args.setId) || args.setId.trim();
        }

        let filterCandidateSetId: string | null = null;
        if (typeof args.candidateSetId === 'string' && args.candidateSetId.trim()) {
          filterCandidateSetId = resolveSetKey(args.candidateSetId);
          if (!filterCandidateSetId) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                error: { code: -32602, message: `找不到候選單字集：${args.candidateSetId}` },
              },
              { headers: CORS_HEADERS }
            );
          }
        }

        // 預設優先序：未傳入 preferredSetIds 且開啟 autoFix 時，自動以「分界線之上（置頂常用）單字集優先、依首頁排列順序」消解 ambiguous
        const defaultSetPriority = [
          ...workspace.wordSets.filter((s) => !s.belowDivider).map((s) => s.id),
          ...workspace.wordSets.filter((s) => s.belowDivider).map((s) => s.id),
        ];

        const preferredSetOrder: string[] = hasExplicitPreferred
          ? (args.preferredSetIds as unknown[])
              .map((v) => resolveSetKey(String(v || '')))
              .filter((v): v is string => Boolean(v))
          : autoFix
            ? defaultSetPriority
            : [];

        const validSetIds = new Set(workspace.wordSets.map((s) => s.id));
        const setTitleById = new Map(workspace.wordSets.map((s) => [s.id, s.title]));
        const termsBySetId = new Map<string, Map<string, string>>(); // setId -> (normalizedTerm -> wordId)
        for (const s of workspace.wordSets) {
          termsBySetId.set(s.id, new Map());
        }
        for (const w of workspace.words) {
          if (!validSetIds.has(w.setId)) continue;
          const key = String(w.term || '').trim().toLowerCase();
          if (!key) continue;
          const tMap = termsBySetId.get(w.setId)!;
          if (!tMap.has(key)) tMap.set(key, w.id);
          const normPhrase = normalizePhraseFormula(key);
          if (normPhrase && !tMap.has(normPhrase)) tMap.set(normPhrase, w.id);
        }

        const subQuizzes = await loadMcpQuizzesFromSubcollection();
        const subMap = new Map(subQuizzes.map((q) => [q.id, q]));
        const mainIndexMap = new Map(workspace.quizBank.map((q, idx) => [q.id, idx]));
        const mergedMap = new Map<string, QuizItem>();
        [...workspace.quizBank, ...subQuizzes].forEach((q) => mergedMap.set(q.id, q));

        const targetQuizzes = Array.from(mergedMap.values()).filter(
          (q) => !scopedSetId || q.setId === scopedSetId
        );

        const exactMatches: Array<{
          quizId: string;
          type: string;
          term: string;
          currentSetId: string;
          currentSetTitle: string;
          suggestedSetId: string;
          suggestedSetTitle: string;
          fixed: boolean;
        }> = [];
        const ambiguousList: Array<{
          quizId: string;
          type: string;
          term: string;
          currentSetId: string;
          currentSetTitle: string;
          candidateSets: Array<{ setId: string; title: string; matchScore?: string }>;
        }> = [];
        const orphanList: Array<{
          quizId: string;
          type: string;
          term: string;
          currentSetId: string;
          currentSetTitle: string;
        }> = [];

        let validCount = 0;
        const subItemsToSave: QuizItem[] = [];
        const nextMainBank = [...workspace.quizBank];
        let mainBankModified = false;

        for (const q of targetQuizzes) {
          const isDeletedSet = !validSetIds.has(q.setId);
          const currentSetTerms = termsBySetId.get(q.setId);
          const currentSetTitle = setTitleById.get(q.setId) || '(已刪除單字集)';

          // 所屬單字集已被刪除且設定直接清理殘留題時，直接歸入 orphanList 一併刪除，不亂搬到其他重疊單字集
          if (isDeletedSet && deleteDeletedSetQuizzes) {
            orphanList.push({
              quizId: q.id,
              type: q.type,
              term: q.type === 'word_bank_cloze' ? q.title || '(文意選填)' : q.targetTerm,
              currentSetId: q.setId,
              currentSetTitle,
            });
            continue;
          }

          if (q.type === 'word_bank_cloze') {
            const answerTerms = (q.answers || [])
              .map((a) => {
                const raw = a as unknown;
                if (typeof raw === 'string') {
                  return raw.replace(/^(?:\([A-J]\)\s*|[A-J][\.\)\:]\s*|[A-J]\s+)/i, '').trim().toLowerCase();
                }
                const obj = (raw || {}) as Record<string, unknown>;
                return String(obj.term || obj.word || obj.text || '').trim().toLowerCase();
              })
              .filter(Boolean);
            const optTerms =
              answerTerms.length >= 8
                ? answerTerms
                : (q.options || [])
                    .map((o) => {
                      const raw = o as unknown;
                      if (typeof raw === 'string') {
                        return raw.replace(/^(?:\([A-J]\)\s*|[A-J][\.\)\:]\s*|[A-J]\s+)/i, '').trim().toLowerCase();
                      }
                      const obj = (raw || {}) as Record<string, unknown>;
                      return String(obj.term || obj.word || obj.text || obj.value || '').trim().toLowerCase();
                    })
                    .filter(Boolean);
            const currentHits = optTerms.filter((t) => Boolean(matchTermInMap(currentSetTerms, t))).length;
            if (!isDeletedSet && optTerms.length > 0 && currentHits >= Math.min(8, optTerms.length)) {
              validCount++;
              continue;
            }
            const scored = Array.from(termsBySetId.entries())
              .filter(([sid]) => sid !== q.setId)
              .map(([sid, tMap]) => ({
                setId: sid,
                title: setTitleById.get(sid) || sid,
                hits: optTerms.filter((t) => Boolean(matchTermInMap(tMap, t))).length,
              }))
              .filter((x) => x.hits >= 6)
              .sort((a, b) => b.hits - a.hits);

            const topHits = scored[0]?.hits || 0;
            const preferredHit =
              preferredSetOrder.length > 0
                ? preferredSetOrder
                    .map((pid) =>
                      scored.find((s) => s.setId === pid && s.hits >= Math.max(8, topHits))
                    )
                    .find(Boolean)
                : undefined;

            if (scored.length === 0) {
              orphanList.push({
                quizId: q.id,
                type: q.type,
                term: q.title || '(文意選填)',
                currentSetId: q.setId,
                currentSetTitle,
              });
            } else if (
              preferredHit ||
              (scored[0].hits >= 8 && (scored.length === 1 || scored[0].hits > scored[1].hits))
            ) {
              const best = preferredHit || scored[0];
              if (autoFix) {
                const updated: QuizItem = { ...q, setId: best.setId };
                if (subMap.has(q.id)) subItemsToSave.push(updated);
                else if (mainIndexMap.has(q.id)) {
                  nextMainBank[mainIndexMap.get(q.id)!] = updated;
                  mainBankModified = true;
                }
              }
              exactMatches.push({
                quizId: q.id,
                type: q.type,
                term: q.title || '(文意選填)',
                currentSetId: q.setId,
                currentSetTitle,
                suggestedSetId: best.setId,
                suggestedSetTitle: best.title,
                fixed: autoFix,
              });
            } else {
              ambiguousList.push({
                quizId: q.id,
                type: q.type,
                term: q.title || '(文意選填)',
                currentSetId: q.setId,
                currentSetTitle,
                candidateSets: scored.slice(0, 5).map((x) => ({
                  setId: x.setId,
                  title: x.title,
                  matchScore: `${x.hits}/${optTerms.length}`,
                })),
              });
            }
            continue;
          }

          // Single-sentence quiz (multiple_choice_cloze / letter_hint_cloze)
          const termKey = String(q.targetTerm || '').trim().toLowerCase();
          const baseTerm = 'baseTerm' in q ? String(q.baseTerm || '') : '';
          if (!isDeletedSet && (!termKey || matchTermInMap(currentSetTerms, termKey, baseTerm))) {
            validCount++;
            continue;
          }

          const candidates: Array<{ setId: string; title: string; wordId: string }> = [];
          for (const [sid, tMap] of termsBySetId.entries()) {
            if (sid === q.setId) continue;
            const matchedWordId = matchTermInMap(tMap, termKey, baseTerm);
            if (matchedWordId) {
              candidates.push({
                setId: sid,
                title: setTitleById.get(sid) || sid,
                wordId: matchedWordId,
              });
            }
          }

          const preferredCandidate =
            preferredSetOrder.length > 0
              ? preferredSetOrder
                  .map((pid) => candidates.find((c) => c.setId === pid))
                  .find(Boolean)
              : undefined;

          if (candidates.length === 0) {
            orphanList.push({
              quizId: q.id,
              type: q.type,
              term: q.targetTerm,
              currentSetId: q.setId,
              currentSetTitle,
            });
          } else if (candidates.length === 1 || preferredCandidate) {
            const best = preferredCandidate || candidates[0];
            if (autoFix) {
              const updated: QuizItem = { ...q, setId: best.setId, wordId: best.wordId };
              if (subMap.has(q.id)) subItemsToSave.push(updated);
              else if (mainIndexMap.has(q.id)) {
                nextMainBank[mainIndexMap.get(q.id)!] = updated;
                mainBankModified = true;
              }
            }
            exactMatches.push({
              quizId: q.id,
              type: q.type,
              term: q.targetTerm,
              currentSetId: q.setId,
              currentSetTitle,
              suggestedSetId: best.setId,
              suggestedSetTitle: best.title,
              fixed: autoFix,
            });
          } else {
            ambiguousList.push({
              quizId: q.id,
              type: q.type,
              term: q.targetTerm,
              currentSetId: q.setId,
              currentSetTitle,
              candidateSets: candidates.map(({ setId, title }) => ({ setId, title })),
            });
          }
        }

        let deletedOrphansCount = 0;
        const shouldDeleteOrphans = deleteOrphans || deleteDeletedSetQuizzes;
        if (shouldDeleteOrphans && orphanList.length > 0) {
          const orphanIdSet = new Set(orphanList.map((o) => o.quizId));
          const subOrphanIds = orphanList.map((o) => o.quizId).filter((qid) => subMap.has(qid));
          if (subOrphanIds.length > 0) {
            const delRes = await deleteMcpQuizzesFromSubcollection(subOrphanIds);
            if (!delRes.ok) {
              return NextResponse.json(
                {
                  jsonrpc: '2.0',
                  id,
                  result: {
                    isError: true,
                    content: [{ type: 'text', text: `刪除孤兒題失敗: ${delRes.error}` }],
                  },
                },
                { headers: CORS_HEADERS }
              );
            }
          }
          const filteredMain = nextMainBank.filter((q) => !orphanIdSet.has(q.id));
          if (filteredMain.length !== nextMainBank.length) {
            nextMainBank.length = 0;
            nextMainBank.push(...filteredMain);
            mainBankModified = true;
          }
          deletedOrphansCount = orphanList.length;
        }

        if (autoFix && subItemsToSave.length > 0) {
          const subRes = await saveMcpQuizzesToSubcollection(subItemsToSave);
          if (!subRes.ok) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                result: {
                  isError: true,
                  content: [{ type: 'text', text: `自動搬移題目失敗: ${subRes.error}` }],
                },
              },
              { headers: CORS_HEADERS }
            );
          }
        }

        if ((autoFix || shouldDeleteOrphans) && mainBankModified) {
          const mainRes = await saveWorkspaceToFirestore({
            ...workspace,
            quizBank: nextMainBank,
            updatedAt: new Date().toISOString(),
          });
          if (!mainRes.ok) {
            return NextResponse.json(
              {
                jsonrpc: '2.0',
                id,
                result: {
                  isError: true,
                  content: [{ type: 'text', text: `更新主題庫失敗: ${mainRes.error}` }],
                },
              },
              { headers: CORS_HEADERS }
            );
          }
        }

        const filteredExact = filterCandidateSetId
          ? exactMatches.filter((x) => x.suggestedSetId === filterCandidateSetId)
          : exactMatches;
        const filteredAmbiguous = filterCandidateSetId
          ? ambiguousList.filter((x) =>
              x.candidateSets.some((c) => c.setId === filterCandidateSetId)
            )
          : ambiguousList;
        const filteredOrphans = filterCandidateSetId ? [] : orphanList;
        const auditCategory = typeof args.category === 'string' ? args.category : 'all';
        const auditOffset =
          typeof args.offset === 'number' && args.offset > 0 ? Math.floor(args.offset) : 0;
        const pageOf = <T,>(arr: T[], cat: string) =>
          auditCategory === 'all' || auditCategory === cat
            ? arr.slice(auditOffset, auditOffset + limit)
            : [];

        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    autoFix,
                    deleteOrphans,
                    deleteDeletedSetQuizzes,
                    candidateSetId: filterCandidateSetId,
                    totalChecked: targetQuizzes.length,
                    validCount,
                    mismatchedCount:
                      filteredExact.length + filteredAmbiguous.length + filteredOrphans.length,
                    exactMatchCount: filteredExact.length,
                    autoFixedCount: autoFix ? exactMatches.length : 0,
                    ambiguousCount: filteredAmbiguous.length,
                    orphanCount: filteredOrphans.length,
                    deletedOrphansCount,
                    category: auditCategory,
                    offset: auditOffset,
                    limit,
                    exactMatches: pageOf(filteredExact, 'exact'),
                    ambiguous: pageOf(filteredAmbiguous, 'ambiguous'),
                    orphans: pageOf(filteredOrphans, 'orphan'),
                  }),
                },
              ],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      return NextResponse.json(
        {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Unknown tool: ${toolName}` },
        },
        { status: 400, headers: CORS_HEADERS }
      );
    }

    return NextResponse.json(
      {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      },
      { status: 400, headers: CORS_HEADERS }
    );
  } catch (err) {
    return NextResponse.json(
      {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32603, message: String(err) },
      },
      { status: 500, headers: CORS_HEADERS }
    );
  }
}
