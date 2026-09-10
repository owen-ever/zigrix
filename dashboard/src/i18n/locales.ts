/**
 * Dashboard locale contract. Framework-free so that server components,
 * middleware, client components, and tests share one resolution rule:
 *
 *   per-browser cookie selection > browser Accept-Language KO/EN > Korean
 *
 * Only Dashboard-owned presentation is localized; CLI output, JSON keys,
 * status codes, identifiers, timestamps, and task/spec/conversation/tool
 * source text are never translated.
 */

export const SUPPORTED_LOCALES = ['ko', 'en'] as const;
export type Locale = (typeof SUPPORTED_LOCALES)[number];

export const DEFAULT_LOCALE: Locale = 'ko';
export const LOCALE_COOKIE_NAME = 'zigrix_locale';
export const LOCALE_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 365;

/** Language names are endonyms and intentionally do not change with the UI locale. */
export const LOCALE_ENDONYMS: Readonly<Record<Locale, string>> = {
  ko: '한국어',
  en: 'English',
};

export type LocaleResolution = {
  locale: Locale;
  source: 'cookie' | 'browser' | 'default';
};

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && (SUPPORTED_LOCALES as readonly string[]).includes(value);
}

/**
 * Returns the highest-quality supported language from an Accept-Language
 * header, or null when the browser expresses no KO/EN preference.
 */
export function parseAcceptLanguage(header: string | null | undefined): Locale | null {
  if (!header) return null;

  const candidates = header
    .split(',')
    .map((entry, index) => {
      const [rawTag, ...params] = entry.trim().split(';');
      const tag = rawTag.trim().toLowerCase();
      let quality = 1;
      for (const param of params) {
        const [name, value] = param.trim().split('=');
        if (name?.trim() === 'q') {
          const parsed = Number(value);
          quality = Number.isFinite(parsed) ? parsed : 0;
        }
      }
      return { tag, quality, index };
    })
    .filter((candidate) => candidate.tag.length > 0 && candidate.quality > 0)
    .sort((left, right) => right.quality - left.quality || left.index - right.index);

  for (const candidate of candidates) {
    const language = candidate.tag.split('-')[0];
    if (isLocale(language)) return language;
  }
  return null;
}

export function resolveLocale(input: {
  cookie?: string | null;
  acceptLanguage?: string | null;
}): LocaleResolution {
  if (isLocale(input.cookie)) return { locale: input.cookie, source: 'cookie' };
  const browser = parseAcceptLanguage(input.acceptLanguage);
  if (browser !== null) return { locale: browser, source: 'browser' };
  return { locale: DEFAULT_LOCALE, source: 'default' };
}

export function serializeLocaleCookie(locale: Locale): string {
  return `${LOCALE_COOKIE_NAME}=${locale}; Path=/; Max-Age=${LOCALE_COOKIE_MAX_AGE_SECONDS}; SameSite=Lax`;
}

export function readLocaleCookie(documentCookie: string): string | null {
  for (const part of documentCookie.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === LOCALE_COOKIE_NAME) return rest.join('=');
  }
  return null;
}
