'use client';

import { useLocale } from '@/i18n/LocaleProvider';
import type { MessageKey } from '@/i18n/messages';
import styles from './ScaleBadge.module.css';

type Props = {
  scale?: string | null;
};

const SCALE_KEYS: Record<string, MessageKey> = {
  simple: 'scale.simple',
  normal: 'scale.normal',
  risky: 'scale.risky',
  large: 'scale.large',
};

export function ScaleBadge({ scale }: Props) {
  const { t } = useLocale();
  const normalized = (scale || 'unknown').toLowerCase();
  const key = SCALE_KEYS[normalized];
  const label = key ? t(key) : scale || t('scale.unknown');
  return (
    <span
      className={`${styles.badge} ${(styles as Record<string, string>)[`scale_${normalized}`] || styles.scale_unknown}`}
      title={scale ? `${t('scale.label')}: ${scale}` : undefined}
      data-scale={scale || undefined}
    >
      {label}
    </span>
  );
}
