import { NextResponse } from 'next/server';
import {
  loadReportedIssues,
  resolveReportedIssue,
  reportQuizIssue,
} from '@/lib/firestoreSync';
import { CORS_HEADERS } from '../helpers';

export async function handleIssueTool(
  toolName: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  args: any,
  id: unknown
): Promise<NextResponse | null> {
  if (toolName === 'get_reported_issues') {
    const issues = await loadReportedIssues();
    return NextResponse.json(
      {
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ count: issues.length, issues }, null, 2),
            },
          ],
        },
      },
      { headers: CORS_HEADERS }
    );
  }

  if (toolName === 'resolve_reported_issue') {
    const issueId = String(args.id || args.questionHash || '').trim();
    if (!issueId) {
      return NextResponse.json(
        {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: '請提供 id 或 questionHash' }],
          },
        },
        { headers: CORS_HEADERS }
      );
    }
    const res = await resolveReportedIssue(issueId);
    return NextResponse.json(
      {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
        },
      },
      { headers: CORS_HEADERS }
    );
  }

  if (toolName === 'report_quiz_issue') {
    const res = await reportQuizIssue({
      questionHash: String(args.questionHash || args.quizId || '').trim(),
      quizId: args.quizId ? String(args.quizId) : undefined,
      setId: args.setId ? String(args.setId) : undefined,
      type: args.type ? String(args.type) : undefined,
      targetTerm: args.targetTerm ? String(args.targetTerm) : undefined,
      sentence: args.sentence ? String(args.sentence) : undefined,
      note: args.note ? String(args.note) : undefined,
    });
    return NextResponse.json(
      {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
        },
      },
      { headers: CORS_HEADERS }
    );
  }

  return null;
}
