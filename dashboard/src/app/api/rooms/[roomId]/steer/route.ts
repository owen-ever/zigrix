import { NextRequest, NextResponse } from 'next/server';

import { SESSION_COOKIE_NAME, verifySession } from '@/lib/auth';
import { applyCors, handleCorsPreflight, rejectDisallowedOrigin } from '@/lib/cors';
import { SupervisorClientError, supervisorClient } from '@/lib/supervisor-client';
import type { RoomSteerAction } from '@/types/dashboard';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_TEXT_BYTES = 32 * 1024;
const MAX_REQUEST_BYTES = MAX_TEXT_BYTES + 64 * 1024;
const STEER_ACTIONS: readonly RoomSteerAction[] = ['interrupt', 'redirect', 'assume_delivered', 'resend'];
export function OPTIONS(request: NextRequest): NextResponse {
  return handleCorsPreflight(request, ['POST', 'OPTIONS']);
}


function payloadTooLarge(request: NextRequest): Response | null {
  const contentLength = request.headers.get('content-length');
  if (!contentLength) return null;
  const length = Number(contentLength);
  if (!Number.isSafeInteger(length) || length < 0 || length > MAX_REQUEST_BYTES) {
    return applyCors(request, NextResponse.json({ error: 'Payload too large' }, { status: 413 }));
  }
  return null;
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ roomId: string }> },
): Promise<Response> {
  const blocked = rejectDisallowedOrigin(request);
  if (blocked) return blocked;
  const tooLarge = payloadTooLarge(request);
  if (tooLarge) return tooLarge;

  const session = await verifySession(request.cookies.get(SESSION_COOKIE_NAME)?.value);
  if (!session) return applyCors(request, NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));

  const { roomId } = await params;
  if (!roomId) return applyCors(request, NextResponse.json({ error: 'Not found' }, { status: 404 }));

  let body: Record<string, unknown>;
  try {
    const rawBody = await request.text();
    if (Buffer.byteLength(rawBody, 'utf8') > MAX_REQUEST_BYTES) {
      return applyCors(request, NextResponse.json({ error: 'Payload too large' }, { status: 413 }));
    }
    const value = JSON.parse(rawBody);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid body');
    body = value as Record<string, unknown>;
  } catch {
    return applyCors(request, NextResponse.json({ error: 'Invalid request body' }, { status: 400 }));
  }

  const { idempotencyKey, action, text, recipient, browserActorId, steerId } = body;
  const diagnosticAction = action === 'assume_delivered' || action === 'resend';
  const messageAction = action === 'interrupt' || action === 'redirect';
  const validRecipient = typeof recipient === 'string' && /^(codex|claude):[A-Za-z0-9._-]{1,128}$/.test(recipient);
  if (Object.keys(body).some((key) => !['idempotencyKey', 'action', 'text', 'recipient', 'browserActorId', 'steerId'].includes(key)) ||
    !STEER_ACTIONS.includes(action as RoomSteerAction) ||
    (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || idempotencyKey.length < 1 || idempotencyKey.length > 256)) ||
    (text !== undefined && typeof text !== 'string') ||
    (typeof text === 'string' && Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) ||
    (recipient !== undefined && typeof recipient !== 'string') ||
    (browserActorId !== undefined && (typeof browserActorId !== 'string' || browserActorId.length > 256)) ||
    (steerId !== undefined && (typeof steerId !== 'string' || steerId.length < 1 || steerId.length > 512)) ||
    (messageAction && (typeof idempotencyKey !== 'string' || !validRecipient)) ||
    (diagnosticAction && (typeof steerId !== 'string' || recipient !== undefined || text !== undefined))) {
    return applyCors(request, NextResponse.json({ error: 'Invalid steer request' }, { status: 400 }));
  }

  try {
    const projection = await supervisorClient.projectRoom({ roomId });
    const taskId = projection.taskId;
    const leaseEpoch = projection.leaseEpoch;
    const steerAction = action as RoomSteerAction;
    const payload = {
      text: typeof text === 'string' ? text : '',
      ...(typeof browserActorId === 'string' && browserActorId ? { browserActorId } : {}),
    };
    const result = steerAction === 'interrupt'
      ? await supervisorClient.steerRoom({
        roomId,
        taskId,
        leaseEpoch,
        action: steerAction,
        recipient: recipient as string,
        idempotencyKey: idempotencyKey as string,
        payload,
        actor: session.username,
      })
      : steerAction === 'redirect'
        ? await supervisorClient.steerRoom({
          roomId,
          taskId,
          leaseEpoch,
          action: steerAction,
          recipient: recipient as string,
          interruptIdempotencyKey: `${idempotencyKey as string}:interrupt`,
          inputIdempotencyKey: `${idempotencyKey as string}:input`,
          payload,
          actor: session.username,
        })
        : await supervisorClient.steerRoom({
          roomId,
          taskId,
          leaseEpoch,
          action: steerAction,
          steerId: steerId as string,
          actor: session.username,
        });
    return applyCors(request, NextResponse.json(result));
  } catch (error) {
    if (error instanceof SupervisorClientError && ['not_found', 'room_unauthorized', 'room_not_found'].includes(error.code)) {
      return applyCors(request, NextResponse.json({ error: 'Not found' }, { status: 404 }));
    }
    if (error instanceof SupervisorClientError && error.code === 'invalid_request') {
      return applyCors(request, NextResponse.json({ error: 'Invalid steer request' }, { status: 400 }));
    }
    console.error('[room-steer] Native supervisor request failed');
    return applyCors(request, NextResponse.json({ error: 'Room steer unavailable' }, { status: 502 }));
  }
}
