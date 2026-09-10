import { NextRequest, NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, verifySession, type VerifiedSession } from '@/lib/auth';
import {
  commandErrorCode,
  getCommandReconciliationState,
  submitDashboardCommand,
  validateCommandRequest,
} from '@/lib/canonical-control';
import { applyCors, handleCorsPreflight, rejectDisallowedOrigin } from '@/lib/cors';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function jsonError(request: NextRequest, code: string, message: string, status: number): Response {
  return applyCors(request, NextResponse.json({ error: { code, message } }, { status }));
}

async function authenticatedSession(request: NextRequest): Promise<VerifiedSession | null> {
  const token = request.cookies.get(SESSION_COOKIE_NAME)?.value;
  return verifySession(token);
}

export function OPTIONS(request: NextRequest): NextResponse {
  return handleCorsPreflight(request, ['GET', 'POST', 'OPTIONS']);
}

export async function GET(request: NextRequest): Promise<Response> {
  const blocked = rejectDisallowedOrigin(request);
  if (blocked) return blocked;

  if (!(await authenticatedSession(request))) {
    return jsonError(request, 'unauthorized', 'Authentication is required', 401);
  }

  try {
    return applyCors(request, NextResponse.json(getCommandReconciliationState()));
  } catch (error) {
    console.error('[commands] Failed to load command reconciliation state:', error);
    return jsonError(request, 'command_ledger_unavailable', 'Command ledger is unavailable', 503);
  }
}

export async function POST(request: NextRequest): Promise<Response> {
  const blocked = rejectDisallowedOrigin(request);
  if (blocked) return blocked;

  const session = await authenticatedSession(request);
  if (!session) {
    return jsonError(request, 'unauthorized', 'Authentication is required', 401);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonError(request, 'invalid_command', 'Request body must be valid JSON', 400);
  }

  let command: ReturnType<typeof validateCommandRequest>;
  try {
    command = validateCommandRequest(body);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Command request is invalid';
    return jsonError(request, 'invalid_command', message, 400);
  }

  try {
    const record = await submitDashboardCommand(command, session.username, session.generation);
    return applyCors(request, NextResponse.json({ command: record }, { status: 202 }));
  } catch (error) {
    const code = commandErrorCode(error);
    const message = error instanceof Error ? error.message : 'Command submission failed';
    if (code === 'session_generation_revoked') {
      return jsonError(request, code, message, 401);
    }
    if (code === 'revision_conflict' || code === 'command_id_conflict') {
      return jsonError(request, code, message, 409);
    }
    if (code === 'goal_not_found' || code === 'task_not_found') {
      return jsonError(request, code, message, 404);
    }
    if (code === 'runtime_unavailable') {
      return jsonError(request, code, message, 503);
    }
    if (code === 'capability_unsupported' || code === 'control_disabled') {
      return jsonError(request, code, message, 501);
    }
    if (code === 'invalid_command') {
      return jsonError(request, code, message, 400);
    }

    console.error('[commands] Failed to submit command:', error);
    return jsonError(request, code || 'command_submission_failed', message, 500);
  }
}
