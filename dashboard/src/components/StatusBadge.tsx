'use client';

import { useLocale } from '@/i18n/LocaleProvider';
import type { MessageKey } from '@/i18n/messages';
import styles from './StatusBadge.module.css';

type Props = {
  status?: string | null;
};

const STATUS_META: Record<string, { key: MessageKey; icon: string }> = {
  OPEN: { key: 'status.OPEN', icon: '🔵' },
  IN_PROGRESS: { key: 'status.IN_PROGRESS', icon: '🟠' },
  BLOCKED: { key: 'status.BLOCKED', icon: '🔴' },
  DONE_PENDING_REPORT: { key: 'status.DONE_PENDING_REPORT', icon: '🟣' },
  REPORTED: { key: 'status.REPORTED', icon: '🟢' },
};

export function StatusBadge({ status }: Props) {
  const { t } = useLocale();
  const normalized = (status || 'UNKNOWN').toUpperCase();
  const meta = STATUS_META[normalized];
  const label = meta ? t(meta.key) : status || t('status.unknown');
  return (
    <span
      className={`${styles.badge} ${(styles as Record<string, string>)[`status_${normalized}`] || styles.status_UNKNOWN}`}
      title={status || undefined}
      data-status={status || undefined}
    >
      <span aria-hidden>{meta?.icon || '⚪'}</span>
      <span>{label}</span>
    </span>
  );
}
