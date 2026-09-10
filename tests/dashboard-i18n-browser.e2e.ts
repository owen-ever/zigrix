/**
 * G005 browser evidence: fixed-fixture, fixed-clock, same-session KO -> EN -> KO
 * Dashboard localization round trip against a real Next.js server and a real
 * Chromium, plus cookie > browser KO/EN > Korean resolution checks and a
 * visual-QA capture matrix (setup, login, main detail/events/conversation at
 * 375 / 768 / 1280 px in both locales).
 *
 * Not part of `npm test` (it needs a browser). Run on demand:
 *
 *   npx tsx tests/dashboard-i18n-browser.e2e.ts
 *
 * Playwright is resolved from `ZIGRIX_E2E_PLAYWRIGHT_DIR` or the local npx
 * cache; the server runs on a free port under an isolated HOME so no shared
 * runtime state is touched. Every wait is condition-based (DOM state, network
 * responses, server stdout, process exit) with bounded timeouts; there are no
 * sleeps. Setup and login are driven through the real forms.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  ZigrixConversationData,
  ZigrixTaskDetailData,
} from '../dashboard/src/types/dashboard.js';

const TIMEZONE = 'Asia/Seoul';
process.env.TZ = TIMEZONE;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DASHBOARD_DIR = path.join(ROOT, 'dashboard');
const ARTIFACT_DIR = path.join(ROOT, 'artifacts', 'verification');
const SCREENSHOT_DIR = path.join(ARTIFACT_DIR, 'g005-i18n-screenshots');

const FIXED_NOW_ISO = '2026-07-14T12:00:00.000Z';
const FIXED_NOW = Date.parse(FIXED_NOW_ISO);
const TASK_UPDATED_AT = '2026-07-14T11:57:00.000Z';
const TASK_CREATED_AT = '2026-07-14T09:00:00.000Z';
const GOAL_ID = 'goal-i18n-e2e';
const TASK_ID = 'TASK-20260714-001';
const BLOCKED_TASK_ID = 'TASK-20260714-002';
const TASK_TITLE = 'Raw fixture title';
const ADMIN = { username: 'i18n-admin', password: 'i18n-password-01' };
const HANGUL = /[ᄀ-ᇿ㄰-㆏가-힯]/;
const WAIT_MS = 120_000;
const SERVER_START_TIMEOUT_MS = 180_000;
const SERVER_STOP_TIMEOUT_MS = 15_000;
const VIEWPORT_WIDTHS = [375, 768, 1280] as const;
const VIEWPORT_HEIGHT = 900;

type Locale = 'ko' | 'en';
type Assertion = { id: string; status: 'passed' | 'failed'; evidence: string };
type Screenshot = {
  page: 'setup' | 'login' | 'main';
  state: string;
  locale: Locale;
  viewportWidth: number;
  path: string;
  width: number;
  height: number;
  bytes: number;
  sha256: string;
};

const assertions: Assertion[] = [];
const screenshots: Screenshot[] = [];

function record(id: string, evidence: string): void {
  assertions.push({ id, status: 'passed', evidence });
  console.log(`  ok ${id}: ${evidence}`);
}

// ─── Playwright discovery ─────────────────────────────────────────────────────

function discoverPlaywrightDir(): string {
  const explicit = process.env.ZIGRIX_E2E_PLAYWRIGHT_DIR;
  if (explicit) return explicit;
  const npxRoot = path.join(os.homedir(), '.npm', '_npx');
  const browsersRoot = path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright');
  const candidates: Array<{ dir: string; version: string }> = [];
  for (const entry of fs.existsSync(npxRoot) ? fs.readdirSync(npxRoot) : []) {
    const dir = path.join(npxRoot, entry, 'node_modules', 'playwright');
    const core = path.join(npxRoot, entry, 'node_modules', 'playwright-core');
    const browsersFile = path.join(core, 'browsers.json');
    if (!fs.existsSync(path.join(dir, 'package.json')) || !fs.existsSync(browsersFile)) continue;
    const browsers = JSON.parse(fs.readFileSync(browsersFile, 'utf8')) as {
      browsers: Array<{ name: string; revision: string }>;
    };
    const chromium = browsers.browsers.find((browser) => browser.name === 'chromium');
    if (!chromium || !fs.existsSync(path.join(browsersRoot, `chromium-${chromium.revision}`)))
      continue;
    const version = (
      JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { version: string }
    ).version;
    if (version.includes('-')) continue;
    candidates.push({ dir, version });
  }
  candidates.sort((left, right) =>
    right.version.localeCompare(left.version, undefined, { numeric: true }),
  );
  if (candidates.length === 0) {
    throw new Error(
      'No Playwright installation with a downloaded Chromium was found; set ZIGRIX_E2E_PLAYWRIGHT_DIR',
    );
  }
  return candidates[0].dir;
}

// ─── Fixture ──────────────────────────────────────────────────────────────────

async function writeFixture(
  home: string,
): Promise<{ baseDir: string; goalPath: string; pauseReason: string }> {
  process.env.HOME = home;
  const { loadConfig } = await import('../src/config/load.js');
  const { ensureBaseState, resolveGoalPath, resolvePaths } = await import('../src/state/paths.js');
  const { createLocalControlPlane } = await import('../src/orchestration/local-control-plane.js');

  const paths = resolvePaths(loadConfig().config);
  assert.ok(
    paths.baseDir.startsWith(home + path.sep),
    'fixture state must remain inside its isolated HOME',
  );
  ensureBaseState(paths);
  const control = createLocalControlPlane({ paths, now: () => new Date(TASK_CREATED_AT) });
  control.createGoal(GOAL_ID, 'coordinator-raw-id', '11111111-1111-4111-8111-111111111111');
  for (const [index, taskId] of [TASK_ID, BLOCKED_TASK_ID].entries()) {
    control.addTask(
      GOAL_ID,
      taskId,
      [
        {
          id: index === 0 ? 'unit-raw-1' : 'unit-raw-2',
          title: 'Raw unit title',
          kind: 'implementation',
          owner: 'backend-agent',
          workPackage: 'fixture',
          dependsOn: [],
          parallel: false,
          status: 'pending',
          dod: 'fixture display',
          requiredTests: ['fixture display'],
        },
      ],
      index,
    );
  }
  control.edge(GOAL_ID, TASK_ID, BLOCKED_TASK_ID, 2);
  control.createDecisionGate(GOAL_ID, BLOCKED_TASK_ID, 'fixture-review', 3);
  const pauseReason = control.capabilities().pause.reason;
  if (pauseReason === null)
    throw new Error('No-Adapter fixture must expose a disabled pause reason');
  const goalPath = resolveGoalPath(paths, GOAL_ID);

  // Compatibility-view fixtures do not grant canonical execution or completion.

  const events = [
    {
      ts: TASK_CREATED_AT,
      taskId: TASK_ID,
      event: 'task_created',
      status: 'OPEN',
      actor: 'orchestrator',
      title: TASK_TITLE,
      scale: 'normal',
    },
    {
      ts: TASK_UPDATED_AT,
      taskId: TASK_ID,
      event: 'worker_dispatched',
      status: 'IN_PROGRESS',
      actor: 'orchestrator',
      targetAgent: 'backend-agent',
    },
    {
      ts: TASK_CREATED_AT,
      taskId: BLOCKED_TASK_ID,
      event: 'task_created',
      status: 'OPEN',
      actor: 'orchestrator',
      scale: 'risky',
    },
    {
      ts: TASK_UPDATED_AT,
      taskId: BLOCKED_TASK_ID,
      event: 'task_blocked',
      status: 'BLOCKED',
      actor: 'orchestrator',
    },
  ];
  fs.writeFileSync(
    paths.eventsFile,
    `${events.map((event) => JSON.stringify(event)).join('\n')}\n`,
    'utf8',
  );
  fs.writeFileSync(
    paths.indexFile,
    `${JSON.stringify(
      {
        updatedAt: TASK_UPDATED_AT,
        statusBuckets: {
          OPEN: [],
          IN_PROGRESS: [TASK_ID],
          BLOCKED: [BLOCKED_TASK_ID],
          DONE_PENDING_REPORT: [],
          REPORTED: [],
        },
        activeTasks: {
          [TASK_ID]: { status: 'IN_PROGRESS', updatedAt: TASK_UPDATED_AT },
          [BLOCKED_TASK_ID]: { status: 'BLOCKED', updatedAt: TASK_UPDATED_AT },
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(paths.tasksDir, `${TASK_ID}.meta.json`),
    `${JSON.stringify(
      {
        taskId: TASK_ID,
        title: TASK_TITLE,
        scale: 'normal',
        status: 'IN_PROGRESS',
        createdAt: TASK_CREATED_AT,
        executionUnits: [
          {
            unitId: 'unit-raw-1',
            title: 'Raw unit title',
            status: 'IN_PROGRESS',
            owner: 'backend-agent',
            workPackages: [
              { name: 'wp-1', status: 'DONE' },
              { name: 'wp-2', status: 'OPEN' },
            ],
          },
        ],
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(paths.tasksDir, `${TASK_ID}.md`),
    `# ${TASK_TITLE}\n\n- Scale: normal\n- Created At: ${TASK_CREATED_AT}\n\nRaw spec body that must never be translated.\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(paths.tasksDir, `${BLOCKED_TASK_ID}.meta.json`),
    `${JSON.stringify(
      {
        taskId: BLOCKED_TASK_ID,
        scale: 'risky',
        status: 'BLOCKED',
        createdAt: TASK_CREATED_AT,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  return { baseDir: paths.baseDir, goalPath, pauseReason };
}

// ─── Server (bounded lifecycle) ───────────────────────────────────────────────

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('could not allocate a port'));
        return;
      }
      server.close(() => resolve(address.port));
    });
  });
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // already gone
    }
  }
}

function startServer(home: string, port: number): Promise<ChildProcess> {
  const nextBin = path.join(DASHBOARD_DIR, 'node_modules', 'next', 'dist', 'bin', 'next');
  const child = spawn(process.execPath, [nextBin, 'dev', '-p', String(port), '-H', '127.0.0.1'], {
    cwd: DASHBOARD_DIR,
    detached: true,
    env: {
      ...process.env,
      HOME: home,
      PORT: String(port),
      TZ: TIMEZONE,
      NEXT_TELEMETRY_DISABLED: '1',
      ZIGRIX_LOCAL_RUNTIME_MANIFEST: '',
      BROWSER: 'none',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const log: string[] = [];
  fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
  const logStream = fs.createWriteStream(path.join(ARTIFACT_DIR, 'g005-dashboard-i18n-server.log'));
  child.stdout?.pipe(logStream);
  child.stderr?.pipe(logStream);
  return new Promise((resolve, reject) => {
    let settled = false;
    const startTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killProcessGroup(child, 'SIGKILL');
      reject(
        new Error(
          `next dev did not report Ready within ${SERVER_START_TIMEOUT_MS}ms:\n${log.join('')}`,
        ),
      );
    }, SERVER_START_TIMEOUT_MS);
    const onData = (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      log.push(text);
      if (!settled && /Ready in/.test(text)) {
        settled = true;
        clearTimeout(startTimer);
        child.stdout?.off('data', onData);
        child.stderr?.off('data', onData);
        resolve(child);
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.once('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(startTimer);
      reject(new Error(`next dev exited early (${code}):\n${log.join('')}`));
    });
  });
}

function stopServer(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const forceTimer = setTimeout(() => killProcessGroup(child, 'SIGKILL'), SERVER_STOP_TIMEOUT_MS);
    const abandonTimer = setTimeout(() => resolve(), SERVER_STOP_TIMEOUT_MS * 2);
    child.once('exit', () => {
      clearTimeout(forceTimer);
      clearTimeout(abandonTimer);
      resolve();
    });
    killProcessGroup(child, 'SIGTERM');
  });
}

// ─── Browser helpers ──────────────────────────────────────────────────────────

type Response = { status(): number; url(): string; json(): Promise<unknown> };

type Page = {
  goto(url: string, options?: { timeout?: number; waitUntil?: string }): Promise<unknown>;
  reload(options?: { timeout?: number }): Promise<unknown>;
  locator(selector: string): Locator;
  getByRole(role: string, options: { name: string | RegExp; exact?: boolean }): Locator;
  waitForFunction(fn: unknown, arg?: unknown, options?: { timeout?: number }): Promise<unknown>;
  waitForResponse(
    predicate: (response: Response) => boolean,
    options?: { timeout?: number },
  ): Promise<Response>;
  waitForURL(url: string | RegExp, options?: { timeout?: number }): Promise<void>;
  evaluate<T>(fn: unknown, arg?: unknown): Promise<T>;
  route(
    url: string,
    handler: (route: {
      fulfill(options: { status: number; contentType: string; body: string }): Promise<void>;
    }) => Promise<void>,
  ): Promise<void>;
  unroute(url: string): Promise<void>;
  screenshot(options: { path?: string; fullPage: boolean }): Promise<Buffer>;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  title(): Promise<string>;
  clock: { setFixedTime(time: number): Promise<void> };
  textContent(selector: string): Promise<string | null>;
};

type Locator = {
  click(options?: { timeout?: number }): Promise<void>;
  check(options?: { timeout?: number }): Promise<void>;
  fill(value: string, options?: { timeout?: number }): Promise<void>;
  waitFor(options?: {
    state?: 'attached' | 'detached' | 'visible' | 'hidden';
    timeout?: number;
  }): Promise<void>;
  textContent(options?: { timeout?: number }): Promise<string | null>;
  getAttribute(name: string, options?: { timeout?: number }): Promise<string | null>;
  first(): Locator;
};

type BrowserContext = {
  newPage(): Promise<Page>;
  cookies(): Promise<Array<{ name: string; value: string }>>;
  clearCookies(): Promise<void>;
  addCookies(cookies: Array<{ name: string; value: string; url: string }>): Promise<void>;
  request: { post(url: string, options: { data: unknown }): Promise<{ status(): number }> };
  close(): Promise<void>;
};

type Browser = {
  newContext(options: {
    locale?: string;
    timezoneId?: string;
    extraHTTPHeaders?: Record<string, string>;
    viewport?: { width: number; height: number };
  }): Promise<BrowserContext>;
  close(): Promise<void>;
};

async function waitForText(
  page: Page,
  selector: string,
  expected: string,
  label: string,
): Promise<void> {
  try {
    await page.waitForFunction(
      ([sel, text]: [string, string]) => {
        const element = document.querySelector(sel);
        return element !== null && element.textContent === text;
      },
      [selector, expected],
      { timeout: WAIT_MS },
    );
  } catch (error) {
    const actual = await page.textContent(selector).catch(() => null);
    throw new Error(
      `${label}: expected ${JSON.stringify(expected)} at ${selector}, saw ${JSON.stringify(actual)} (${String(error)})`,
    );
  }
}

async function waitForAttribute(
  page: Page,
  selector: string,
  attribute: string,
  expected: string,
  label: string,
): Promise<void> {
  try {
    await page.waitForFunction(
      ([sel, attr, value]: [string, string, string]) =>
        document.querySelector(sel)?.getAttribute(attr) === value,
      [selector, attribute, expected],
      { timeout: WAIT_MS },
    );
  } catch (error) {
    throw new Error(`${label}: expected ${selector}[${attribute}=${expected}] (${String(error)})`);
  }
}

async function mainTextWithoutSwitcher(page: Page): Promise<string> {
  return page.evaluate<string>(() => {
    const main = document.querySelector('main');
    if (!main) return '';
    const clone = main.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('[data-locale-option]').forEach((node) => node.remove());
    return clone.textContent || '';
  });
}

// Evaluate callbacks must not declare named inner functions: tsx/esbuild would
// inject a `__name` helper that does not exist inside the browser page.
async function rawSnapshot(page: Page): Promise<Record<string, unknown>> {
  return page.evaluate<Record<string, unknown>>(() => ({
    goalIds: Array.from(
      document.querySelectorAll('[aria-labelledby="canonical-goals-title"] button > code'),
    ).map((node) => node.textContent),
    interventionReasons: Array.from(document.querySelectorAll('li[data-reason]')).map((node) =>
      node.getAttribute('data-reason'),
    ),
    interventionLifecycles: Array.from(document.querySelectorAll('li[data-reason] > span')).map(
      (node) => node.textContent,
    ),
    capabilityReasons: Array.from(
      document.querySelectorAll('[id$="-disabled-reason"][data-reason]'),
    ).map((node) => node.getAttribute('data-reason')),
    capabilityReasonCodes: Array.from(
      document.querySelectorAll('[id$="-disabled-reason"][data-reason-code]'),
    ).map((node) => node.getAttribute('data-reason-code')),
    taskCodes: Array.from(document.querySelectorAll('[class*="taskId"]')).map(
      (node) => node.textContent,
    ),
    timestamps: Array.from(document.querySelectorAll('span[title^="2026-"]')).map((node) =>
      node.getAttribute('title'),
    ),
    statusCodes: Array.from(document.querySelectorAll('[data-status]')).map((node) =>
      node.getAttribute('data-status'),
    ),
    highWatermark: document.querySelector('[class*="canonicalHeading"] code')?.textContent,
  }));
}

function pngDimensions(buffer: Buffer): { width: number; height: number } {
  assert.equal(
    buffer.subarray(0, 8).toString('hex'),
    '89504e470d0a1a0a',
    'screenshot is not a PNG',
  );
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

/** Full-page captures at every QA viewport width; the viewport is restored to desktop afterwards. */
async function captureMatrix(
  page: Page,
  shot: { page: Screenshot['page']; state: string; locale: Locale },
): Promise<void> {
  for (const width of VIEWPORT_WIDTHS) {
    await page.setViewportSize({ width, height: VIEWPORT_HEIGHT });
    const fileName = `${shot.page}-${shot.state}-${shot.locale}-${width}.png`;
    const filePath = path.join(SCREENSHOT_DIR, fileName);
    const buffer = await page.screenshot({ path: filePath, fullPage: true });
    const { width: imageWidth, height: imageHeight } = pngDimensions(buffer);
    if (imageWidth !== width) {
      // Horizontal overflow: report the widest offenders so the defect is located, not just detected.
      const offenders = await page.evaluate<string[]>(() =>
        Array.from(document.querySelectorAll('body *'))
          .map((node) => ({ node, right: node.getBoundingClientRect().right }))
          .filter(({ right }) => right > window.innerWidth + 1)
          .sort((left, right) => right.right - left.right)
          .slice(0, 8)
          .map(
            ({ node, right }) =>
              `${node.tagName.toLowerCase()}.${String((node as HTMLElement).className).slice(0, 40)} right=${Math.round(right)} text=${JSON.stringify((node.textContent || '').slice(0, 40))}`,
          ),
      );
      throw new Error(
        `${fileName}: page overflows the ${width}px viewport (scroll width ${imageWidth}); widest elements:\n${offenders.join('\n')}`,
      );
    }
    assert.ok(imageHeight >= VIEWPORT_HEIGHT, `${fileName} height`);
    screenshots.push({
      ...shot,
      viewportWidth: width,
      path: path.relative(ROOT, filePath),
      width: imageWidth,
      height: imageHeight,
      bytes: buffer.length,
      sha256: createHash('sha256').update(buffer).digest('hex'),
    });
  }
  await page.setViewportSize({ width: 1280, height: VIEWPORT_HEIGHT });
}

// ─── Scenario ─────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const messages = await import('../dashboard/src/i18n/messages');
  const format = await import('../dashboard/src/i18n/format');
  const { ko } = messages;
  const en = messages.en as Record<string, string>;
  const koText = ko as Record<string, string>;

  const playwrightDir = discoverPlaywrightDir();
  const require = createRequire(import.meta.url);
  const playwright = require(path.join(playwrightDir, 'index.js')) as {
    chromium: { launch(options: { headless: boolean }): Promise<Browser> };
  };
  console.log(`playwright: ${playwrightDir}`);

  fs.rmSync(SCREENSHOT_DIR, { recursive: true, force: true });
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'zigrix-i18n-e2e-'));
  const { baseDir, goalPath, pauseReason } = await writeFixture(home);
  console.log(`isolated HOME: ${home} (state ${baseDir})`);

  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  console.log(`starting next dev on ${baseUrl}`);
  const server = await startServer(home, port);
  let browser: Browser | null = null;
  let diagnosticsPage: Page | null = null;

  try {
    browser = await playwright.chromium.launch({ headless: true });

    // ── Same session: Korean browser, fixed clock; setup through the real form ──
    const context = await browser.newContext({
      locale: 'ko-KR',
      timezoneId: TIMEZONE,
      extraHTTPHeaders: { 'accept-language': 'ko-KR,ko;q=0.9' },
      viewport: { width: 1280, height: VIEWPORT_HEIGHT },
    });
    const page = await context.newPage();
    diagnosticsPage = page;
    await page.clock.setFixedTime(FIXED_NOW);

    await page.goto(`${baseUrl}/setup`, { timeout: WAIT_MS, waitUntil: 'load' });
    await waitForAttribute(page, 'html', 'lang', 'ko', 'setup KO lang');
    await waitForText(page, 'h1', koText['setup.title'], 'setup KO title');
    await captureMatrix(page, { page: 'setup', state: 'form', locale: 'ko' });
    await page.locator('[data-locale-option="en"]').click({ timeout: WAIT_MS });
    await waitForAttribute(page, 'html', 'lang', 'en', 'setup EN lang');
    await waitForText(page, 'h1', en['setup.title'], 'setup EN title');
    assert.equal(
      HANGUL.test(await mainTextWithoutSwitcher(page)),
      false,
      'Korean text remained on the English setup page',
    );
    await captureMatrix(page, { page: 'setup', state: 'form', locale: 'en' });
    await page.locator('[data-locale-option="ko"]').click({ timeout: WAIT_MS });
    await waitForText(page, 'h1', koText['setup.title'], 'setup back to KO');
    // Drop the switcher cookie so the main session proves browser-language resolution without a cookie.
    await context.clearCookies();
    record(
      'setup-page-both-locales',
      'The /setup page rendered Korean, switched to English in place (no Hangul left), and switched back; captured at 375/768/1280 in both locales.',
    );

    await page.locator('input[autocomplete="username"]').fill(ADMIN.username, { timeout: WAIT_MS });
    const passwordInputs = page.locator('input[type="password"]');
    await passwordInputs.first().fill(ADMIN.password, { timeout: WAIT_MS });
    await page
      .locator('input[type="password"] >> nth=1')
      .fill(ADMIN.password, { timeout: WAIT_MS });
    const setupResponse = page.waitForResponse(
      (response) => response.url().endsWith('/api/auth/setup') && response.status() !== 0,
      { timeout: WAIT_MS },
    );
    await page
      .getByRole('button', { name: koText['setup.submit'], exact: true })
      .click({ timeout: WAIT_MS });
    assert.equal((await setupResponse).status(), 200, 'setup form submission');
    await page.waitForURL(`${baseUrl}/`, { timeout: WAIT_MS });
    record(
      'setup-form-real-controls',
      'The real setup form created the administrator, auto-logged in, and navigated to the Dashboard.',
    );

    const expectLocaleShell = async (
      locale: Locale,
      catalog: Record<string, string>,
      phase: string,
    ) => {
      const c = catalog;
      await waitForAttribute(page, 'html', 'lang', locale, `${phase} html lang`);
      await waitForAttribute(
        page,
        '[data-locale-option="' + locale + '"]',
        'aria-pressed',
        'true',
        `${phase} switcher state`,
      );
      await waitForText(
        page,
        '#canonical-panel-title',
        c['canonical.title'],
        `${phase} canonical title`,
      );
      await waitForText(
        page,
        '#canonical-goals-title',
        c['canonical.goals'],
        `${phase} goals heading`,
      );
      await waitForText(
        page,
        '#canonical-interventions-title',
        c['canonical.interventions'],
        `${phase} interventions heading`,
      );
      await waitForText(
        page,
        'li[data-reason] > strong',
        c['intervention.decision_gate_open'],
        `${phase} intervention description`,
      );
      await waitForText(
        page,
        '#pause-disabled-reason',
        c['capability.runtimeNotConfigured'],
        `${phase} localized capability reason`,
      );
      await waitForAttribute(
        page,
        '#pause-disabled-reason',
        'data-reason',
        pauseReason,
        `${phase} raw capability reason`,
      );
      await waitForAttribute(
        page,
        '#pause-disabled-reason',
        'data-reason-code',
        'runtime_not_configured',
        `${phase} capability reason code`,
      );
      await waitForText(
        page,
        'header button[data-action="refresh"]',
        c['header.refresh'],
        `${phase} refresh button`,
      );
      await waitForText(
        page,
        'header button[data-action="logout"]',
        c['header.logout'],
        `${phase} logout button`,
      );
      await waitForText(
        page,
        '[data-status-filter="ALL"]',
        c['status.ALL'],
        `${phase} status filter`,
      );
      await waitForText(
        page,
        '[data-status="IN_PROGRESS"] span:last-child',
        c['status.IN_PROGRESS'],
        `${phase} status badge`,
      );
      await waitForText(page, '[data-scale="normal"]', c['scale.normal'], `${phase} scale badge`);
      await waitForText(
        page,
        `span[title="${TASK_UPDATED_AT}"]`,
        format.formatRelativeTime(locale, TASK_UPDATED_AT, FIXED_NOW),
        `${phase} relative time`,
      );
      await waitForText(page, '[data-tab="detail"]', c['tabs.detail'], `${phase} detail tab`);
      await waitForText(page, '[data-tab="events"]', c['tabs.events'], `${phase} events tab`);
      await waitForText(
        page,
        '[data-tab="conversation"]',
        c['tabs.conversation'],
        `${phase} conversation tab`,
      );
      await page.waitForFunction(
        (labels: Record<string, string>) => {
          const status = document.querySelector('[data-stream-status]');
          const state = status?.getAttribute('data-stream-status') || '';
          return (
            status !== null &&
            status.querySelector('span:last-child')?.textContent === labels[state]
          );
        },
        {
          connected: c['header.stream.connected'],
          connecting: c['header.stream.connecting'],
          disconnected: c['header.stream.disconnected'],
        },
        { timeout: WAIT_MS },
      );
      const title = await page.title();
      assert.equal(title, c['app.title'], `${phase} document title`);
    };

    await page.locator('details > summary').click({ timeout: WAIT_MS });
    await page
      .locator('[data-status-filter="ALL"]')
      .waitFor({ state: 'visible', timeout: WAIT_MS });

    await expectLocaleShell('ko', koText, 'initial KO');
    const relativeKo = await page.locator(`span[title="${TASK_UPDATED_AT}"]`).first().textContent();
    assert.equal(relativeKo, '3분 전');
    const capabilityKo = await page.locator('#pause-disabled-reason').first().textContent();
    const cookiesInitial = await context.cookies();
    assert.equal(
      cookiesInitial.find((cookie) => cookie.name === 'zigrix_locale'),
      undefined,
      'no locale cookie before the first switch',
    );
    record(
      'initial-korean-render',
      `Korean browser without a locale cookie rendered html[lang=ko], title "${koText['app.title']}", Korean canonical/legacy copy, the localized disabled reason "${capabilityKo}" (raw reason kept in data-reason), and fixed-clock relative time "${relativeKo}".`,
    );

    // Subscribe to the conversation response before selecting the task; only a
    // resolved terminal conversation state (empty / OpenClaw required) is evidence.
    const conversationResponse = page.waitForResponse(
      (response) => response.url().includes(`/api/tasks/${TASK_ID}/conversation`),
      { timeout: WAIT_MS },
    );
    await page
      .getByRole('button', { name: new RegExp(TASK_ID) })
      .first()
      .click({ timeout: WAIT_MS });
    const conversationPayload = (await (await conversationResponse).json()) as {
      openclawAvailable: boolean;
      stream: unknown[];
    };
    const conversationKey = !conversationPayload.openclawAvailable
      ? 'conversation.openclawRequired'
      : conversationPayload.stream.length === 0
        ? 'conversation.empty'
        : null;
    assert.ok(
      conversationKey,
      'fixture must resolve to an empty or OpenClaw-required conversation',
    );
    const conversationNoticeSelector =
      '[data-panel="conversation"] [class*="notice"], [data-panel="conversation"] [class*="empty"]';

    await waitForText(
      page,
      '[data-panel="detail"] [class*="metaRow"] > span:first-child',
      `${koText['detail.created']}: ${format.formatRelativeTime('ko', TASK_CREATED_AT, FIXED_NOW)}`,
      'KO detail created',
    );
    await waitForText(
      page,
      '[data-panel="detail"] section:nth-of-type(1) > h4',
      koText['detail.executionUnits'],
      'KO execution units heading',
    );
    await waitForText(
      page,
      '[data-panel="detail"] [class*="unitMeta"] > span:first-child',
      `${koText['detail.unitId']}: unit-raw-1`,
      'KO unit id label',
    );
    await captureMatrix(page, { page: 'main', state: 'detail', locale: 'ko' });
    await page.locator('[data-tab="events"]').click({ timeout: WAIT_MS });
    const eventTimeKo = format.formatTime('ko', TASK_UPDATED_AT);
    await waitForText(
      page,
      `[data-panel="events"] li span[title="${TASK_UPDATED_AT}"]`,
      `[${eventTimeKo}]`,
      'KO event time',
    );
    await waitForText(
      page,
      '[data-panel="events"] li span:nth-of-type(3)',
      `${koText['events.task']}: ${TASK_ID}`,
      'KO event task label',
    );
    await captureMatrix(page, { page: 'main', state: 'events', locale: 'ko' });
    await page.locator('[data-tab="conversation"]').click({ timeout: WAIT_MS });
    await waitForText(
      page,
      conversationNoticeSelector,
      koText[conversationKey],
      'KO resolved conversation state',
    );
    await captureMatrix(page, { page: 'main', state: 'conversation', locale: 'ko' });
    record(
      'korean-task-panels',
      `Detail, event log (time "${eventTimeKo}", raw task id), and the resolved conversation state "${koText[conversationKey]}" (from the awaited /conversation response) rendered in Korean with raw identifiers preserved; captured at 375/768/1280.`,
    );

    // Force an error onto the screen and keep it there across the switch.
    await page.route('**/api/overview', async (route) => {
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({
          error: {
            code: 'canonical_overview_unavailable',
            message: 'Canonical overview is unavailable',
          },
        }),
      });
    });
    await page
      .getByRole('button', { name: koText['header.refresh'], exact: true })
      .click({ timeout: WAIT_MS });
    await waitForAttribute(
      page,
      'main p[role="alert"]',
      'data-error-code',
      'canonical_overview_unavailable',
      'KO error alert',
    );
    await waitForText(
      page,
      'main p[role="alert"]',
      `${koText['error.code.canonical_overview_unavailable']} canonical_overview_unavailable`,
      'KO error text',
    );
    record(
      'korean-error-state',
      `Refresh failure rendered "${koText['error.code.canonical_overview_unavailable']}" with the raw machine code canonical_overview_unavailable.`,
    );

    await page.locator('[data-tab="detail"]').click({ timeout: WAIT_MS });
    const rawBefore = await rawSnapshot(page);

    // ── KO -> EN in the same session ──
    await page.locator('[data-locale-option="en"]').click({ timeout: WAIT_MS });
    await expectLocaleShell('en', en, 'after KO->EN');
    await waitForText(
      page,
      'main p[role="alert"]',
      `${en['error.code.canonical_overview_unavailable']} canonical_overview_unavailable`,
      'EN error text',
    );
    await waitForText(
      page,
      '[data-panel="detail"] [class*="metaRow"] > span:first-child',
      `${en['detail.created']}: ${format.formatRelativeTime('en', TASK_CREATED_AT, FIXED_NOW)}`,
      'EN detail created',
    );
    await waitForText(
      page,
      '[data-panel="detail"] section:nth-of-type(1) > h4',
      en['detail.executionUnits'],
      'EN execution units heading',
    );
    await waitForText(
      page,
      '[data-panel="detail"] [class*="unitMeta"] > span:first-child',
      `${en['detail.unitId']}: unit-raw-1`,
      'EN unit id label',
    );
    const relativeEn = await page.locator(`span[title="${TASK_UPDATED_AT}"]`).first().textContent();
    assert.equal(relativeEn, '3 minutes ago');
    const mainEn = await mainTextWithoutSwitcher(page);
    assert.equal(
      HANGUL.test(mainEn),
      false,
      `Korean text remained after switching to English: ${mainEn.match(/[^\s]*[ᄀ-ᇿ㄰-㆏가-힯][^\s]*/g)?.join(', ')}`,
    );
    const cookiesAfterEn = await context.cookies();
    assert.equal(cookiesAfterEn.find((cookie) => cookie.name === 'zigrix_locale')?.value, 'en');
    const rawAfterEn = await rawSnapshot(page);
    assert.deepEqual(rawAfterEn, rawBefore, 'raw operational data changed across KO->EN');
    await captureMatrix(page, { page: 'main', state: 'detail', locale: 'en' });
    await page.locator('[data-tab="events"]').click({ timeout: WAIT_MS });
    const eventTimeEn = format.formatTime('en', TASK_UPDATED_AT);
    await waitForText(
      page,
      `[data-panel="events"] li span[title="${TASK_UPDATED_AT}"]`,
      `[${eventTimeEn}]`,
      'EN event time',
    );
    await waitForText(
      page,
      '[data-panel="events"] li span:nth-of-type(3)',
      `${en['events.task']}: ${TASK_ID}`,
      'EN event task label',
    );
    await captureMatrix(page, { page: 'main', state: 'events', locale: 'en' });
    await page.locator('[data-tab="conversation"]').click({ timeout: WAIT_MS });
    await waitForText(
      page,
      conversationNoticeSelector,
      en[conversationKey],
      'EN resolved conversation state',
    );
    await captureMatrix(page, { page: 'main', state: 'conversation', locale: 'en' });
    await page.locator('[data-tab="detail"]').click({ timeout: WAIT_MS });
    const capabilityEn = await page.locator('#pause-disabled-reason').first().textContent();
    record(
      'same-session-ko-to-en',
      `Clicking English switched html[lang], document title, every Dashboard-owned label, the already-displayed error, event time "${eventTimeEn}", conversation state "${en[conversationKey]}", and relative time "${relativeEn}" without a reload; no Hangul remained outside the endonym switcher; zigrix_locale=en cookie was written; captured detail/events/conversation at 375/768/1280.`,
    );
    record(
      'raw-data-invariance-en',
      `Goal id, task ids, lifecycle codes, intervention data-reason, raw server capability reasons (data-reason) and reason codes, ISO timestamps, status codes, and the high-watermark were byte-identical before and after the switch while the visible disabled reason became "${capabilityEn}": ${JSON.stringify(rawAfterEn)}`,
    );

    // Reload keeps English through the cookie even though the browser prefers Korean.
    await page.reload({ timeout: WAIT_MS });
    await waitForAttribute(page, 'html', 'lang', 'en', 'reload keeps EN');
    await waitForText(
      page,
      '#canonical-panel-title',
      en['canonical.title'],
      'reload EN canonical title',
    );
    record(
      'cookie-over-browser',
      'Reloading with the zigrix_locale=en cookie in a Korean-preferring browser server-rendered html[lang=en] and English copy.',
    );

    // ── EN -> KO in the same session ──
    await page.locator('details > summary').click({ timeout: WAIT_MS });
    await page
      .locator('[data-status-filter="ALL"]')
      .waitFor({ state: 'visible', timeout: WAIT_MS });
    const reloadConversationResponse = page.waitForResponse(
      (response) => response.url().includes(`/api/tasks/${TASK_ID}/conversation`),
      { timeout: WAIT_MS },
    );
    await page
      .getByRole('button', { name: new RegExp(TASK_ID) })
      .first()
      .click({ timeout: WAIT_MS });
    await reloadConversationResponse;
    await waitForText(
      page,
      '[data-panel="detail"] [class*="unitMeta"] > span:first-child',
      `${en['detail.unitId']}: unit-raw-1`,
      'EN unit id label after reload',
    );
    await page
      .getByRole('button', { name: en['header.refresh'], exact: true })
      .click({ timeout: WAIT_MS });
    await waitForText(
      page,
      'main p[role="alert"]',
      `${en['error.code.canonical_overview_unavailable']} canonical_overview_unavailable`,
      'EN error after reload',
    );
    await page.locator('[data-locale-option="ko"]').click({ timeout: WAIT_MS });
    await expectLocaleShell('ko', koText, 'after EN->KO');
    await waitForText(
      page,
      'main p[role="alert"]',
      `${koText['error.code.canonical_overview_unavailable']} canonical_overview_unavailable`,
      'KO error after round trip',
    );
    const relativeKoAgain = await page
      .locator(`span[title="${TASK_UPDATED_AT}"]`)
      .first()
      .textContent();
    assert.equal(relativeKoAgain, '3분 전');
    const rawAfterKo = await rawSnapshot(page);
    assert.deepEqual(rawAfterKo, rawBefore, 'raw operational data changed across EN->KO');
    const cookiesAfterKo = await context.cookies();
    assert.equal(cookiesAfterKo.find((cookie) => cookie.name === 'zigrix_locale')?.value, 'ko');
    await page.unroute('**/api/overview');
    await page
      .getByRole('button', { name: koText['header.refresh'], exact: true })
      .click({ timeout: WAIT_MS });
    await page.locator('main p[role="alert"]').waitFor({ state: 'detached', timeout: WAIT_MS });
    record(
      'same-session-en-to-ko',
      `Switching back to Korean restored html[lang=ko], Korean copy, the Korean error text, and "${relativeKoAgain}" in the same session; raw data stayed identical; the error cleared after a successful refresh.`,
    );

    // These are presentation input fixtures, not mocked runtime acknowledgements.
    // Mixed-language source must remain visible even when the UI is English.
    const rawTitle = '태스크 원문 / Raw task α';
    const rawUnit = '실행 단위 원문 / Raw unit β';
    const rawSpec = '사양 원문 / Raw specification γ';
    const rawAgent = '에이전트 원문 / Raw agent';
    const rawMessage = '대화 원문 / Raw message δ';
    const rawToolName = 'raw_tool_α';
    const rawArguments = { note: '도구 인자 / Raw argument', id: 'unit::α' };
    const rawToolResult = '도구 결과 / Raw result\n{"status":"RAW","id":"α"}';
    const originalDetail = await page.evaluate<ZigrixTaskDetailData>(async (taskId: string) => {
      const response = await fetch(`/api/tasks/${encodeURIComponent(taskId)}`);
      if (!response.ok) throw new Error('raw fixture requires a real task-detail response');
      return response.json();
    }, TASK_ID);
    const rawDetail: ZigrixTaskDetailData = {
      ...originalDetail,
      task: { ...originalDetail.task, title: rawTitle },
      spec: { ...originalDetail.spec, exists: true, preview: rawSpec },
      meta: {
        ...originalDetail.meta,
        data: {
          ...originalDetail.meta.data,
          executionUnits: [
            {
              unitId: 'unit-raw-1',
              title: rawUnit,
              status: 'IN_PROGRESS',
              owner: 'backend-agent',
              workPackages: [{ name: 'wp-1', status: 'DONE' }],
            },
          ],
        },
      },
    };
    const rawConversation: ZigrixConversationData = {
      generatedAt: FIXED_NOW_ISO,
      taskId: TASK_ID,
      sessionKeys: ['session:raw'],
      stream: [
        {
          sessionKey: 'session:raw',
          agentId: 'raw-agent',
          agentName: rawAgent,
          role: 'assistant',
          timestamp: Date.parse(TASK_UPDATED_AT),
          ts: TASK_UPDATED_AT,
          toolName: rawToolName,
          toolCallId: 'call::raw',
          isError: false,
          content: [
            { type: 'text', text: rawMessage },
            { type: 'toolCall', name: rawToolName, arguments: rawArguments },
            { type: 'toolResult', content: rawToolResult },
          ],
          raw: { preserved: '원문 / raw' },
        },
      ],
      recentEvents: [],
      sessions: [{ sessionKey: 'session:raw', ok: true, messageCount: 1, error: null }],
      openclawAvailable: true,
    };
    await page.route(`**/api/tasks/${TASK_ID}`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(rawDetail),
      });
    });
    await page.route(`**/api/tasks/${TASK_ID}/conversation`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(rawConversation),
      });
    });
    const rawDetailResponse = page.waitForResponse(
      (response) => response.url().endsWith(`/api/tasks/${TASK_ID}`),
      { timeout: WAIT_MS },
    );
    const rawConversationResponse = page.waitForResponse(
      (response) => response.url().endsWith(`/api/tasks/${TASK_ID}/conversation`),
      { timeout: WAIT_MS },
    );
    await page.getByRole('button', { name: koText['header.refresh'], exact: true }).click();
    await Promise.all([rawDetailResponse, rawConversationResponse]);
    for (const [index, locale] of (['ko', 'en', 'ko'] as const).entries()) {
      const catalog = locale === 'ko' ? koText : en;
      await page.locator(`[data-locale-option="${locale}"]`).click();
      await waitForAttribute(page, 'html', 'lang', locale, 'raw-source locale');
      await page.locator('[data-tab="detail"]').click();
      await waitForText(page, '[data-panel="detail"] h3', rawTitle, 'raw task title');
      await waitForText(
        page,
        '[data-panel="detail"] [class*="unitTop"] strong',
        rawUnit,
        'raw unit title',
      );
      await waitForText(
        page,
        '[data-panel="detail"] [class*="markdown"]',
        rawSpec,
        'raw specification',
      );
      if (index < 2) await captureMatrix(page, { page: 'main', state: 'raw-detail', locale });
      await page.locator('[data-tab="conversation"]').click();
      await page.locator('[data-panel="conversation"] input[type="checkbox"]').check();
      await waitForText(
        page,
        '[data-panel="conversation"] [class*="markdown"]',
        rawMessage,
        'raw conversation',
      );
      await waitForText(
        page,
        '[data-panel="conversation"] [class*="agent"]',
        rawAgent,
        'raw agent name',
      );
      await waitForText(
        page,
        `[data-panel="conversation"] header span[title="${TASK_UPDATED_AT}"]`,
        format.formatTime(locale, TASK_UPDATED_AT),
        'localized conversation time',
      );
      const rawParts = await page.evaluate<{
        tools: string[];
        labels: string[];
        role: string | null;
        timestamp: string | null;
      }>(() => ({
        tools: Array.from(
          document.querySelectorAll('[data-panel="conversation"] [class*="toolBox"] pre'),
        ).map((node) => node.textContent || ''),
        labels: Array.from(
          document.querySelectorAll('[data-panel="conversation"] [class*="toolName"]'),
        ).map((node) => node.textContent || ''),
        role:
          document.querySelector('[data-panel="conversation"] article header span:nth-child(2)')
            ?.textContent ?? null,
        timestamp:
          document
            .querySelector('[data-panel="conversation"] article header span[title]')
            ?.getAttribute('title') ?? null,
      }));
      assert.deepEqual(
        rawParts,
        {
          tools: [JSON.stringify(rawArguments, null, 2), rawToolResult],
          labels: [
            `${catalog['conversation.toolCall']}: ${rawToolName}`,
            `${catalog['conversation.toolResult']}: ${rawToolName}`,
          ],
          role: 'assistant',
          timestamp: TASK_UPDATED_AT,
        },
        `operational source changed in ${locale}`,
      );
      if (index < 2) await captureMatrix(page, { page: 'main', state: 'raw-conversation', locale });
    }
    record(
      'mixed-language-source-round-trip',
      'In the same session, KO -> EN -> KO preserved mixed-language task/unit titles, specification, agent/message text, exact tool arguments/results, role codes and ISO timestamps; owned tool labels and time formatting changed. No runtime acknowledgement or effect was mocked.',
    );
    await context.close();

    // ── Resolution: browser EN, no cookie; login through the real form ──
    const enBrowser = await browser.newContext({
      locale: 'en-US',
      timezoneId: TIMEZONE,
      extraHTTPHeaders: { 'accept-language': 'en-US,en;q=0.9' },
      viewport: { width: 1280, height: VIEWPORT_HEIGHT },
    });
    const enPage = await enBrowser.newPage();
    diagnosticsPage = enPage;
    await enPage.goto(`${baseUrl}/login`, { timeout: WAIT_MS, waitUntil: 'load' });
    await waitForAttribute(enPage, 'html', 'lang', 'en', 'EN browser login lang');
    await waitForText(enPage, 'h1', en['login.title'], 'EN browser login title');
    assert.equal(HANGUL.test(await mainTextWithoutSwitcher(enPage)), false);
    await captureMatrix(enPage, { page: 'login', state: 'form', locale: 'en' });
    record(
      'browser-english-default',
      'An English browser without a cookie received html[lang=en] and an English login page; captured at 375/768/1280.',
    );

    await enPage
      .locator('input[autocomplete="username"]')
      .fill(ADMIN.username, { timeout: WAIT_MS });
    await enPage.locator('input[type="password"]').fill('wrong-password-01', { timeout: WAIT_MS });
    const failedLogin = enPage.waitForResponse(
      (response) => response.url().endsWith('/api/auth/login'),
      { timeout: WAIT_MS },
    );
    await enPage
      .getByRole('button', { name: en['login.submit'], exact: true })
      .click({ timeout: WAIT_MS });
    assert.equal((await failedLogin).status(), 401, 'wrong password must be rejected');
    await waitForText(
      enPage,
      'main p[role="alert"]',
      en['auth.error.invalid_credentials'],
      'EN login error',
    );
    await enPage.locator('[data-locale-option="ko"]').click({ timeout: WAIT_MS });
    await waitForAttribute(enPage, 'html', 'lang', 'ko', 'login switched to KO');
    await waitForText(
      enPage,
      'main p[role="alert"]',
      koText['auth.error.invalid_credentials'],
      'KO login error re-rendered',
    );
    await waitForText(enPage, 'h1', koText['login.title'], 'KO login title');
    await captureMatrix(enPage, { page: 'login', state: 'error', locale: 'ko' });
    await enPage.locator('input[type="password"]').fill(ADMIN.password, { timeout: WAIT_MS });
    const successfulLogin = enPage.waitForResponse(
      (response) => response.url().endsWith('/api/auth/login'),
      { timeout: WAIT_MS },
    );
    await enPage
      .getByRole('button', { name: koText['login.submit'], exact: true })
      .click({ timeout: WAIT_MS });
    assert.equal((await successfulLogin).status(), 200, 'correct password must log in');
    await enPage.waitForURL(`${baseUrl}/`, { timeout: WAIT_MS });
    await waitForAttribute(
      enPage,
      'html',
      'lang',
      'ko',
      'Dashboard honours the ko cookie chosen on /login',
    );
    await enBrowser.close();
    record(
      'login-form-real-controls',
      `A rejected login rendered "${en['auth.error.invalid_credentials']}", re-rendered as "${koText['auth.error.invalid_credentials']}" after switching to Korean without a refetch, and the corrected login navigated to a Korean Dashboard (cookie over English browser).`,
    );

    // ── Resolution: unsupported browser language -> Korean ──
    const jaBrowser = await browser.newContext({
      locale: 'ja-JP',
      timezoneId: TIMEZONE,
      extraHTTPHeaders: { 'accept-language': 'ja-JP,ja;q=0.9' },
    });
    const jaPage = await jaBrowser.newPage();
    diagnosticsPage = jaPage;
    await jaPage.goto(`${baseUrl}/login`, { timeout: WAIT_MS, waitUntil: 'load' });
    await waitForAttribute(jaPage, 'html', 'lang', 'ko', 'JA browser login lang');
    await waitForText(jaPage, 'h1', koText['login.title'], 'JA browser login title');
    await jaBrowser.close();
    record(
      'unsupported-browser-korean-default',
      'A Japanese browser without a cookie fell back to html[lang=ko] and Korean copy.',
    );

    // ── Resolution: cookie ko beats browser en ──
    const cookieBrowser = await browser.newContext({
      locale: 'en-US',
      timezoneId: TIMEZONE,
      extraHTTPHeaders: { 'accept-language': 'en-US,en;q=0.9' },
    });
    await cookieBrowser.addCookies([{ name: 'zigrix_locale', value: 'ko', url: baseUrl }]);
    const cookiePage = await cookieBrowser.newPage();
    diagnosticsPage = cookiePage;
    await cookiePage.goto(`${baseUrl}/login`, { timeout: WAIT_MS, waitUntil: 'load' });
    await waitForAttribute(cookiePage, 'html', 'lang', 'ko', 'cookie ko lang');
    await waitForText(cookiePage, 'h1', koText['login.title'], 'cookie ko login title');
    await cookiePage.locator('[data-locale-option="en"]').click({ timeout: WAIT_MS });
    await waitForAttribute(cookiePage, 'html', 'lang', 'en', 'login switch to en');
    await waitForText(cookiePage, 'h1', en['login.title'], 'login title after switch');
    await cookieBrowser.close();
    record(
      'cookie-beats-browser-on-login',
      'A zigrix_locale=ko cookie overrode an English browser on /login, and the login page switcher flipped to English in place.',
    );

    assert.ok(fs.existsSync(goalPath));
    assert.equal(
      screenshots.length,
      VIEWPORT_WIDTHS.length * 14,
      'expected the full capture matrix',
    );
  } catch (error) {
    if (diagnosticsPage) {
      const url = await diagnosticsPage
        .evaluate<string>(() => location.href)
        .catch(() => 'unknown');
      const body = await diagnosticsPage
        .evaluate<string>(() => document.body?.innerText?.slice(0, 2000) || '')
        .catch(() => '');
      console.error(`diagnostics: url=${url}\n${body}`);
    }
    throw error;
  } finally {
    if (browser) await browser.close();
    await stopServer(server);
    fs.rmSync(home, { recursive: true, force: true });
  }

  const transcript = {
    schemaVersion: 1,
    kind: 'browser-e2e-transcript',
    surface: 'web',
    scenario:
      'G005 Dashboard KO->EN->KO localization round trip with fixed fixture and fixed clock',
    fixedClock: FIXED_NOW_ISO,
    timezone: TIMEZONE,
    isolatedHome: true,
    viewportWidths: [...VIEWPORT_WIDTHS],
    capturedSurfaces: [
      'setup/form (ko, en)',
      'login/form (en)',
      'login/error (ko)',
      'main/detail (ko, en)',
      'main/events (ko, en)',
      'main/conversation (ko, en)',
      'main/raw-detail (ko, en)',
      'main/raw-conversation (ko, en)',
    ],
    assertions,
    screenshots,
    blockers: [],
  };
  const transcriptPath = path.join(ARTIFACT_DIR, 'g005-dashboard-i18n-browser-e2e.json');
  fs.writeFileSync(transcriptPath, `${JSON.stringify(transcript, null, 2)}\n`, 'utf8');
  console.log(
    `transcript: ${path.relative(ROOT, transcriptPath)} (${screenshots.length} screenshots in ${path.relative(ROOT, SCREENSHOT_DIR)})`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
