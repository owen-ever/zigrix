/** Real No-Adapter controls, durable receipts and SSE replay through Next.js and Chromium.
 * Run: ./node_modules/.bin/tsx tests/dashboard-controls-browser.e2e.ts
 * Every asynchronous check subscribes before the action; timers only bound failure.
 */
import assert from 'node:assert/strict';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLocalControlPlane } from '../src/orchestration/local-control-plane.js';
import { buildDefaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import { resolvePaths } from '../src/state/paths.js';
import { readCanonicalTaskPlan } from '../src/state/task-plans.js';
import { readGoalControl } from '../src/state/goal-controls.js';
import type { DashboardCommandRecord } from '../src/state/dashboard-commands.js';

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'zigrix-browser-controls-'));
const home = path.join(root, 'home');
const paths = resolvePaths(zigrixConfigSchema.parse(buildDefaultConfig(path.join(home, '.zigrix'))));
const goalId = 'browser-controls';
const taskId = 'TASK-20260906-006';
const timeout = 600_000;
const evidence: Record<string, unknown> = { platform: process.platform, architecture: process.arch, root, commands: [] };
const artifact = path.join(repository, 'artifacts', 'verification', 'dashboard-controls-browser.json');

function playwrightDirectory(): string {
  if (process.env.ZIGRIX_E2E_PLAYWRIGHT_DIR) return process.env.ZIGRIX_E2E_PLAYWRIGHT_DIR;
  const cache = path.join(os.homedir(), '.npm', '_npx');
  for (const entry of fs.readdirSync(cache)) {
    const candidate = path.join(cache, entry, 'node_modules', 'playwright');
    if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate;
  }
  throw new Error('Playwright is required; set ZIGRIX_E2E_PLAYWRIGHT_DIR');
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function startServer(port: number): Promise<ChildProcess> {
  const standalone = path.join(root, 'app', 'dashboard', '.next', 'standalone', 'dashboard');
  const child = spawn(process.execPath, [path.join(standalone, 'server.js')], {
    cwd: standalone, detached: true,
    env: { ...process.env, HOME: home, HOSTNAME: '127.0.0.1', PORT: String(port), NEXT_TELEMETRY_DISABLED: '1', ZIGRIX_LOCAL_RUNTIME_MANIFEST: '',
      ZIGRIX_CANONICAL_WORKER_ENTRYPOINT: path.join(root, 'app', 'dist', 'orchestration', 'dashboard-worker.js') }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logPath = path.join(root, 'server-' + child.pid + '.log');
  const log = fs.createWriteStream(logPath);
  child.stdout!.pipe(log); child.stderr!.pipe(log);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Next server readiness timed out: ' + logPath)), timeout);
    let output = '';
    const ready = (chunk: Buffer) => {
      output += chunk.toString();
      if (!output.includes('Ready in')) return;
      clearTimeout(timer); child.stdout!.off('data', ready); child.off('exit', exit); resolve();
    };
    const exit = (code: number | null) => { clearTimeout(timer); reject(new Error('Next server exited before readiness: ' + code)); };
    child.stdout!.on('data', ready); child.once('exit', exit);
  });
  return child;
}

async function stopServer(child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM'): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { process.kill(-child.pid!, 'SIGKILL'); reject(new Error('Next server shutdown timed out')); }, 30_000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    process.kill(-child.pid!, signal);
  });
}

// Private source copy avoids sharing .next build state with the main verification.
fs.mkdirSync(path.join(root, 'app'), { recursive: true });
fs.cpSync(path.join(repository, 'src'), path.join(root, 'app', 'src'), { recursive: true });
fs.cpSync(path.join(repository, 'rules'), path.join(root, 'app', 'rules'), { recursive: true });
fs.copyFileSync(path.join(repository, 'package.json'), path.join(root, 'app', 'package.json'));
fs.copyFileSync(path.join(repository, 'tsconfig.json'), path.join(root, 'app', 'tsconfig.json'));
fs.cpSync(path.join(repository, 'dashboard'), path.join(root, 'app', 'dashboard'), {
  recursive: true, filter: (source) => !['node_modules', '.next'].includes(path.basename(source)),
});
// Keep production tracing inside the private application root. APFS clone-copy
// avoids cross-root dependency symlinks without installing or altering packages.
fs.cpSync(fs.realpathSync(path.join(repository, 'node_modules')), path.join(root, 'app', 'node_modules'),
  { recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE });
fs.cpSync(fs.realpathSync(path.join(repository, 'dashboard', 'node_modules')), path.join(root, 'app', 'dashboard', 'node_modules'),
  { recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE });
evidence.sources = Object.fromEntries(['src/orchestration/local-control-plane.ts', 'src/orchestration/local-core-commands.ts',
  'dashboard/src/lib/canonical-control.ts', 'dashboard/src/app/api/commands/route.ts', 'dashboard/src/app/api/stream/route.ts'].map((file) =>
  [file, createHash('sha256').update(fs.readFileSync(path.join(root, 'app', file))).digest('hex')]));
const control = createLocalControlPlane({ paths });
control.createGoal(goalId, 'browser-coordinator');
control.addTask(goalId, taskId, [{ id: 'worker', title: 'worker', kind: 'implementation', owner: 'old-owner', workPackage: 'work',
  dependsOn: [], parallel: false, status: 'pending', dod: 'check', requiredTests: ['check'] }], 0);
control.createDecisionGate(goalId, taskId, 'browser-review', 1);
try {
  execFileSync(process.execPath, [path.join(root, 'app', 'node_modules', 'typescript', 'bin', 'tsc'), '-p', path.join(root, 'app', 'tsconfig.json')],
    { cwd: path.join(root, 'app'), timeout, stdio: 'inherit' });
  const buildOutput = execFileSync(process.execPath, [path.join(root, 'app', 'dashboard', 'node_modules', 'next', 'dist', 'bin', 'next'), 'build'], {
    cwd: path.join(root, 'app', 'dashboard'), env: { ...process.env, HOME: home, NEXT_TELEMETRY_DISABLED: '1', ZIGRIX_LOCAL_RUNTIME_MANIFEST: '' },
    timeout, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
  });
  fs.writeFileSync(path.join(root, 'build.log'), buildOutput);
} catch (error) {
  evidence.result = 'failed'; evidence.error = error instanceof Error ? error.stack : String(error);
  fs.mkdirSync(path.dirname(artifact), { recursive: true }); fs.writeFileSync(artifact, JSON.stringify(evidence, null, 2) + '\n');
  throw error;
}
const standalone = path.join(root, 'app', 'dashboard', '.next', 'standalone', 'dashboard');
fs.cpSync(path.join(root, 'app', 'dashboard', '.next', 'static'), path.join(standalone, '.next', 'static'), { recursive: true });
if (fs.existsSync(path.join(root, 'app', 'dashboard', 'public'))) fs.cpSync(path.join(root, 'app', 'dashboard', 'public'), path.join(standalone, 'public'), { recursive: true });
const require = createRequire(import.meta.url);
const labels = require(path.join(root, 'app', 'dashboard', 'src', 'i18n', 'messages.ts')).en;
const label = (key: string): string => { const value = labels[key]; assert.equal(typeof value, 'string', key); return value; };
const { chromium } = require(playwrightDirectory());
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ locale: 'en-US' });
context.setDefaultTimeout(timeout);
// tsx serializes named callback functions with this metadata-only esbuild helper.
await context.addInitScript('globalThis.__name = (target, value) => Object.defineProperty(target, "name", { value, configurable: true });');
const port = await freePort();
const origin = 'http://localhost:' + port;
let server: ChildProcess | null = null;
try {
  server = await startServer(port);
  const page = await context.newPage();
  await page.goto(origin, { timeout });
  await page.getByLabel(label('auth.username'), { exact: true }).fill('controls-admin');
  await page.getByLabel(label('setup.passwordMin'), { exact: true }).fill('controls-password-01');
  await page.getByLabel(label('setup.passwordConfirm'), { exact: true }).fill('controls-password-01');
  const setupResponse = page.waitForResponse((response: { url(): string; status(): number }) => response.url().endsWith('/api/auth/setup'), { timeout });
  const homeResponse = page.waitForResponse((response: { url(): string }) => new URL(response.url()).pathname === '/', { timeout });
  const hydrated = page.waitForResponse((response: { url(): string }) => new URL(response.url()).pathname === '/api/stream', { timeout });
  await page.getByRole('button', { name: label('setup.submit'), exact: true }).click();
  assert.equal((await setupResponse).status(), 200);
  assert.equal((await homeResponse).status(), 200, 'Dashboard compilation and authenticated rendering');
  assert.equal((await hydrated).status(), 200, 'the hydrated client establishes its real SSE stream');
  await page.getByRole('heading', { name: label('canonical.title'), exact: true }).waitFor();
  assert.equal(await page.locator('[data-gate-id="browser-review"]').count(), 1);
  await page.getByRole('combobox', { name: label('canonical.interventionFilter'), exact: true }).selectOption('decision_gate_open');
  assert.equal(await page.locator('[data-gate-id="browser-review"]').count(), 1);
  assert.equal(await page.locator('[data-pause-state]').getAttribute('data-pause-state'), 'running');
  assert.equal(await page.getByRole('button', { name: label('canonical.pause'), exact: true }).isDisabled(), true);

  // Subscribe to real SSE before either UI command, retaining raw event contracts.
  await page.evaluate(({ timeout }: { timeout: number }) => {
    const state = window as unknown as { controlsEvents: unknown[]; controlsStream: EventSource; controlsReady: Promise<void> };
    state.controlsEvents = [];
    state.controlsStream = new EventSource('/api/stream');
    state.controlsReady = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('SSE snapshot timed out')), timeout);
      state.controlsStream.addEventListener('snapshot_catchup', () => { clearTimeout(timer); resolve(); }, { once: true });
    });
    state.controlsStream.addEventListener('canonical_event', (event) => state.controlsEvents.push(JSON.parse((event as MessageEvent).data)));
  }, { timeout });
  await page.evaluate(() => (window as unknown as { controlsReady: Promise<void> }).controlsReady);

  const commands: DashboardCommandRecord[] = [];
  for (const kind of ['reassign_owner', 'resolve_gate'] as const) {
    if (kind === 'reassign_owner') {
      await page.getByRole('combobox', { name: label('canonical.ownerTask'), exact: true }).selectOption(taskId);
      await page.getByRole('combobox', { name: label('canonical.ownerUnit'), exact: true }).selectOption('worker');
      await page.getByLabel(label('canonical.ownerId'), { exact: true }).fill('browser-new-owner');
    } else {
      await page.getByRole('combobox', { name: label('canonical.taskTarget'), exact: true }).selectOption(taskId);
      await page.getByLabel(label('canonical.gateId'), { exact: true }).fill('browser-review');
      await page.getByLabel(label('canonical.gateNote'), { exact: true }).fill('Raw browser decision');
    }
    await page.evaluate(({ kind, timeout }: { kind: string; timeout: number }) => {
      (window as unknown as { controlsDomChange: Promise<void> }).controlsDomChange = new Promise<void>((resolve, reject) => {
        const observer = new MutationObserver(() => {
          const applied = document.querySelector(`[data-command-kind="${kind}"][data-command-status="applied"]`);
          const gateGone = kind !== 'resolve_gate' || document.querySelector('[data-gate-id="browser-review"]') === null;
          const controlsReady = document.querySelector('section[aria-labelledby="canonical-controls-title"] button[type="submit"]:not(:disabled)') !== null;
          if (applied && gateGone && controlsReady) { observer.disconnect(); clearTimeout(timer); resolve(); }
        });
        const timer = setTimeout(() => { observer.disconnect(); reject(new Error('Command DOM projection timed out')); }, timeout);
        observer.observe(document.body, { childList: true, subtree: true, attributes: true });
      });
    }, { kind, timeout });
    const responsePromise = page.waitForResponse((response: { url(): string }) => response.url().endsWith('/api/commands'), { timeout });
    const [response] = await Promise.all([responsePromise,
      page.getByRole('button', { name: label(kind === 'reassign_owner' ? 'canonical.reassignOwner' : 'canonical.resolveGate'), exact: true }).click()]);
    assert.equal(response.status(), 202);
    const command = (await response.json()).command as DashboardCommandRecord;
    evidence.lastSubmittedCommand = command;
    assert.equal(command.status, 'applied');
    assert.equal(command.targetDispatch, null);
    commands.push(command);
    await page.evaluate(({ commandId, timeout }: { commandId: string; timeout: number }) => {
      const state = window as unknown as { controlsEvents: Array<{ payload?: { command?: DashboardCommandRecord } }>; controlsStream: EventSource };
      const matches = (event: { payload?: { command?: DashboardCommandRecord } }) => event.payload?.command?.request.commandId === commandId && event.payload?.command?.status === 'applied';
      if (state.controlsEvents.some(matches)) return;
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { state.controlsStream.removeEventListener('canonical_event', listener); reject(new Error('Applied SSE event timed out')); }, timeout);
        const listener = (event: Event) => {
          if (!matches(JSON.parse((event as MessageEvent).data))) return;
          clearTimeout(timer); state.controlsStream.removeEventListener('canonical_event', listener); resolve();
        };
        state.controlsStream.addEventListener('canonical_event', listener);
      });
    }, { commandId: command.request.commandId, timeout });
    await page.evaluate(() => (window as unknown as { controlsDomChange: Promise<void> }).controlsDomChange);
  }
  assert.equal(readCanonicalTaskPlan(paths, goalId, taskId)?.executionUnits[0].owner, 'browser-new-owner');
  assert.equal(readGoalControl(paths, goalId)?.gates[0].resolution, 'approved');
  assert.equal(await page.locator('[data-gate-id="browser-review"]').count(), 0);
  assert.deepEqual(control.inspect(goalId).goal.approvals, []);
  assert.deepEqual(control.inspect(goalId).attempts, []);
  evidence.commands = commands;
  evidence.events = await page.evaluate(() => (window as unknown as { controlsEvents: unknown[] }).controlsEvents);
  await page.evaluate(() => (window as unknown as { controlsStream: EventSource }).controlsStream.close());
  // Crash the server with its live SSE clients, rather than asking graceful
  // shutdown to wait forever for intentional long-lived subscriptions.
  await stopServer(server, 'SIGKILL');
  server = await startServer(port);
  const duplicate = await context.request.post(origin + '/api/commands', { data: commands[1].request });
  assert.equal(duplicate.status(), 202);
  assert.deepEqual((await duplicate.json()).command, commands[1]);
  const stale = await context.request.post(origin + '/api/commands', { data: { ...commands[1].request, commandId: randomUUID() } });
  assert.equal(stale.status(), 409);
  const changed = await context.request.post(origin + '/api/commands', { data: { ...commands[1].request, payload: { ...commands[1].request.payload as object, resolution: 'rejected' } } });
  assert.equal(changed.status(), 409);
  // Reconnect with the exact durable cursor from before the second command.
  const replay = await page.evaluate(async ({ cursor, commandId, timeout }: { cursor: string; commandId: string; timeout: number }) => {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(new Error('SSE durable replay timed out')), timeout);
    try {
      const response = await fetch('/api/stream', { headers: { 'Last-Event-ID': cursor }, signal: abort.signal });
      if (!response.ok) throw new Error('SSE replay HTTP ' + response.status);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let pending = '';
      for (;;) {
        const part = await reader.read();
        if (part.done) throw new Error('SSE ended before applied replay');
        pending += decoder.decode(part.value, { stream: true });
        const frames = pending.split('\n\n'); pending = frames.pop()!;
        for (const frame of frames) {
          if (!frame.includes('event: canonical_event')) continue;
          const event = JSON.parse(frame.split('\n').find((line) => line.startsWith('data: '))!.slice(6));
          if (event.payload?.command?.request.commandId === commandId && event.payload.command.status === 'applied') return event;
        }
      }
    } finally { clearTimeout(timer); abort.abort(); }
  }, { cursor: commands[0].eventId, commandId: commands[1].request.commandId, timeout });
  assert.equal(replay.eventId, commands[1].eventId);
  evidence.replay = replay;
  assert.equal((await page.reload({ timeout })).status(), 200);
  for (const command of commands) assert.equal(await page.locator(`[data-command-id="${command.request.commandId}"][data-command-status="applied"]`).count(), 1);
  assert.equal(await page.locator('[data-gate-id="browser-review"]').count(), 0);
  await page.screenshot({ path: path.join(root, 'no-adapter-controls.png'), fullPage: true });
  evidence.result = 'passed';
  console.log(JSON.stringify({ result: 'passed', artifact, root }));
} catch (error) {
  evidence.result = 'failed'; evidence.error = error instanceof Error ? error.stack : String(error);
  throw error;
} finally {
  fs.mkdirSync(path.dirname(artifact), { recursive: true }); fs.writeFileSync(artifact, JSON.stringify(evidence, null, 2) + '\n');
  await context.close(); await browser.close(); if (server !== null) await stopServer(server);
}
