import fs from 'node:fs';
import path from 'node:path';
import { NextRequest, NextResponse } from 'next/server';
import { createZigrixStore } from '@/lib/zigrix-store';
import { verifySession, SESSION_COOKIE_NAME } from '@/lib/auth';
import {
  captureCanonicalSnapshotBoundary,
  isCanonicalEventId,
  openCanonicalEventStream,
  subscribeCanonicalCapabilities,
  type CanonicalEventBoundary,
} from '@/lib/canonical-control';
import { applyCors, handleCorsPreflight, rejectDisallowedOrigin } from '@/lib/cors';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const store = createZigrixStore();
const encoder = new TextEncoder();
const SSE_RETRY_MS = 3_000;
const SSE_QUEUE_HIGH_WATER_MARK = 32;
const SSE_AUXILIARY_RESERVE = 1;
const MAX_TASK_ID_LENGTH = 32;
const MAX_EVIDENCE_SCAN_ENTRIES = 256;
const MAX_SESSION_SIGNATURES = 256;
const TASK_ID_PATTERN = /^(?:DEV|TEST|TASK)-\d{8}-\d{3}$/;

function toSseChunk(
  event: string,
  payload: unknown,
  options?: { id?: string; retryMs?: number },
): Uint8Array {
  const lines: string[] = [];
  if (typeof options?.retryMs === 'number' && options.retryMs > 0) {
    lines.push(`retry: ${Math.floor(options.retryMs)}`);
  }
  if (options?.id !== undefined) {
    lines.push(`id: ${options.id}`);
  }
  lines.push(`event: ${event}`);
  lines.push(`data: ${JSON.stringify(payload)}`);
  return encoder.encode(`${lines.join('\n')}\n\n`);
}

function canonicalTaskId(value: string | null): string | null {
  if (value === null) return null;
  if (value.length > MAX_TASK_ID_LENGTH || !TASK_ID_PATTERN.test(value)) {
    throw new Error('taskId must match DEV|TEST|TASK-YYYYMMDD-NNN');
  }
  return value;
}

function resolveContainedPath(root: string, ...segments: string[]): string {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(resolvedRoot, ...segments);
  const relative = path.relative(resolvedRoot, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('task path escapes its configured root');
  }
  return resolved;
}

function readFileSignature(filePath: string): string | null {
  try {
    const stat = fs.lstatSync(filePath);
    return stat.isFile() ? `${stat.mtimeMs}:${stat.size}` : null;
  } catch {
    return null;
  }
}

function readEvidenceSignature(evidenceDir: string): string | null {
  let directory: fs.Dir | null = null;
  try {
    if (!fs.lstatSync(evidenceDir).isDirectory()) return null;
    directory = fs.opendirSync(evidenceDir);
    const names: string[] = [];
    for (let index = 0; index <= MAX_EVIDENCE_SCAN_ENTRIES; index += 1) {
      const entry = directory.readSync();
      if (entry === null) break;
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      if (names.length === MAX_EVIDENCE_SCAN_ENTRIES) return 'bounded_scan_limit';
      names.push(entry.name);
    }
    return names
      .sort()
      .map((name) => `${name}:${readFileSignature(resolveContainedPath(evidenceDir, name))}`)
      .join('|');
  } catch {
    return null;
  } finally {
    try {
      directory?.closeSync();
    } catch {
      // best-effort auxiliary scan cleanup
    }
  }
}

export function OPTIONS(request: NextRequest): NextResponse {
  return handleCorsPreflight(request, ['GET', 'OPTIONS']);
}

export async function GET(request: NextRequest): Promise<Response> {
  const blocked = rejectDisallowedOrigin(request);
  if (blocked) return blocked;

  const token = request.cookies.get(SESSION_COOKIE_NAME)?.value;
  const session = await verifySession(token);
  if (!session) {
    return applyCors(
      request,
      new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  }

  const lastEventId = request.headers.get('last-event-id');
  if (lastEventId !== null && !isCanonicalEventId(lastEventId)) {
    return applyCors(
      request,
      NextResponse.json(
        { error: { code: 'invalid_event_cursor', message: 'Last-Event-ID must be a uint64 decimal string' } },
        { status: 400 },
      ),
    );
  }

  let taskId: string | null;
  let taskPaths: { metaPath: string; evidenceDir: string } | null;
  try {
    taskId = canonicalTaskId(new URL(request.url).searchParams.get('taskId'));
    taskPaths = taskId === null
      ? null
      : {
          metaPath: resolveContainedPath(store.paths.specsDir, `${taskId}.meta.json`),
          evidenceDir: resolveContainedPath(store.paths.evidenceDir, taskId),
        };
  } catch (error) {
    return applyCors(
      request,
      NextResponse.json(
        {
          error: {
            code: 'invalid_task_id',
            message: error instanceof Error ? error.message : 'taskId is invalid',
          },
        },
        { status: 400 },
      ),
    );
  }

  let initialBoundary: CanonicalEventBoundary;
  try {
    initialBoundary = openCanonicalEventStream(lastEventId);
  } catch (error) {
    console.error('[stream] Failed to establish canonical event boundary:', error);
    return applyCors(
      request,
      NextResponse.json(
        { error: { code: 'canonical_stream_unavailable', message: 'Canonical event stream is unavailable' } },
        { status: 503 },
      ),
    );
  }

  let cancelStream = () => {};

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let subscription = initialBoundary.subscription;
      let subscriptionClosed = false;
      const cleanupFns: Array<() => void> = [];
      let subscriptionRetryTimer: ReturnType<typeof setTimeout> | null = null;

      const closeSubscription = () => {
        if (subscriptionClosed) return;
        let failure: unknown;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            subscription.close();
            subscriptionClosed = true;
            return;
          } catch (error) {
            failure = error;
          }
        }
        throw failure;
      };
      const releaseSubscription = () => {
        if (subscriptionClosed || subscriptionRetryTimer !== null) return;
        try {
          closeSubscription();
        } catch (error) {
          console.error('[stream] Failed to release canonical event subscription; retrying:', error);
          subscriptionRetryTimer = setTimeout(() => {
            subscriptionRetryTimer = null;
            releaseSubscription();
          }, 100);
        }
      };

      const cleanup = () => {
        if (closed) return;
        closed = true;
        for (const stop of cleanupFns.splice(0)) {
          try {
            stop();
          } catch {
            // best-effort cleanup
          }
        }
        releaseSubscription();
        try {
          controller.close();
        } catch {
          // already closed
        }
      };
      cancelStream = cleanup;

      const enqueue = (chunk: Uint8Array): boolean => {
        if (closed) return false;
        const desiredSize = controller.desiredSize;
        if (desiredSize === null || desiredSize <= 0) {
          cleanup();
          return false;
        }
        try {
          controller.enqueue(chunk);
          return true;
        } catch {
          cleanup();
          return false;
        }
      };

      const sendAuxiliary = (event: string, payload: unknown): boolean => {
        if (closed) return false;
        const desiredSize = controller.desiredSize;
        if (desiredSize === null) {
          cleanup();
          return false;
        }
        if (desiredSize <= SSE_AUXILIARY_RESERVE) return false;
        let chunk: Uint8Array;
        try {
          chunk = toSseChunk(event, payload, { retryMs: SSE_RETRY_MS });
        } catch {
          return false;
        }
        try {
          controller.enqueue(chunk);
          return true;
        } catch {
          cleanup();
          return false;
        }
      };

      const sendCanonical = (event: CanonicalEventBoundary['events'][number]): boolean =>
        enqueue(
          toSseChunk('canonical_event', event, {
            id: event.eventId,
            retryMs: SSE_RETRY_MS,
          }),
        );

      const sendBoundary = (next: CanonicalEventBoundary): boolean => {
        if (next.kind === 'snapshot') {
          return enqueue(
            toSseChunk('snapshot_catchup', next.snapshot, {
              id: next.snapshot.highWatermarkEventId,
              retryMs: SSE_RETRY_MS,
            }),
          );
        }
        for (const event of next.events) {
          if (!sendCanonical(event)) return false;
        }
        return true;
      };

      const onAbort = cleanup;
      request.signal.addEventListener('abort', onAbort, { once: true });
      cleanupFns.push(() => request.signal.removeEventListener('abort', onAbort));
      if (request.signal.aborted) {
        cleanup();
        return;
      }

      const sendCompatibilityOverview = (
        event: 'update' | 'event_update',
        reason: string,
        canonical?: Extract<CanonicalEventBoundary, { kind: 'snapshot' }>['snapshot']['canonical'],
      ) => {
        if (closed) return;
        try {
          const overview = store.loadOverview();
          if (event === 'update') {
            if (canonical === undefined) {
              cleanup();
              return;
            }
            sendAuxiliary('update', {
              ts: new Date().toISOString(),
              reason,
              compatibility: {
                overview,
                latestEvent: overview.recentEvents[0] || null,
                refresh: {
                  overview: true,
                  recentEvents: true,
                  taskIds: [],
                  conversationTaskIds: taskId ? [taskId] : [],
                },
              },
            });
          } else {
            sendAuxiliary('event_update', {
              ts: new Date().toISOString(),
              compatibility: {
                recentEvents: overview.recentEvents,
                taskHistory: overview.taskHistory,
                bucketCounts: overview.bucketCounts,
              },
            });
          }
        } catch {
          // Auxiliary legacy compatibility must not interrupt the canonical stream.
        }
      };

      const sendTaskDetail = () => {
        if (!taskId || closed) return;
        try {
          sendAuxiliary('task_detail_update', {
            ts: new Date().toISOString(),
            compatibility: {
              taskId,
              detail: store.loadTaskDetail(taskId),
            },
          });
        } catch {
          // Auxiliary detail refresh is best effort.
        }
      };

      let conversationPending = false;
      const sendConversation = () => {
        if (!taskId || closed || conversationPending) return;
        conversationPending = true;
        store.loadTaskConversation(taskId)
          .then((conversation) => {
            conversationPending = false;
            if (closed) return;
            sendAuxiliary('conversation_update', {
              ts: new Date().toISOString(),
              compatibility: {
                taskId: conversation.taskId,
                sessionKeys: conversation.sessionKeys,
                stream: conversation.stream,
                recentEvents: conversation.recentEvents,
                openclawAvailable: conversation.openclawAvailable,
              },
            });
          })
          .catch(() => {
            conversationPending = false;
          });
      };

      try {
        if (!sendBoundary(initialBoundary)) return;
        if (initialBoundary.kind === 'events' && initialBoundary.events.length > 0) {
          initialBoundary.subscription.acknowledge(
            initialBoundary.events[initialBoundary.events.length - 1]!.eventId,
          );
        }
      } catch (error) {
        console.error('[stream] Failed to send initial canonical boundary:', error);
        cleanup();
        return;
      }
      if (initialBoundary.kind === 'snapshot') {
        sendCompatibilityOverview('update', 'canonical_boundary', initialBoundary.snapshot.canonical);
      } else {
        sendCompatibilityOverview('event_update', 'canonical_boundary');
      }
      if (closed) return;

      cleanupFns.push(subscribeCanonicalCapabilities(() => {
        if (closed) return;
        try {
          closeSubscription();
          const boundary = captureCanonicalSnapshotBoundary();
          subscription = boundary.subscription;
          subscriptionClosed = false;
          sendBoundary(boundary);
        } catch (error) {
          console.error('[stream] Canonical capability snapshot failed:', error);
          cleanup();
        }
      }));

      const canonicalPollTimer = setInterval(() => {
        if (closed) return;
        try {
          const replay = subscription.read();
          if (replay.kind === 'snapshot_required') {
            closeSubscription();
            const snapshotBoundary = captureCanonicalSnapshotBoundary();
            subscription = snapshotBoundary.subscription;
            subscriptionClosed = false;
            if (!sendBoundary(snapshotBoundary)) return;
            sendCompatibilityOverview('update', 'retention_catchup', snapshotBoundary.snapshot.canonical);
            sendTaskDetail();
            return;
          }

          if (replay.events.length === 0) return;
          for (const event of replay.events) {
            if (!sendCanonical(event)) return;
          }
          subscription.acknowledge(replay.throughEventId);
          sendCompatibilityOverview('event_update', 'canonical_event');
          sendTaskDetail();
        } catch (error) {
          console.error('[stream] Canonical event subscription failed:', error);
          cleanup();
        }
      }, 1_000);
      cleanupFns.push(() => clearInterval(canonicalPollTimer));

      if (taskId && taskPaths) {
        const sessionSignatures = new Map<string, string | null>();
        const { metaPath, evidenceDir } = taskPaths;
        let metaSignature = readFileSignature(metaPath);
        let evidenceSignature: string | null = null;

        const refreshAuxiliarySignatures = (): boolean => {
          let changed = false;
          try {
            const paths = store.getTaskSessionFilePaths(taskId).slice(0, MAX_SESSION_SIGNATURES);
            const nextPaths = new Set(paths);
            for (const filePath of sessionSignatures.keys()) {
              if (!nextPaths.has(filePath)) {
                sessionSignatures.delete(filePath);
                changed = true;
              }
            }
            for (const filePath of paths) {
              const signature = readFileSignature(filePath);
              if (!sessionSignatures.has(filePath) || sessionSignatures.get(filePath) !== signature) {
                sessionSignatures.set(filePath, signature);
                changed = true;
              }
            }

            const nextMeta = readFileSignature(metaPath);
            if (nextMeta !== metaSignature) {
              metaSignature = nextMeta;
              changed = true;
            }

            const nextEvidence = readEvidenceSignature(evidenceDir);
            if (nextEvidence !== evidenceSignature) {
              evidenceSignature = nextEvidence;
              changed = true;
            }
          } catch {
            return false;
          }
          return changed;
        };

        refreshAuxiliarySignatures();
        const auxiliaryPollTimer = setInterval(() => {
          if (!refreshAuxiliarySignatures()) return;
          sendConversation();
          sendTaskDetail();
        }, 1_000);
        cleanupFns.push(() => clearInterval(auxiliaryPollTimer));
        sendConversation();
      }

      const heartbeatTimer = setInterval(() => {
        sendAuxiliary('ping', { ts: new Date().toISOString() });
      }, 15_000);
      cleanupFns.push(() => clearInterval(heartbeatTimer));
    },
    cancel() {
      cancelStream();
    },
  }, {
    highWaterMark: SSE_QUEUE_HIGH_WATER_MARK,
    size: () => 1,
  });

  try {
    return applyCors(
      request,
      new Response(stream, {
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        },
      }),
    );
  } catch (error) {
    cancelStream();
    throw error;
  }
}
