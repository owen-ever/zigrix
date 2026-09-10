import { NextRequest, NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, verifySession } from '@/lib/auth';
import { createZigrixStore } from '@/lib/zigrix-store';
import { loadCanonicalOverview } from '@/lib/canonical-control';
import { applyCors, handleCorsPreflight, rejectDisallowedOrigin } from '@/lib/cors';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const store = createZigrixStore();
function jsonError(request: NextRequest, code: string, message: string, status: number): Response {
  return applyCors(request, NextResponse.json({ error: { code, message } }, { status }));
}

export function OPTIONS(request: NextRequest): NextResponse {
  return handleCorsPreflight(request, ['GET', 'OPTIONS']);
}

export async function GET(request: NextRequest): Promise<Response> {
  const blocked = rejectDisallowedOrigin(request);
  if (blocked) return blocked;

  const token = request.cookies.get(SESSION_COOKIE_NAME)?.value;
  if (!(await verifySession(token))) {
    return jsonError(request, 'unauthorized', 'Authentication is required', 401);
  }

  let canonical: ReturnType<typeof loadCanonicalOverview>;
  try {
    canonical = loadCanonicalOverview();
  } catch (error) {
    console.error('[overview] Canonical control is unavailable:', error);
    return jsonError(request, 'canonical_overview_unavailable', 'Canonical overview is unavailable', 503);
  }

  try {
    const overview = store.loadOverview();
    return applyCors(request, NextResponse.json({
      canonical,
      compatibility: { overview },
    }));
  } catch (error) {
    console.error('[overview] Failed to load compatibility overview:', error);
    return jsonError(request, 'compatibility_overview_unavailable', 'Compatibility overview is unavailable', 503);
  }
}
