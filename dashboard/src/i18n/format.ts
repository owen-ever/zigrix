import { DEFAULT_LOCALE, type Locale } from './locales';
import { CATALOGS, ko, type MessageKey, type PartialMessageCatalog } from './messages';

export type MessageParams = Readonly<Record<string, string | number>>;
export type Translator = (key: MessageKey, params?: MessageParams) => string;
export type Catalogs = Readonly<Record<Locale, PartialMessageCatalog>>;

const INTL_TAGS: Readonly<Record<Locale, string>> = {
  ko: 'ko-KR',
  en: 'en-US',
};

const RELATIVE_JUST_NOW_SECONDS = 5;
const RELATIVE_ABSOLUTE_AFTER_DAYS = 30;

export function intlTag(locale: Locale): string {
  return INTL_TAGS[locale];
}

export function formatMessage(template: string, params?: MessageParams): string {
  if (!params) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name: string) => (
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match
  ));
}

/**
 * Looks a key up in the locale catalog and falls back to the Korean source
 * catalog at runtime. The CI parity gate makes that fallback a build failure,
 * so users never see a mixed-language screen from a shipped build.
 */
export function createTranslator(locale: Locale, catalogs: Catalogs = CATALOGS): Translator {
  const catalog = catalogs[locale];
  const fallback = catalogs[DEFAULT_LOCALE];
  return (key, params) => formatMessage(catalog[key] ?? fallback[key] ?? ko[key], params);
}

export function translate(locale: Locale, key: MessageKey, params?: MessageParams): string {
  return createTranslator(locale)(key, params);
}

const relativeFormatters = new Map<Locale, Intl.RelativeTimeFormat>();
const timeFormatters = new Map<Locale, Intl.DateTimeFormat>();
const dateTimeFormatters = new Map<Locale, Intl.DateTimeFormat>();

function relativeFormatter(locale: Locale): Intl.RelativeTimeFormat {
  let formatter = relativeFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.RelativeTimeFormat(intlTag(locale), { numeric: 'always' });
    relativeFormatters.set(locale, formatter);
  }
  return formatter;
}

function timeFormatter(locale: Locale): Intl.DateTimeFormat {
  let formatter = timeFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(intlTag(locale), {
      hour: 'numeric',
      minute: '2-digit',
      second: '2-digit',
    });
    timeFormatters.set(locale, formatter);
  }
  return formatter;
}

function dateTimeFormatter(locale: Locale): Intl.DateTimeFormat {
  let formatter = dateTimeFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(intlTag(locale), {
      dateStyle: 'medium',
      timeStyle: 'medium',
    });
    dateTimeFormatters.set(locale, formatter);
  }
  return formatter;
}

function parseTimestamp(value: string | null | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

/** Clock time only; raw unparseable input is returned unchanged. */
export function formatTime(locale: Locale, value: string | null | undefined): string {
  if (!value) return '-';
  const date = parseTimestamp(value);
  return date ? timeFormatter(locale).format(date) : value;
}

/** Full date-time; raw unparseable input is returned unchanged. */
export function formatDateTime(locale: Locale, value: string | null | undefined): string {
  if (!value) return '-';
  const date = parseTimestamp(value);
  return date ? dateTimeFormatter(locale).format(date) : value;
}

/**
 * Relative time against an explicit clock so that server rendering,
 * hydration, and fixed-clock tests all agree.
 */
export function formatRelativeTime(
  locale: Locale,
  value: string | null | undefined,
  nowMs: number,
): string {
  if (!value) return '-';
  const date = parseTimestamp(value);
  if (!date) return value;

  const diffSec = Math.floor((nowMs - date.getTime()) / 1000);
  if (diffSec < RELATIVE_JUST_NOW_SECONDS) return translate(locale, 'time.justNow');

  const formatter = relativeFormatter(locale);
  if (diffSec < 60) return formatter.format(-diffSec, 'second');

  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return formatter.format(-diffMin, 'minute');

  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return formatter.format(-diffHour, 'hour');

  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < RELATIVE_ABSOLUTE_AFTER_DAYS) return formatter.format(-diffDay, 'day');

  return dateTimeFormatter(locale).format(date);
}
