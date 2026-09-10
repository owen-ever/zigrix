'use client';

import { useRelativeTime } from '@/i18n/LocaleProvider';

type Props = {
  value?: string | null;
};

/** Localized relative timestamp; the raw ISO value stays on the title attribute. */
export function RelativeTime({ value }: Props) {
  const label = useRelativeTime(value);
  return <span title={value || ''}>{label}</span>;
}
