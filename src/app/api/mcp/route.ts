import { NextRequest, NextResponse } from 'next/server';
import { firebaseProjectId } from '@/lib/firebase';
import { loadWorkspaceFromFirestore, migrateWordsToSetBuckets } from '@/lib/firestoreSync';
import {
  INITIAL_WORD_SETS,
  INITIAL_WORDS,
  INITIAL_PRACTICE_LOGS,
  INITIAL_QUIZ_BANK,
  INITIAL_USER_SETTINGS,
} from '@/lib/seedData';
import { CORS_HEADERS } from './helpers';
import { handleIssueTool } from './handlers/issues';
import { handleWordSetReadAndConvert } from './handlers/wordSets';
import { handleWordQueryTool } from './handlers/wordQueries';
import { handleQuizReadTool } from './handlers/quizRead';
import { handleQuizWriteTool } from './handlers/quizWrite';
import { handleMutationTool } from './handlers/mutations';
import { getCachedWorkspace, setCachedWorkspace, invalidateMcpCache } from './cache';

const MCP_SERVER_VERSION = '1.4.0';
const MCP_TOOL_ACTIONS = [
  'get_word_sets',
  'create_word_set',
  'update_word_set',
  'delete_word_set',
  'merge_word_sets',
  'diff_word_sets',
  'find_word',
  'add_words',
  'update_words',
  'delete_words',
  'convert_set_to_traditional',
  'get_used_words',
  'check_question_hash',
  'get_quiz_items',
  'get_archived_quizzes',
  'push_quiz_items',
  'update_quiz_items',
  'move_quiz_items',
  'delete_quiz_items',
  'audit_quiz_quality',
  'audit_quiz_set_assignments',
  'migrate_quizzes_to_buckets',
  'migrate_words_to_set_buckets',
  'get_reported_issues',
  'resolve_reported_issue',
  'report_quiz_issue',
] as const;

function isAuthorized(req: NextRequest): boolean {
  const expectedKey = process.env.MCP_API_KEY;
  if (!expectedKey) return true;
  const authorization = req.headers.get('authorization') || '';
  const bearer = authorization.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  const supplied = bearer || req.headers.get('x-mcp-api-key') || '';
  return supplied === expectedKey;
}

function unauthorizedResponse() {
  return NextResponse.json(
    { error: 'Unauthorized' },
    { status: 401, headers: CORS_HEADERS }
  );
}

export const maxDuration = 60;

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

export async function GET(req: NextRequest) {
  if (!isAuthorized(req)) return unauthorizedResponse();
  return NextResponse.json(
    {
      name: 'vocu-mcp-server',
      version: MCP_SERVER_VERSION,
      protocol: 'Model Context Protocol (JSON-RPC 2.0 over HTTP)',
      firebaseProjectId,
      status: 'ready',
      tools: MCP_TOOL_ACTIONS,
    },
    { headers: CORS_HEADERS }
  );
}

export async function POST(req: NextRequest) {
  if (!isAuthorized(req)) return unauthorizedResponse();
  let requestId: unknown = null;
  try {
    const body = await req.json();
    requestId = body?.id ?? null;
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
              version: MCP_SERVER_VERSION,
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
                name: 'vocu',
                description: [
                  'Vocu 萬能工具：透過 action 執行所有單字集、單字、學習狀態、題庫與稽核操作。額外參數可直接放頂層或 params 內。',
                  '【選用指南】',
                  '• 看單字集清單／釘選(pinned)／分界線(belowDivider)／題數統計 → get_word_sets（預設排除分界線以下，要看全部加 excludeBelowDivider:false）',
                  '• 新增／修改／刪除／合併／比較單字集 → create_word_set / update_word_set / delete_word_set / merge_word_sets / diff_word_sets',
                  '• 搜尋／列舉／新增／修改／刪除單字 → find_word（支援 term/terms 搜尋，或只傳 setId + offset/limit 分頁列舉整個單字集）/ add_words / update_words / delete_words',
                  '• 【批次匯入／寫入規範（極重要）】不要小批或單筆連打，會迅速耗盡使用者的輸入與 Firestore 額度！請盡量一次匯入更多項目：add_words / update_words 建議每批 50～100 筆放進同一個陣列一次送出，push_quiz_items 建議每批 20～40 題一次送出，依序執行不併發。',
                  '• 只查已出過題的單字清單與次數 → get_used_words（不含題幹！出題避免重複時請用此工具，**不要**呼叫 get_quiz_items 偷看舊題，push_quiz_items 已內建 questionHash 自動去重）',
                  '• 看完整題幹、選項與答案 → get_quiz_items（務必帶 fields:"full" 或 "review"；要含分界線下帶 excludeBelowDivider:false；可篩 isAnswered:true 與 sortBy:"answeredAt"）',
                  '• 看已封存題目 → get_archived_quizzes；查 questionHash 是否重複 → check_question_hash',
                  '• 新增／修改／搬移／刪除題目 → push_quiz_items / update_quiz_items / move_quiz_items / delete_quiz_items',
                  '• 【出題省力指南】multiple_choice_cloze 請先挑 1 目標詞，再從同單字集挑 3 個「同詞性但不同主題」的字當干擾項（確保唯一解且原樣取自單字集）；word_bank_cloze 請先按詞性分組湊 10 字（如 3 名 / 3 動 / 2 形 / 2 副）並確認 10 個答案皆在單字集內，每格 explanation 務必寫繁體中文。',
                  '• 【push_quiz_items 必填格式（勿猜欄位名）】單選題(multiple_choice_cloze)：{ setId, type:"multiple_choice_cloze", targetTerm, sentence:"...{{BLANK}}...", options:[{label:"A",term:"..."},{label:"B",term:"..."},{label:"C",term:"..."},{label:"D",term:"..."}], correctLabel:"A"|"B"|"C"|"D", explanation:"繁體中文解析" }；字彙填空(letter_hint_cloze)：{ setId, type:"letter_hint_cloze", targetTerm, sentence:"...{{BLANK}}...", pos, chineseHint, explanation:"繁體中文解析" }（挖空一律用 {{BLANK}}，不可用 ____ 或 prompt/answer 欄位）。',
                  '• 【品質自檢與批次修改】出題送出前務必確認：(1) 單複數／時態與選項完全一致；(2) 單選題 4 個選項詞性完全相同（不可副詞混形容詞）；(3) explanation 與題幹語意一致。若需修改多題，請放進同一個 update_quiz_items 的 updates 陣列一次送出。',
                  '• 檢查使用者回報的問題（含答對錯與答案）→ get_reported_issues，修好後 → resolve_reported_issue',
                  '• 題庫品質／分類稽核 → audit_quiz_quality / audit_quiz_set_assignments',
                  '• 將單字集釋義批次簡轉繁（台灣正體）→ convert_set_to_traditional（可傳 setId，含子集；不傳則轉全部）',
                ].join('\n'),
                inputSchema: {
                  type: 'object',
                  properties: {
                    action: {
                      type: 'string',
                      enum: MCP_TOOL_ACTIONS,
                      description: '要執行的操作名稱',
                    },
                    params: {
                      type: 'object',
                      description: '該 action 所需的參數物件（例如 setId, title, words, items, term, offset, limit 等）',
                      additionalProperties: true,
                    },
                  },
                  required: ['action'],
                  additionalProperties: true,
                },
              },
            ],
          },
        },
        { headers: CORS_HEADERS }
      );
    }

    if (method === 'tools/call') {
      const rawToolName = params?.name;
      const rawArgs = params?.arguments || {};
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const args: any =
        rawToolName === 'vocu' && rawArgs.params && typeof rawArgs.params === 'object'
          ? { ...rawArgs, ...rawArgs.params }
          : rawArgs;

      // 支援萬能工具 vocu、5 個分組工具與 22 個舊工具名稱
      const GROUPED_TOOL_MAP: Record<string, Record<string, string>> = {
        manage_word_sets: {
          list: 'get_word_sets',
          create: 'create_word_set',
          update: 'update_word_set',
          delete: 'delete_word_set',
          merge: 'merge_word_sets',
          diff: 'diff_word_sets',
        },
        manage_words: {
          find: 'find_word',
          add: 'add_words',
          update: 'update_words',
          delete: 'delete_words',
        },
        get_study_status: {
          used_words: 'get_used_words',
          check_hash: 'check_question_hash',
        },
        manage_quizzes: {
          list: 'get_quiz_items',
          archived: 'get_archived_quizzes',
          push: 'push_quiz_items',
          update: 'update_quiz_items',
          move: 'move_quiz_items',
          delete: 'delete_quiz_items',
        },
        audit_quizzes: {
          quality: 'audit_quiz_quality',
          set_assignments: 'audit_quiz_set_assignments',
          migrate_buckets: 'migrate_quizzes_to_buckets',
        },
      };
      const toolName =
        rawToolName === 'vocu'
          ? String(rawArgs.action || '')
          : (rawToolName && GROUPED_TOOL_MAP[rawToolName]?.[String(rawArgs.action || '')]) ||
            rawToolName;

      const issueRes = await handleIssueTool(toolName, args, id);
      if (issueRes) return issueRes;

      const isWriteAction =
        toolName === 'add_words' ||
        toolName === 'update_words' ||
        toolName === 'delete_words' ||
        toolName === 'create_word_set' ||
        toolName === 'update_word_set' ||
        toolName === 'delete_word_set' ||
        toolName === 'merge_word_sets' ||
        toolName === 'convert_set_to_traditional' ||
        toolName === 'push_quiz_items' ||
        toolName === 'update_quiz_items' ||
        toolName === 'move_quiz_items' ||
        toolName === 'delete_quiz_items' ||
        toolName === 'migrate_quizzes_to_buckets' ||
        (toolName === 'audit_quiz_set_assignments' &&
          (args.autoFix === true ||
            args.deleteOrphans === true ||
            args.deleteDeletedSetQuizzes === true));
      const isQuizOnlyWrite =
        toolName === 'push_quiz_items' ||
        toolName === 'update_quiz_items' ||
        toolName === 'move_quiz_items' ||
        toolName === 'delete_quiz_items';
      if (isWriteAction && !isQuizOnlyWrite) {
        invalidateMcpCache();
      }

      if (toolName === 'migrate_words_to_set_buckets') {
        const res = await migrateWordsToSetBuckets();
        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id,
            result: {
              ...(res.ok ? {} : { isError: true }),
              content: [{ type: 'text', text: JSON.stringify(res) }],
            },
          },
          { headers: CORS_HEADERS }
        );
      }

      const usesOwnTransaction =
        toolName === 'add_words' ||
        toolName === 'create_word_set' ||
        toolName === 'update_word_set' ||
        toolName === 'delete_word_set' ||
        toolName === 'update_words' ||
        toolName === 'delete_words' ||
        toolName === 'migrate_quizzes_to_buckets';
      const bypassCache = (isWriteAction && !isQuizOnlyWrite) || toolName === 'get_word_sets';
      let loadedWorkspace = !usesOwnTransaction && !bypassCache ? getCachedWorkspace() : null;
      if (!usesOwnTransaction && !loadedWorkspace) {
        loadedWorkspace = await loadWorkspaceFromFirestore();
        if (loadedWorkspace && !bypassCache) {
          setCachedWorkspace(loadedWorkspace);
        }
      }
      const workspace = loadedWorkspace || {
        wordSets: INITIAL_WORD_SETS,
        words: INITIAL_WORDS,
        practiceLogs: INITIAL_PRACTICE_LOGS,
        quizBank: INITIAL_QUIZ_BANK,
        settings: INITIAL_USER_SETTINGS,
        updatedAt: new Date().toISOString(),
      };

      const wsRes = await handleWordSetReadAndConvert(toolName, args, id, workspace);
      if (wsRes) {
        if (isWriteAction) invalidateMcpCache();
        return wsRes;
      }

      const wqRes = await handleWordQueryTool(toolName, args, id, workspace);
      if (wqRes) return wqRes;

      const qrRes = await handleQuizReadTool(toolName, args, id, workspace);
      if (qrRes) {
        if (isWriteAction) invalidateMcpCache();
        return qrRes;
      }

      const qwRes = await handleQuizWriteTool(toolName, args, id, workspace);
      if (qwRes) {
        if (isWriteAction) invalidateMcpCache();
        return qwRes;
      }

      const mutRes = await handleMutationTool(toolName, args, id, workspace);
      if (mutRes) {
        if (isWriteAction) invalidateMcpCache();
        return mutRes;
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
        id: requestId,
        error: { code: -32603, message: String(err) },
      },
      { status: 500, headers: CORS_HEADERS }
    );
  }
}
