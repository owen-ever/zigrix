'use client';

import { useEffect, useRef } from 'react';
import type { ZigrixEventRow } from '@/types/dashboard';
import { useLocale } from '@/i18n/LocaleProvider';
import styles from './EventLogTab.module.css';

type Props = {
  selectedTaskId: string | null;
  events: ZigrixEventRow[];
  loading: boolean;
};

function asText(value: unknown) {
  return typeof value === 'string' && value.length > 0 ? value : '-';
}

export function EventLogTab({ selectedTaskId, events, loading }: Props) {
  const { t, formatTime } = useLocale();
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!listRef.current) return;
    listRef.current.scrollTop = 0;
  }, [events.length, selectedTaskId]);

  return (
    <div ref={listRef} className={styles.wrap}>
      {!selectedTaskId ? (
        <p className={styles.empty}>{t('events.selectTask')}</p>
      ) : loading ? (
        <p className={styles.empty}>{t('events.loading')}</p>
      ) : events.length === 0 ? (
        <p className={styles.empty}>{t('events.empty')}</p>
      ) : (
        <ul className={styles.list}>
          {events.map((event, idx) => {
            const name = asText(event.event ?? event.action ?? 'unknown');
            const taskId = asText(event.taskId);
            const status = asText(event.status);
            const actor = asText(event.actor ?? event.agentId);
            const targetAgent = asText(event.targetAgent);

            return (
              <li key={`${event.ts || 'no-ts'}-${name}-${idx}`} className={styles.item}>
                <span className={styles.ts} title={event.ts || undefined}>[{formatTime(event.ts)}]</span>{' '}
                <span className={styles.name}>{name}</span>{' | '}
                <span>{t('events.task')}: {taskId}</span>{' | '}
                <span>{t('events.status')}: {status}</span>{' | '}
                {name === 'worker_dispatched' ? (
                  <strong>{actor} → {targetAgent}</strong>
                ) : (
                  <span>{t('events.actor')}: {actor}</span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
