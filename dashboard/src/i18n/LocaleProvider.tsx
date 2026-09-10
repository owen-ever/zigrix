'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';

import {
  createTranslator,
  formatDateTime,
  formatRelativeTime,
  formatTime,
  translate,
  type Translator,
} from './format';
import { DEFAULT_LOCALE, serializeLocaleCookie, type Locale } from './locales';

export type LocaleContextValue = {
  locale: Locale;
  setLocale: (next: Locale) => void;
  t: Translator;
  /** Clock captured when the server rendered this document; hydration renders against it. */
  serverNowMs: number;
  formatTime: (value: string | null | undefined) => string;
  formatDateTime: (value: string | null | undefined) => string;
};

const LocaleContext = createContext<LocaleContextValue | null>(null);

type Props = {
  initialLocale: Locale;
  serverNowMs: number;
  children: ReactNode;
};

export function LocaleProvider({ initialLocale, serverNowMs, children }: Props) {
  const [locale, setLocaleState] = useState<Locale>(initialLocale);

  const setLocale = useCallback((next: Locale) => {
    setLocaleState(next);
    document.cookie = serializeLocaleCookie(next);
  }, []);

  useEffect(() => {
    document.documentElement.lang = locale;
    document.title = translate(locale, 'app.title');
  }, [locale]);

  const value = useMemo<LocaleContextValue>(() => ({
    locale,
    setLocale,
    t: createTranslator(locale),
    serverNowMs,
    formatTime: (input) => formatTime(locale, input),
    formatDateTime: (input) => formatDateTime(locale, input),
  }), [locale, serverNowMs, setLocale]);

  return <LocaleContext.Provider value={value}>{children}</LocaleContext.Provider>;
}

function providerlessValue(): LocaleContextValue {
  const locale = DEFAULT_LOCALE;
  return {
    locale,
    setLocale: () => {},
    t: createTranslator(locale),
    serverNowMs: Date.now(),
    formatTime: (input) => formatTime(locale, input),
    formatDateTime: (input) => formatDateTime(locale, input),
  };
}

/**
 * Current locale context. Rendering outside `LocaleProvider` falls back to
 * the Korean default so that isolated component rendering never throws.
 */
export function useLocale(): LocaleContextValue {
  const value = useContext(LocaleContext);
  return value ?? providerlessValue();
}

// ─── Shared minute clock ──────────────────────────────────────────────────────
//
// Relative timestamps re-render once a minute from one shared ticker. The
// snapshot only changes on ticks, which keeps useSyncExternalStore stable, and
// the server snapshot comes from the provider so hydration never mismatches.

const CLOCK_TICK_MS = 60_000;
const clockListeners = new Set<() => void>();
let clockNowMs = 0;
let clockTimer: ReturnType<typeof setInterval> | null = null;

function subscribeClock(listener: () => void): () => void {
  clockListeners.add(listener);
  if (clockTimer === null) {
    clockTimer = setInterval(() => {
      clockNowMs = Date.now();
      clockListeners.forEach((notify) => notify());
    }, CLOCK_TICK_MS);
  }
  return () => {
    clockListeners.delete(listener);
    if (clockListeners.size === 0 && clockTimer !== null) {
      clearInterval(clockTimer);
      clockTimer = null;
    }
  };
}

function readClock(): number {
  if (clockNowMs === 0) clockNowMs = Date.now();
  return clockNowMs;
}

/** Locale-aware relative time that follows the shared minute clock. */
export function useRelativeTime(value: string | null | undefined): string {
  const { locale, serverNowMs } = useLocale();
  const nowMs = useSyncExternalStore(subscribeClock, readClock, () => serverNowMs);
  return formatRelativeTime(locale, value, nowMs);
}
