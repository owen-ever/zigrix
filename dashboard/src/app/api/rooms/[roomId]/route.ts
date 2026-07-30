import { NextRequest, NextResponse } from 'next/server';

import { SESSION_COOKIE_NAME, verifySession } from '@/lib/auth';
import { applyCors, handleCorsPreflight, rejectDisallowedOrigin } from '@/lib/cors';
import { SupervisorClientError, supervisorClient } from '@/lib/supervisor-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function OPTIONS(request: NextRequest): NextResponse {
  return handleCorsPreflight(request, ['GET', 'OPTIONS']);
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ roomId: string }> },
): Promise<Response> {
  const blocked = rejectDisallowedOrigin(request);
  if (blocked) return blocked;

  const session = await verifySession(request.cookies.get(SESSION_COOKIE_NAME)?.value);
  if (!session) return applyCors(request, NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));

  const { roomId } = await params;
  if (!roomId) return applyCors(request, NextResponse.json({ error: 'Not found' }, { status: 404 }));

  try {
    const projection = await supervisorClient.projectRoom({ roomId });
    return applyCors(request, NextResponse.json(projection));
  } catch (error) {
    if (error instanceof SupervisorClientError && ['not_found', 'room_unauthorized', 'room_not_found'].includes(error.code)) {
      return applyCors(request, NextResponse.json({ error: 'Not found' }, { status: 404 }));
    }
    console.error('[room-project] Native supervisor request failed');
    return applyCors(request, NextResponse.json({ error: 'Room projection unavailable' }, { status: 502 }));
  }
}
