import type { MessageParams, Translator } from './format';
import { isMessageKey, type MessageKey } from './messages';

/**
 * Client-side reason registry for Zigrix-owned disabled/capability reasons.
 *
 * Stable server reason codes select catalog text. Legacy known phrases and
 * `code: detail` prefixes remain readable without rewriting the raw diagnostic;
 * callers retain it in a `data-reason` attribute for diagnostics and automation.
 */
export type CapabilityReasonClassification = {
  code: string;
  key: MessageKey;
  params?: MessageParams;
  detail: string | null;
};

const KNOWN_REASONS: ReadonlyArray<{
  code: string;
  pattern: RegExp;
  key: MessageKey;
  params?: (match: RegExpMatchArray) => MessageParams;
}> = [
  {
    code: 'no_consumer',
    pattern: /^capability_unsupported: no concrete consumer (?:is registered )?for (\S+)$/,
    key: 'capability.noConsumer',
    params: (match) => ({ kind: match[1] }),
  },
  {
    code: 'no_effect_verifier',
    pattern: /^capability_unsupported: no independent observable-effect verifier is registered$/,
    key: 'capability.noEffectVerifier',
  },
  {
    code: 'no_actor_context',
    pattern: /^capability_unsupported: server cannot issue phase ActorContext$/,
    key: 'capability.noActorContext',
  },
  {
    code: 'issuer_secret_missing',
    pattern: /^Dashboard Administrator issuer secret is not configured$/,
    key: 'capability.issuerSecretMissing',
  },
  {
    code: 'issuer_secret_too_short',
    pattern: /^Dashboard Administrator issuer secret must contain at least 32 bytes$/,
    key: 'capability.issuerSecretTooShort',
  },
  {
    code: 'control_disabled',
    pattern: /^Dashboard control is disabled$/,
    key: 'capability.controlDisabled',
  },
];

const MACHINE_PREFIX = /^([a-z][a-z0-9_]*): (.+)$/;
const CODE_REASONS: Readonly<Record<string, MessageKey>> = {
  runtime_not_configured: 'capability.runtimeNotConfigured',
  runtime_assignment_not_configured: 'capability.runtimeAssignmentNotConfigured',
  runtime_unavailable: 'capability.runtimeUnavailable',
  capability_unsupported: 'error.code.capability_unsupported',
};

export function classifyCapabilityReason(raw: string, code?: string | null): CapabilityReasonClassification | null {
  if (code && CODE_REASONS[code]) return { code, key: CODE_REASONS[code], detail: null };
  const errorKey = `error.code.${code}`;
  if (code && isMessageKey(errorKey)) return { code, key: errorKey, detail: null };
  for (const known of KNOWN_REASONS) {
    const match = raw.match(known.pattern);
    if (match) {
      return { code: known.code, key: known.key, params: known.params?.(match), detail: null };
    }
  }
  const prefixed = raw.match(MACHINE_PREFIX);
  if (prefixed) {
    const key = `error.code.${prefixed[1]}`;
    if (isMessageKey(key)) return { code: prefixed[1], key, detail: prefixed[2] };
  }
  return null;
}

/** Localized description of a server reason; unknown reasons are shown raw. */
export function describeCapabilityReason(t: Translator, raw: string, code?: string | null): string {
  const classified = classifyCapabilityReason(raw, code);
  if (!classified) return raw;
  const text = t(classified.key, classified.params);
  return classified.detail ? `${text} (${classified.detail})` : text;
}

/** Localized description of a cleanup block code; unknown codes fall back to the raw detail. */
export function describeCleanupBlock(t: Translator, code: string, detail: string): string {
  const key = `cleanup.${code}`;
  return isMessageKey(key) ? t(key) : detail;
}
