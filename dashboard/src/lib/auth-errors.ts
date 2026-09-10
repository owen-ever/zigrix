import type { Translator } from '@/i18n/format';
import { isMessageKey } from '@/i18n/messages';

/**
 * Machine error codes shared by the auth API routes and the auth forms.
 * Routes keep the legacy `error` prose for compatibility and add `code`; the
 * forms render the localized description of the code and keep the code raw.
 */
export const AUTH_ERROR_CODES = [
  'setup_required',
  'invalid_credentials',
  'rate_limited',
  'invalid_json',
  'invalid_body',
  'username_required',
  'password_required',
  'password_too_short',
  'setup_not_local',
  'setup_not_found',
  'setup_failed',
] as const;

export type AuthErrorCode = (typeof AUTH_ERROR_CODES)[number];

export function isAuthErrorCode(value: unknown): value is AuthErrorCode {
  return typeof value === 'string' && (AUTH_ERROR_CODES as readonly string[]).includes(value);
}

/** A form-level error that is re-rendered in the current locale on every render. */
export type AuthFormError =
  | { kind: 'code'; code: AuthErrorCode }
  | { kind: 'generic'; code: string | null };

export function readAuthErrorCode(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const code = (payload as { code?: unknown }).code;
  return typeof code === 'string' && code.length > 0 ? code : null;
}

export function authFormErrorFromPayload(payload: unknown): AuthFormError {
  const code = readAuthErrorCode(payload);
  return isAuthErrorCode(code) ? { kind: 'code', code } : { kind: 'generic', code };
}

export function describeAuthError(t: Translator, error: AuthFormError, fallbackKey: Parameters<Translator>[0]): string {
  if (error.kind === 'code') {
    const key = `auth.error.${error.code}`;
    if (isMessageKey(key)) return t(key);
  }
  return t(fallbackKey);
}
