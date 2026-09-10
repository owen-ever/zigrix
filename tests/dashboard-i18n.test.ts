import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { CanonicalControlPanel } from '@/components/CanonicalControlPanel';
import { DashboardClient } from '@/components/DashboardClient';
import { LoginForm } from '@/components/LoginForm';
import { SetupForm } from '@/components/SetupForm';
import { LocaleProvider } from '@/i18n/LocaleProvider';
import {
  createTranslator,
  formatDateTime,
  formatRelativeTime,
  formatTime,
  intlTag,
} from '@/i18n/format';
import {
  DEFAULT_LOCALE,
  LOCALE_COOKIE_NAME,
  SUPPORTED_LOCALES,
  parseAcceptLanguage,
  readLocaleCookie,
  resolveLocale,
  serializeLocaleCookie,
  type Locale,
} from '@/i18n/locales';
import { CATALOGS, en, ko, type MessageKey } from '@/i18n/messages';
import { classifyCapabilityReason, describeCapabilityReason } from '@/i18n/reasons';
import type {
  CanonicalOverviewData,
  DashboardCommandKind,
  DashboardOverviewData,
} from '@/types/dashboard';

const FIXED_NOW = Date.parse('2026-07-14T12:00:00.000Z');
const THREE_MINUTES_AGO = new Date(FIXED_NOW - 3 * 60_000).toISOString();
const HANGUL = /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/;
const PLACEHOLDER = /\{([a-zA-Z0-9_]+)\}/g;

const GOAL_ID = 'GOAL::Raw/Case-001';
const TASK_ID = 'TASK-20260714-001';
const BLOCKED_TASK_ID = 'TASK-20260714-002';
const RAW_REASON = 'DecisionGate::Security/Approval is unresolved';
const SERVER_CAPABILITY_REASON = 'capability_unsupported: no concrete consumer is registered for follow_up';
const ISSUER_SECRET_REASON = 'Dashboard Administrator issuer secret is not configured';
const CLEANUP_DETAIL = 'Tracked file remains modified';

const commandKinds: DashboardCommandKind[] = [
  'follow_up',
  'pause',
  'resume',
  'retry',
  'reassign_owner',
  'reassign_runtime',
  'resolve_gate',
];

function operationReference(operationId: string) {
  return {
    operationId,
    goalId: GOAL_ID,
    allowedOperation: 'create_goal' as const,
    actor: {
      actorKind: 'administrator' as const,
      principalId: 'Administrator::Raw/01',
      bindingGeneration: 1,
    },
    expectedGoalRevision: 0,
    ingressSeq: null,
    submittedAt: '2026-07-14T11:00:00.000Z',
  };
}

function canonicalOverview(): CanonicalOverviewData {
  const addedBy = operationReference('operation::Goal/Create-001');
  return {
    goals: [{
      schemaVersion: 1,
      kind: 'goal',
      goalId: GOAL_ID,
      revision: 3,
      status: 'open',
      taskMemberships: [
        { taskId: TASK_ID, lifecycle: 'active', requiredUnitIds: [], addedBy, addedAt: '2026-07-14T11:00:00.000Z' },
        { taskId: BLOCKED_TASK_ID, lifecycle: 'blocked', requiredUnitIds: [], addedBy, addedAt: '2026-07-14T11:00:00.000Z' },
      ],
      dagEdges: [{
        prerequisiteTaskId: TASK_ID,
        dependentTaskId: BLOCKED_TASK_ID,
        addedBy,
        addedAt: '2026-07-14T11:00:00.000Z',
      }],
      coordinatorBinding: {
        coordinatorAgentId: 'Coordinator::Raw/Case-A',
        bindingGeneration: 1,
        changedBy: addedBy,
        changedAt: '2026-07-14T11:00:00.000Z',
      },
      administratorBindingGeneration: 1,
      approvals: [],
      legacyProvenance: [],
      createdAt: '2026-07-14T11:00:00.000Z',
      updatedAt: '2026-07-14T11:00:00.000Z',
    }],
    worktrees: [{
      schemaVersion: 1,
      kind: 'worktree',
      worktreeId: 'Worktree::Repo/Main-001',
      ownership: { goalId: GOAL_ID, taskId: BLOCKED_TASK_ID, repositoryId: 'Repository::Raw/Monorepo-A', baseSha: 'a'.repeat(40) },
      worktreePath: '/tmp/Raw Path/Worktree-001',
      branchName: 'Feature/Preserve-CASE_001',
      headSha: 'b'.repeat(40),
      lifecycle: 'cleanup_blocked',
      registeredWithGit: true,
      clean: false,
      hasUnmergedChanges: false,
      durableRef: null,
      cleanupAuthorizedBy: null,
      cleanupBlock: { code: 'dirty_worktree', detail: CLEANUP_DETAIL, blockedAt: '2026-07-14T11:30:00.000Z' },
      createdAt: '2026-07-14T11:00:00.000Z',
      updatedAt: '2026-07-14T11:30:00.000Z',
    }],
    interventions: [{
      goalId: GOAL_ID,
      taskId: BLOCKED_TASK_ID,
      lifecycle: 'blocked',
      reason: RAW_REASON,
    }],
    commands: [],
    highWatermarkEventId: '42',
    capabilities: Object.fromEntries(
      commandKinds.map((kind) => [kind, {
        enabled: false,
        reason: kind === 'pause' ? ISSUER_SECRET_REASON : SERVER_CAPABILITY_REASON,
      }]),
    ) as CanonicalOverviewData['capabilities'],
  };
}

function overview(): DashboardOverviewData {
  return {
    canonical: canonicalOverview(),
    compatibility: {
      overview: {
        generatedAt: '2026-07-14T12:00:00.000Z',
        updatedAt: THREE_MINUTES_AGO,
        bucketCounts: { OPEN: 0, IN_PROGRESS: 1, BLOCKED: 1, DONE_PENDING_REPORT: 0, REPORTED: 0 },
        statusBuckets: { OPEN: [], IN_PROGRESS: [TASK_ID], BLOCKED: [BLOCKED_TASK_ID], DONE_PENDING_REPORT: [], REPORTED: [] },
        activeTasks: [
          { taskId: TASK_ID, status: 'IN_PROGRESS', updatedAt: THREE_MINUTES_AGO, scale: 'normal', title: 'Raw fixture title' },
          { taskId: BLOCKED_TASK_ID, status: 'BLOCKED', updatedAt: THREE_MINUTES_AGO, scale: 'risky', title: null },
        ],
        recentEvents: [],
        taskHistory: [],
        openclawAvailable: true,
      },
    },
  };
}

function withLocale(locale: Locale, element: ReactElement): string {
  return renderToStaticMarkup(
    createElement(LocaleProvider, { initialLocale: locale, serverNowMs: FIXED_NOW }, element),
  );
}

function renderDashboard(locale: Locale): string {
  return withLocale(locale, createElement(DashboardClient, {
    initialOverview: overview(),
    initialSelectedTaskId: null,
    initialTaskDetail: null,
    initialConversation: null,
    zigrixVersion: '0.2.2',
  }));
}

function renderPanel(locale: Locale): string {
  return withLocale(locale, createElement(CanonicalControlPanel, {
    canonical: canonicalOverview(),
    submittingKind: null,
    feedback: null,
    onSubmitCommand: vi.fn(async () => {}),
  }));
}

function placeholders(template: string): string[] {
  return [...template.matchAll(PLACEHOLDER)].map((match) => match[1]).sort();
}

describe('locale resolution: cookie > browser KO/EN > Korean', () => {
  it('declares Korean as the default locale of exactly two supported locales', () => {
    expect(SUPPORTED_LOCALES).toEqual(['ko', 'en']);
    expect(DEFAULT_LOCALE).toBe('ko');
    expect(LOCALE_COOKIE_NAME).toBe('zigrix_locale');
  });

  it('prefers the per-browser cookie selection over the browser language', () => {
    expect(resolveLocale({ cookie: 'en', acceptLanguage: 'ko-KR,ko;q=0.9' })).toEqual({ locale: 'en', source: 'cookie' });
    expect(resolveLocale({ cookie: 'ko', acceptLanguage: 'en-US,en;q=0.9' })).toEqual({ locale: 'ko', source: 'cookie' });
  });

  it('falls back to the browser KO/EN preference when the cookie is absent or invalid', () => {
    expect(resolveLocale({ cookie: null, acceptLanguage: 'en-US,en;q=0.9,ko;q=0.8' })).toEqual({ locale: 'en', source: 'browser' });
    expect(resolveLocale({ cookie: 'fr', acceptLanguage: 'en-GB' })).toEqual({ locale: 'en', source: 'browser' });
    expect(resolveLocale({ cookie: 'EN ', acceptLanguage: 'ko' })).toEqual({ locale: 'ko', source: 'browser' });
  });

  it('honours Accept-Language quality ordering and ignores unsupported languages', () => {
    expect(parseAcceptLanguage('ja,en;q=0.5,ko;q=0.8')).toBe('ko');
    expect(parseAcceptLanguage('fr-FR,fr;q=0.9')).toBeNull();
    expect(parseAcceptLanguage('*')).toBeNull();
    expect(parseAcceptLanguage('en;q=0,ko;q=0.1')).toBe('ko');
    expect(parseAcceptLanguage(undefined)).toBeNull();
  });

  it('uses Korean when neither a cookie nor a KO/EN browser preference exists', () => {
    expect(resolveLocale({ cookie: undefined, acceptLanguage: 'fr' })).toEqual({ locale: 'ko', source: 'default' });
    expect(resolveLocale({})).toEqual({ locale: 'ko', source: 'default' });
  });

  it('serializes and reads the per-browser locale cookie', () => {
    const serialized = serializeLocaleCookie('en');
    expect(serialized.startsWith('zigrix_locale=en;')).toBe(true);
    expect(serialized).toContain('Path=/');
    expect(serialized).toContain('SameSite=Lax');
    expect(readLocaleCookie('zigrix_session=abc; zigrix_locale=en; other=1')).toBe('en');
    expect(readLocaleCookie('zigrix_session=abc')).toBeNull();
  });
});

describe('catalog parity gate', () => {
  const koKeys = Object.keys(ko).sort();
  const enKeys = Object.keys(en).sort();

  it('ships identical key sets for Korean and English', () => {
    const missingInEnglish = koKeys.filter((key) => !(key in en));
    const unknownInEnglish = enKeys.filter((key) => !(key in ko));
    expect(missingInEnglish).toEqual([]);
    expect(unknownInEnglish).toEqual([]);
  });

  it('ships non-empty, placeholder-consistent, translated English values', () => {
    for (const key of koKeys as MessageKey[]) {
      const koValue = ko[key];
      const enValue = en[key];
      expect(koValue.trim(), key).not.toBe('');
      expect(enValue?.trim(), key).not.toBe('');
      expect(placeholders(enValue ?? ''), key).toEqual(placeholders(koValue));
      expect(HANGUL.test(enValue ?? ''), `${key} is not translated`).toBe(false);
      if (HANGUL.test(koValue)) expect(enValue, `${key} still equals Korean`).not.toBe(koValue);
    }
  });

  it('exposes both catalogs under their locale codes', () => {
    expect(Object.keys(CATALOGS).sort()).toEqual(['en', 'ko']);
    expect(CATALOGS.ko).toBe(ko);
    expect(CATALOGS.en).toBe(en);
  });
});

describe('translation runtime', () => {
  it('falls back to Korean at runtime when a locale catalog lacks a key', () => {
    const partial = createTranslator('en', { ko, en: {} });
    expect(partial('header.refresh')).toBe(ko['header.refresh']);
    const full = createTranslator('en');
    expect(full('header.refresh')).toBe(en['header.refresh']);
  });

  it('interpolates named placeholders without touching raw values', () => {
    const t = createTranslator('ko');
    expect(t('detail.unitFallback', { index: 7 })).toBe(ko['detail.unitFallback'].replace('{index}', '7'));
    expect(t('canonical.commandResult', { kind: 'follow_up', status: 'applied' })).toContain('follow_up');
    expect(t('canonical.commandResult', { kind: 'follow_up', status: 'applied' })).toContain('applied');
  });
});

describe('fixed-clock Intl formatting', () => {
  it('formats relative time per locale against an injected clock', () => {
    expect(formatRelativeTime('ko', THREE_MINUTES_AGO, FIXED_NOW)).toBe('3분 전');
    expect(formatRelativeTime('en', THREE_MINUTES_AGO, FIXED_NOW)).toBe('3 minutes ago');
    expect(formatRelativeTime('en', new Date(FIXED_NOW - 60_000).toISOString(), FIXED_NOW)).toBe('1 minute ago');
    expect(formatRelativeTime('ko', new Date(FIXED_NOW - 2 * 3_600_000).toISOString(), FIXED_NOW)).toBe('2시간 전');
    expect(formatRelativeTime('en', new Date(FIXED_NOW - 5 * 86_400_000).toISOString(), FIXED_NOW)).toBe('5 days ago');
    expect(formatRelativeTime('ko', new Date(FIXED_NOW - 2_000).toISOString(), FIXED_NOW)).toBe(ko['time.justNow']);
    expect(formatRelativeTime('en', new Date(FIXED_NOW - 2_000).toISOString(), FIXED_NOW)).toBe(en['time.justNow']);
  });

  it('switches to an absolute Intl date-time after thirty days and preserves unparseable raw values', () => {
    const old = new Date(FIXED_NOW - 45 * 86_400_000).toISOString();
    expect(formatRelativeTime('ko', old, FIXED_NOW)).toBe(formatDateTime('ko', old));
    expect(formatRelativeTime('en', old, FIXED_NOW)).toBe(formatDateTime('en', old));
    expect(formatDateTime('ko', old)).not.toBe(formatDateTime('en', old));
    expect(formatRelativeTime('en', 'not-a-timestamp', FIXED_NOW)).toBe('not-a-timestamp');
    expect(formatRelativeTime('en', null, FIXED_NOW)).toBe('-');
  });

  it('formats clock times with the locale Intl tag', () => {
    const iso = '2026-07-14T21:04:05.000Z';
    const expectedKo = new Intl.DateTimeFormat(intlTag('ko'), { hour: 'numeric', minute: '2-digit', second: '2-digit' }).format(new Date(iso));
    const expectedEn = new Intl.DateTimeFormat(intlTag('en'), { hour: 'numeric', minute: '2-digit', second: '2-digit' }).format(new Date(iso));
    expect(formatTime('ko', iso)).toBe(expectedKo);
    expect(formatTime('en', iso)).toBe(expectedEn);
    expect(formatTime('en', 'garbage')).toBe('garbage');
    expect(intlTag('ko')).toBe('ko-KR');
    expect(intlTag('en')).toBe('en-US');
  });
});

describe('server-rendered Dashboard shell in both locales', () => {
  const koMarkup = renderDashboard('ko');
  const enMarkup = renderDashboard('en');

  it('renders shipped Korean copy, Korean status labels, and a Korean relative time', () => {
    for (const key of [
      'header.refresh',
      'header.logout',
      'tabs.detail',
      'tabs.events',
      'tabs.conversation',
      'canonical.title',
      'legacy.views',
      'status.IN_PROGRESS',
      'status.BLOCKED',
      'taskList.untitled',
    ] as MessageKey[]) {
      expect(koMarkup, key).toContain(ko[key]);
    }
    expect(koMarkup).toContain('3분 전');
    expect(koMarkup).not.toContain(`>${en['header.refresh']}<`);
  });

  it('renders shipped English copy with no Korean characters left in Dashboard-owned text', () => {
    for (const key of [
      'header.refresh',
      'header.logout',
      'tabs.detail',
      'tabs.events',
      'tabs.conversation',
      'canonical.title',
      'legacy.views',
      'status.IN_PROGRESS',
      'status.BLOCKED',
      'taskList.untitled',
    ] as MessageKey[]) {
      expect(enMarkup, key).toContain(en[key]);
    }
    expect(enMarkup).toContain('3 minutes ago');
    expect(HANGUL.test(enMarkup.replace(/한국어/g, ''))).toBe(false);
  });

  it('keeps raw operational data byte-identical across locales', () => {
    for (const raw of [GOAL_ID, TASK_ID, BLOCKED_TASK_ID, 'Raw fixture title', 'Coordinator::Raw/Case-A', 'v0.2.2', THREE_MINUTES_AGO, SERVER_CAPABILITY_REASON]) {
      expect(koMarkup, raw).toContain(raw);
      expect(enMarkup, raw).toContain(raw);
    }
    expect((koMarkup.match(/TASK-20260714-00[12]/g) || []).length)
      .toBe((enMarkup.match(/TASK-20260714-00[12]/g) || []).length);
  });

  it('exposes a locale switcher whose language names stay in their own language', () => {
    for (const markup of [koMarkup, enMarkup]) {
      expect(markup).toContain('한국어');
      expect(markup).toContain('English');
      expect(markup).toContain('data-locale-option="ko"');
      expect(markup).toContain('data-locale-option="en"');
    }
    expect(koMarkup).toContain(`aria-label="${ko['locale.switcherLabel']}"`);
    expect(enMarkup).toContain(`aria-label="${en['locale.switcherLabel']}"`);
  });
});

describe('server-rendered canonical panel in both locales', () => {
  const koMarkup = renderPanel('ko');
  const enMarkup = renderPanel('en');

  it('localizes intervention descriptions by lifecycle while preserving the raw server reason', () => {
    expect(koMarkup).toContain(ko['intervention.blocked']);
    expect(enMarkup).toContain(en['intervention.blocked']);
    expect(koMarkup).toContain(`data-reason="${RAW_REASON}"`);
    expect(enMarkup).toContain(`data-reason="${RAW_REASON}"`);
    expect(koMarkup).not.toContain(`>${RAW_REASON}<`);
  });

  it('localizes Zigrix-owned capability reasons at render while preserving the raw diagnostic', () => {
    const koT = createTranslator('ko');
    const enT = createTranslator('en');
    expect(koMarkup).toContain(`data-reason="${SERVER_CAPABILITY_REASON}"`);
    expect(enMarkup).toContain(`data-reason="${SERVER_CAPABILITY_REASON}"`);
    expect(koMarkup).toContain(`data-reason="${ISSUER_SECRET_REASON}"`);
    expect(koMarkup).toContain(`>${koT('capability.noConsumer', { kind: 'follow_up' })}<`);
    expect(enMarkup).toContain(`>${enT('capability.noConsumer', { kind: 'follow_up' })}<`);
    expect(koMarkup).toContain(`>${ko['capability.issuerSecretMissing']}<`);
    expect(enMarkup).toContain(`>${en['capability.issuerSecretMissing']}<`);
    expect(koMarkup).not.toContain(`>${SERVER_CAPABILITY_REASON}<`);
    expect(koMarkup).not.toContain(`>${ISSUER_SECRET_REASON}<`);
    expect(enMarkup).not.toContain(`>${ISSUER_SECRET_REASON}<`);
    expect(koMarkup).toContain('data-reason-code="no_consumer"');
    expect(koMarkup).toContain('data-reason-code="issuer_secret_missing"');
  });

  it('localizes cleanup block codes while preserving the raw code and detail', () => {
    expect(koMarkup).toContain(`data-cleanup-block="dirty_worktree: ${CLEANUP_DETAIL}"`);
    expect(enMarkup).toContain(`data-cleanup-block="dirty_worktree: ${CLEANUP_DETAIL}"`);
    expect(koMarkup).toContain(ko['cleanup.dirty_worktree']);
    expect(enMarkup).toContain(en['cleanup.dirty_worktree']!);
    expect(koMarkup).not.toContain(`>${CLEANUP_DETAIL}<`);
    expect(koMarkup).toContain('>dirty_worktree<');
  });

  it('keeps machine codes raw in both locales', () => {
    for (const markup of [koMarkup, enMarkup]) {
      expect(markup).toContain('>blocked<');
      expect(markup).toContain('>active<');
      expect(markup).toContain('>open<');
      expect(markup).toContain('>42<');
    }
    expect(koMarkup).toContain(ko['canonical.goals']);
    expect(enMarkup).toContain(en['canonical.goals']);
    expect(enMarkup).toContain(en['canonical.followUp']);
    expect(koMarkup).toContain(ko['canonical.followUp']);
  });
});

describe('capability reason registry', () => {
  const koT = createTranslator('ko');
  const enT = createTranslator('en');

  it('maps every Zigrix-owned server phrase to a machine code and catalog text', () => {
    const cases: Array<[string, string, MessageKey]> = [
      ['capability_unsupported: no concrete consumer is registered for retry', 'no_consumer', 'capability.noConsumer'],
      ['capability_unsupported: no concrete consumer for resolve_gate', 'no_consumer', 'capability.noConsumer'],
      ['capability_unsupported: no independent observable-effect verifier is registered', 'no_effect_verifier', 'capability.noEffectVerifier'],
      ['capability_unsupported: server cannot issue phase ActorContext', 'no_actor_context', 'capability.noActorContext'],
      ['Dashboard Administrator issuer secret is not configured', 'issuer_secret_missing', 'capability.issuerSecretMissing'],
      ['Dashboard Administrator issuer secret must contain at least 32 bytes', 'issuer_secret_too_short', 'capability.issuerSecretTooShort'],
      ['Dashboard control is disabled', 'control_disabled', 'capability.controlDisabled'],
    ];
    for (const [raw, code, key] of cases) {
      const classified = classifyCapabilityReason(raw);
      expect(classified?.code, raw).toBe(code);
      expect(classified?.key, raw).toBe(key);
      expect(describeCapabilityReason(koT, raw), raw).toBe(koT(key, classified?.params));
      expect(describeCapabilityReason(enT, raw), raw).toBe(enT(key, classified?.params));
      expect(HANGUL.test(describeCapabilityReason(enT, raw)), raw).toBe(false);
    }
    expect(describeCapabilityReason(koT, 'capability_unsupported: no concrete consumer is registered for retry')).toContain('retry');
  });

  it('falls back to the generic code description plus raw detail, or the raw reason itself', () => {
    const unknownDetail = 'capability_unsupported: adapter lease expired';
    expect(classifyCapabilityReason(unknownDetail)?.code).toBe('capability_unsupported');
    expect(describeCapabilityReason(koT, unknownDetail)).toBe(`${ko['error.code.capability_unsupported']} (adapter lease expired)`);
    expect(describeCapabilityReason(enT, unknownDetail)).toBe(`${en['error.code.capability_unsupported']} (adapter lease expired)`);
    expect(classifyCapabilityReason('Completely unknown operator text')).toBeNull();
    expect(describeCapabilityReason(koT, 'Completely unknown operator text')).toBe('Completely unknown operator text');
  });
});

describe('server-rendered auth forms in both locales', () => {
  it('localizes login and setup copy without touching route paths', () => {
    const loginKo = withLocale('ko', createElement(LoginForm));
    const loginEn = withLocale('en', createElement(LoginForm));
    const setupKo = withLocale('ko', createElement(SetupForm));
    const setupEn = withLocale('en', createElement(SetupForm));
    expect(loginKo).toContain(ko['login.title']);
    expect(loginEn).toContain(en['login.title']);
    expect(loginEn).toContain(en['auth.username']);
    expect(setupKo).toContain(ko['setup.title']);
    expect(setupEn).toContain(en['setup.submit']);
    expect(HANGUL.test(loginEn.replace(/한국어/g, ''))).toBe(false);
    expect(HANGUL.test(setupEn.replace(/한국어/g, ''))).toBe(false);
  });
});
