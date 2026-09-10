'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DashboardOverviewData,
  DashboardCommandKind,
  DashboardCommandRecord,
  DashboardResolvedEvent,
  DashboardSnapshotCatchup,
  TaskListItem,
  ZigrixConversationData,
  ZigrixOverviewData,
  ZigrixTaskDetailData,
} from '@/types/dashboard';
import { TaskList } from './TaskList';
import { TaskDetailTab } from './TaskDetailTab';
import { EventLogTab } from './EventLogTab';
import { ConversationTab } from './ConversationTab';
import {
  CanonicalControlPanel,
  type DashboardCommandFeedback,
  type DashboardCommandSubmission,
} from './CanonicalControlPanel';
import { LocaleSwitcher } from './LocaleSwitcher';
import { useLocale } from '@/i18n/LocaleProvider';
import { isMessageKey } from '@/i18n/messages';
import { buildTaskListItems } from '../lib/task-list';
import {
  bindSelectedTaskConversation,
  bindSelectedTaskDetail,
  bindSelectedTaskEvents,
} from '../lib/task-panel';
import styles from './DashboardClient.module.css';

type Props = {
  initialOverview: DashboardOverviewData;
  initialTaskDetail: ZigrixTaskDetailData | null;
  initialConversation: ZigrixConversationData | null;
  initialSelectedTaskId: string | null;
  zigrixVersion: string;
};

type RightTab = 'detail' | 'events' | 'conversation';
type SseStatus = 'connected' | 'disconnected' | 'connecting';

/**
 * Errors are kept as data (which action failed + the raw machine code) and
 * rendered through the catalog on every render, so an error that is already
 * on screen re-renders in the newly selected locale without a refetch.
 */
type DashboardError = {
  source: 'error.refreshFailed' | 'error.taskLoadFailed' | 'error.stream';
  code: string | null;
};

const STATUS_ORDER = ['OPEN', 'IN_PROGRESS', 'BLOCKED', 'DONE_PENDING_REPORT', 'REPORTED'] as const;
const RIGHT_TABS: RightTab[] = ['detail', 'events', 'conversation'];
const UINT64_DECIMAL = /^(0|[1-9]\d*)$/;
const UINT64_MAX_VALUE = BigInt('18446744073709551615');
const UUID_V4_CANONICAL = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function isEventId(value: unknown): value is string {
  return typeof value === 'string'
    && UINT64_DECIMAL.test(value)
    && BigInt(value) <= UINT64_MAX_VALUE;
}

function compareEventIds(left: string, right: string): number {
  if (!isEventId(left) || !isEventId(right)) {
    throw new Error('invalid_event_id');
  }
  const leftValue = BigInt(left);
  const rightValue = BigInt(right);
  return leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0;
}

function nextEventId(eventId: string): string {
  if (!isEventId(eventId) || BigInt(eventId) === UINT64_MAX_VALUE) {
    throw new Error('invalid_event_id');
  }
  return (BigInt(eventId) + BigInt(1)).toString();
}

function createCommandId(): string {
  let commandId: string;
  if (typeof crypto.randomUUID === 'function') {
    commandId = crypto.randomUUID();
  } else {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    commandId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  if (!UUID_V4_CANONICAL.test(commandId)) throw new Error('invalid_command_id');
  return commandId;
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, cache: 'no-store' });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as {
      error?: string | { code?: string; message?: string };
    };
    const message = typeof payload.error === 'string'
      ? payload.error
      : payload.error?.code || payload.error?.message || `HTTP ${response.status}`;
    throw new Error(message);
  }
  return (await response.json()) as T;
}

export function DashboardClient({
  initialOverview,
  initialTaskDetail,
  initialConversation,
  initialSelectedTaskId,
  zigrixVersion,
}: Props) {
  const [overview, setOverview] = useState<DashboardOverviewData>(initialOverview);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(initialSelectedTaskId);
  const [taskDetail, setTaskDetail] = useState<ZigrixTaskDetailData | null>(initialTaskDetail);
  const [conversation, setConversation] = useState<ZigrixConversationData | null>(initialConversation);
  const [activeTab, setActiveTab] = useState<RightTab>('detail');
  const [sseStatus, setSseStatus] = useState<SseStatus>('connecting');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<DashboardError | null>(null);
  const [submittingKind, setSubmittingKind] = useState<DashboardCommandKind | null>(null);
  const [commandFeedback, setCommandFeedback] = useState<DashboardCommandFeedback | null>(null);
  const { t } = useLocale();

  const overviewRef = useRef<DashboardOverviewData>(initialOverview);
  const lastEventIdRef = useRef<string | null>(
    initialOverview.canonical.highWatermarkEventId,
  );
  const snapshotAppliedRef = useRef(true);
  const sourceRef = useRef<EventSource | null>(null);
  const panelLoadTokenRef = useRef(0);
  const selectedTaskIdRef = useRef<string | null>(initialSelectedTaskId);

  const selectedTaskDetail = useMemo(
    () => bindSelectedTaskDetail(selectedTaskId, taskDetail),
    [selectedTaskId, taskDetail],
  );

  const selectedConversation = useMemo(
    () => bindSelectedTaskConversation(selectedTaskId, conversation),
    [selectedTaskId, conversation],
  );

  const selectedTaskEvents = useMemo(
    () => bindSelectedTaskEvents(selectedTaskId, taskDetail),
    [selectedTaskId, taskDetail],
  );

  const eventLogLoading = selectedTaskId !== null && selectedTaskDetail === null;

  const tasks = useMemo<TaskListItem[]>(
    () => buildTaskListItems(overview.compatibility.overview),
    [overview.compatibility.overview],
  );

  const loadTaskPanels = useCallback(async (taskId: string) => {
    const token = ++panelLoadTokenRef.current;

    const [detail, conv] = await Promise.all([
      fetchJson<ZigrixTaskDetailData>(`/api/tasks/${encodeURIComponent(taskId)}`),
      fetchJson<ZigrixConversationData>(`/api/tasks/${encodeURIComponent(taskId)}/conversation`),
    ]);

    if (panelLoadTokenRef.current !== token) return;

    setTaskDetail(detail);
    setConversation(conv);
  }, []);

  const reconcileOverview = useCallback((nextOverview: DashboardOverviewData) => {
    const highWatermark = nextOverview.canonical.highWatermarkEventId;
    if (!isEventId(highWatermark)) throw new Error('invalid_canonical_overview');
    if (
      lastEventIdRef.current
      && compareEventIds(highWatermark, lastEventIdRef.current) < 0
    ) {
      throw new Error('stale_canonical_overview');
    }
    overviewRef.current = nextOverview;
    setOverview(nextOverview);
    snapshotAppliedRef.current = true;
    lastEventIdRef.current = highWatermark;
  }, []);

  const refreshAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const nextOverview = await fetchJson<DashboardOverviewData>('/api/overview');
      reconcileOverview(nextOverview);

      if (selectedTaskId) {
        setTaskDetail(null);
        setConversation(null);
        await loadTaskPanels(selectedTaskId);
      }
    } catch (err) {
      setError({ source: 'error.refreshFailed', code: (err as Error).message || null });
    } finally {
      setLoading(false);
    }
  }, [loadTaskPanels, reconcileOverview, selectedTaskId]);

  const logout = useCallback(async () => {
    await fetch('/api/auth/logout', { method: 'POST' });
    window.location.href = '/login';
  }, []);


  const submitCommand = useCallback(async (submission: DashboardCommandSubmission) => {
    const request = Object.freeze({
      ...submission,
      schemaVersion: 1 as const,
      commandId: createCommandId(),
    });

    setSubmittingKind(submission.kind);
    setCommandFeedback(null);
    try {
      const result = await fetchJson<{ command: DashboardCommandRecord }>('/api/commands', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      });
      if (result.command.request.commandId !== request.commandId) {
        throw new Error('command_id_mismatch');
      }

      const nextOverview = await fetchJson<DashboardOverviewData>('/api/overview');
      reconcileOverview(nextOverview);
      const command = nextOverview.canonical.commands.find(
        (candidate) => candidate.request.commandId === request.commandId,
      );
      if (!command) throw new Error('command_reconciliation_failed');

      const unsuccessful = command.status === 'rejected'
        || command.status === 'delivery_blocked'
        || command.status === 'intervention_required'
        || command.status === 'superseded';
      setCommandFeedback({
        tone: command.status === 'applied' ? 'success' : unsuccessful ? 'error' : 'pending',
        kind: command.request.kind,
        status: command.status,
      });
    } catch (err) {
      setCommandFeedback({
        tone: 'error',
        code: (err as Error).message || 'command_failed',
      });
    } finally {
      setSubmittingKind(null);
    }
  }, [reconcileOverview]);

  useEffect(() => {
    selectedTaskIdRef.current = selectedTaskId;
  }, [selectedTaskId]);

  useEffect(() => {
    if (!selectedTaskId) {
      panelLoadTokenRef.current += 1;
      setTaskDetail(null);
      setConversation(null);
      return;
    }

    setTaskDetail(null);
    setConversation(null);

    void loadTaskPanels(selectedTaskId).catch((err) => {
      setError({ source: 'error.taskLoadFailed', code: (err as Error).message || null });
    });
  }, [loadTaskPanels, selectedTaskId]);

  useEffect(() => {
    let disposed = false;
    let restartTimer: ReturnType<typeof setTimeout> | null = null;

    const reportStreamError = (code: string) => {
      setError({ source: 'error.stream', code });
    };

    const applyOverview = (nextOverview: DashboardOverviewData) => {
      overviewRef.current = nextOverview;
      setOverview(nextOverview);
    };

    const startStream = () => {
      if (disposed) return;
      setSseStatus('connecting');
      const source = new EventSource('/api/stream');
      sourceRef.current = source;
      let canonicalQueue = Promise.resolve();

      const restartFromSnapshot = (message: string) => {
        if (disposed || sourceRef.current !== source) return;
        source.close();
        sourceRef.current = null;
        snapshotAppliedRef.current = false;
        lastEventIdRef.current = null;
        setSseStatus('disconnected');
        reportStreamError(message);
        restartTimer = setTimeout(() => {
          restartTimer = null;
          startStream();
        }, 250);
      };

      source.onopen = () => {
        if (sourceRef.current === source) setSseStatus('connected');
      };

      source.addEventListener('snapshot_catchup', (event) => {
        try {
          const payload = JSON.parse(event.data) as DashboardSnapshotCatchup;
          if (
            !isEventId(event.lastEventId)
            || event.lastEventId !== payload.highWatermarkEventId
            || !isEventId(payload.highWatermarkEventId)
            || payload.canonical.highWatermarkEventId !== payload.highWatermarkEventId
          ) {
            throw new Error('invalid_snapshot_event_id');
          }
          if (
            lastEventIdRef.current
            && compareEventIds(payload.highWatermarkEventId, lastEventIdRef.current) < 0
          ) {
            return;
          }

          applyOverview({
            ...overviewRef.current,
            canonical: payload.canonical,
          });
          snapshotAppliedRef.current = true;
          lastEventIdRef.current = payload.highWatermarkEventId;
          setError(null);
        } catch (err) {
          restartFromSnapshot((err as Error).message || 'snapshot_catchup_failed');
        }
      });

      source.addEventListener('canonical_event', (event) => {
        const eventData = event.data;
        const envelopeEventId = event.lastEventId;
        canonicalQueue = canonicalQueue
          .then(async () => {
            if (sourceRef.current !== source) return;
            const payload = JSON.parse(eventData) as DashboardResolvedEvent;
            if (
              !isEventId(envelopeEventId)
              || envelopeEventId !== payload.eventId
              || !isEventId(payload.eventId)
              || (payload.kind !== 'event' && payload.kind !== 'event_hole')
            ) {
              throw new Error('invalid_canonical_event_id');
            }
            const cursor = lastEventIdRef.current;
            if (!snapshotAppliedRef.current || !cursor) {
              throw new Error('snapshot_catchup_required');
            }

            const ordering = compareEventIds(payload.eventId, cursor);
            if (ordering <= 0) return;
            if (payload.eventId !== nextEventId(cursor)) {
              throw new Error('canonical_event_gap');
            }

            if (payload.kind === 'event_hole') {
              const currentOverview = overviewRef.current;
              if (currentOverview.canonical.highWatermarkEventId !== cursor) {
                throw new Error('canonical_hole_reconciliation_failed');
              }
              applyOverview({
                ...currentOverview,
                canonical: {
                  ...currentOverview.canonical,
                  highWatermarkEventId: payload.eventId,
                },
              });
              lastEventIdRef.current = payload.eventId;
              return;
            }

            const nextOverview = await fetchJson<DashboardOverviewData>('/api/overview');
            if (sourceRef.current !== source) return;
            const reconciledCursor = lastEventIdRef.current;
            if (
              reconciledCursor
              && compareEventIds(reconciledCursor, payload.eventId) >= 0
            ) {
              return;
            }
            const highWatermark = nextOverview.canonical.highWatermarkEventId;
            if (
              !isEventId(highWatermark)
              || compareEventIds(highWatermark, payload.eventId) < 0
            ) {
              throw new Error('canonical_refresh_failed');
            }
            applyOverview(nextOverview);
            snapshotAppliedRef.current = true;
            lastEventIdRef.current = highWatermark;
          })
          .catch((err) => {
            restartFromSnapshot((err as Error).message || 'canonical_event_failed');
          });
      });

      source.addEventListener('update', (event) => {
        try {
          const payload = JSON.parse(event.data) as {
            compatibility?: { overview?: ZigrixOverviewData };
          };
          const nextCompatibility = payload.compatibility?.overview;
          if (nextCompatibility) {
            applyOverview({
              ...overviewRef.current,
              compatibility: { overview: nextCompatibility },
            });
          }
        } catch (err) {
          reportStreamError((err as Error).message || 'legacy_update_failed');
        }
      });

      source.addEventListener('event_update', (event) => {
        try {
          const payload = JSON.parse(event.data) as {
            compatibility?: {
              recentEvents?: ZigrixOverviewData['recentEvents'];
              taskHistory?: ZigrixOverviewData['taskHistory'];
              bucketCounts?: ZigrixOverviewData['bucketCounts'];
            };
          };
          const update = payload.compatibility;
          if (!update) return;
          const current = overviewRef.current;
          applyOverview({
            ...current,
            compatibility: {
              overview: {
                ...current.compatibility.overview,
                recentEvents: update.recentEvents ?? current.compatibility.overview.recentEvents,
                taskHistory: update.taskHistory ?? current.compatibility.overview.taskHistory,
                bucketCounts: update.bucketCounts ?? current.compatibility.overview.bucketCounts,
              },
            },
          });
        } catch (err) {
          reportStreamError((err as Error).message || 'legacy_event_update_failed');
        }
      });

      source.addEventListener('task_detail_update', (event) => {
        try {
          const envelope = JSON.parse(event.data) as {
            compatibility?: {
              taskId?: string;
              detail?: ZigrixTaskDetailData;
            };
          };
          const payload = envelope.compatibility;
          if (
            payload?.taskId
            && payload.taskId === selectedTaskIdRef.current
            && payload.detail
          ) {
            setTaskDetail(payload.detail);
          }
        } catch (err) {
          reportStreamError((err as Error).message || 'task_detail_update_failed');
        }
      });

      source.addEventListener('conversation_update', (event) => {
        try {
          const envelope = JSON.parse(event.data) as {
            compatibility?: {
              taskId?: string;
              sessionKeys?: string[];
              stream?: ZigrixConversationData['stream'];
              recentEvents?: ZigrixConversationData['recentEvents'];
              openclawAvailable?: boolean;
            };
          };
          const payload = envelope.compatibility;
          const selectedTask = selectedTaskIdRef.current;
          if (payload?.taskId && selectedTask && payload.taskId === selectedTask) {
            setConversation((previous) => ({
              generatedAt: new Date().toISOString(),
              taskId: payload.taskId || selectedTask,
              sessionKeys: payload.sessionKeys ?? previous?.sessionKeys ?? [],
              stream: payload.stream ?? previous?.stream ?? [],
              recentEvents: payload.recentEvents ?? previous?.recentEvents ?? [],
              sessions: previous?.sessions || [],
              openclawAvailable: payload.openclawAvailable ?? previous?.openclawAvailable ?? false,
            }));
          }
        } catch (err) {
          reportStreamError((err as Error).message || 'conversation_update_failed');
        }
      });

      source.onerror = () => {
        restartFromSnapshot('canonical_stream_disconnected');
      };
    };

    startStream();

    return () => {
      disposed = true;
      if (restartTimer) clearTimeout(restartTimer);
      sourceRef.current?.close();
      sourceRef.current = null;
    };
  }, []);

  const compatibility = overview.compatibility.overview;
  const errorCodeKey = error?.code ? `error.code.${error.code}` : null;
  const errorDescription = error
    ? (errorCodeKey && isMessageKey(errorCodeKey) ? t(errorCodeKey) : t(error.source))
    : null;
  const legacyContent = (
    <>
      <div className={styles.statusBar} role="list" aria-label={t('status.barLabel')}>
        {STATUS_ORDER.map((status) => (
          <span key={status} className={styles.statusItem} role="listitem" title={status} data-status={status}>
            {t(`status.${status}`)} ({compatibility.bucketCounts[status] || 0})
          </span>
        ))}
      </div>

      <section className={styles.layout}>
        <aside className={styles.left}>
          <TaskList tasks={tasks} selectedTaskId={selectedTaskId} onSelectTask={setSelectedTaskId} />
        </aside>

        <section className={styles.right}>
          <nav className={styles.tabs} aria-label={t('tabs.label')}>
            {RIGHT_TABS.map((tab) => (
              <button
                key={tab}
                type="button"
                className={activeTab === tab ? styles.tabActive : ''}
                aria-pressed={activeTab === tab}
                data-tab={tab}
                onClick={() => setActiveTab(tab)}
              >
                {t(`tabs.${tab}`)}
              </button>
            ))}
          </nav>

          <div className={styles.panel} data-panel={activeTab}>
            {activeTab === 'detail' && (
              <TaskDetailTab
                selectedTaskId={selectedTaskId}
                detail={selectedTaskDetail}
              />
            )}
            {activeTab === 'events' && (
              <EventLogTab
                selectedTaskId={selectedTaskId}
                events={selectedTaskEvents}
                loading={eventLogLoading}
              />
            )}
            {activeTab === 'conversation' && (
              <ConversationTab
                selectedTaskId={selectedTaskId}
                conversation={selectedConversation}
              />
            )}
          </div>
        </section>
      </section>
    </>
  );

  return (
    <main className={styles.main}>
      <header className={styles.header}>
        <div className={styles.brand}>
          <span>Zigrix</span>
          <small className={styles.brandVersion}>v{zigrixVersion}</small>
        </div>

        <div className={styles.headerRight}>
          <div className={styles.sseWrap} role="status" aria-live="polite" aria-atomic="true" data-stream-status={sseStatus}>
            <span className={`${styles.dot} ${styles[`dot_${sseStatus}`]}`} aria-hidden="true" />
            <span className={styles.srOnly}>{t('header.streamLabel')}: </span>
            <span>{t(`header.stream.${sseStatus}`)}</span>
          </div>
          <LocaleSwitcher />
          <button type="button" data-action="refresh" onClick={() => void refreshAll()} disabled={loading} aria-describedby={loading ? 'refresh-disabled-reason' : undefined}>{t('header.refresh')}</button>
          <button type="button" data-action="logout" onClick={() => void logout()}>{t('header.logout')}</button>
        </div>
        {loading ? <span id="refresh-disabled-reason" className={styles.srOnly}>{t('header.refreshing')}</span> : null}
      </header>

      {error ? (
        <p className={styles.error} role="alert" aria-live="assertive" data-error-code={error.code || undefined}>
          {errorDescription}
          {error.code ? <> <code>{error.code}</code></> : null}
        </p>
      ) : null}

      <CanonicalControlPanel
        canonical={overview.canonical}
        submittingKind={submittingKind}
        feedback={commandFeedback}
        onSubmitCommand={submitCommand}
      />

      <details className={styles.legacyDetails}>
        <summary>{t('legacy.views')} — {t('legacy.readOnly')}</summary>
        <div
          className={styles.legacyContent}
          role="region"
          aria-label={`${t('legacy.views')}: ${t('legacy.readOnly')}`}
        >
          {legacyContent}
        </div>
      </details>
    </main>
  );
}
