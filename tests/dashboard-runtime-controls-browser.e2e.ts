/** Real host Chromium -> isolated non-root Linux Next/local-adapter/native-worker gate.
 * Run after the No-Adapter browser gate:
 * ./node_modules/.bin/tsx tests/dashboard-runtime-controls-browser.e2e.ts
 * The container is a test environment, not a product remote-runtime backend.
 */
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DashboardCommandRecord } from '../src/state/dashboard-commands.js';

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'zigrix-runtime-browser-'));
fs.chmodSync(root, 0o777);
const timeout = 600_000;
const goalId = 'runtime-browser'; const taskId = 'TASK-20260906-008';
const containerName = 'zigrix-controls-browser-' + randomUUID();
const artifact = path.join(repository, 'artifacts', 'verification', 'dashboard-runtime-controls-browser.json');
const evidence: Record<string, unknown> = { hostPlatform: process.platform, runtimePlatform: 'linux', runtimeUser: 'node', root, containerName };
const socket = net.createServer();
await new Promise<void>((resolve, reject) => { socket.once('error', reject); socket.listen(0, '127.0.0.1', resolve); });
const port = (socket.address() as net.AddressInfo).port;
await new Promise<void>((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
const origin = 'http://localhost:' + port;

// Reuse the production native fixture and Docker image; keep all worker effects real.
const bootstrap = `import fs from 'node:fs';
import {spawn,execFileSync} from 'node:child_process';
import {createLocalControlPlane} from '/work/src/orchestration/local-control-plane.ts';
import {buildDefaultConfig} from '/work/src/config/defaults.ts';
import {zigrixConfigSchema} from '/work/src/config/schema.ts';
import {resolvePaths} from '/work/src/state/paths.ts';
import {buildNativeWorker} from '/work/tests/helpers/native-worker.ts';
const root='/tmp/zigrix-browser-runtime'; const goalId=${JSON.stringify(goalId)},taskId=${JSON.stringify(taskId)};
const config=zigrixConfigSchema.parse(buildDefaultConfig(root+'/home/.zigrix'));
config.agents={registry:Object.fromEntries(['initial-owner','replacement-owner','coordinator'].map(id=>[id,{label:id,role:id==='coordinator'?'orchestrator':'backend',runtime:'local-process',enabled:true,metadata:{}}])),orchestration:{participants:['initial-owner','replacement-owner','coordinator'],excluded:[],orchestratorId:'coordinator'}};
const paths=resolvePaths(config);fs.mkdirSync(paths.baseDir,{recursive:true});fs.writeFileSync(paths.baseDir+'/zigrix.config.json',JSON.stringify(config));
fs.mkdirSync(root+'/repository',{recursive:true});fs.mkdirSync(root+'/signals',{recursive:true});
const git=(...args)=>execFileSync('/usr/bin/git',['-c','user.name=Fixture','-c','user.email=fixture@example.test',...args],{cwd:root+'/repository',encoding:'utf8'}).trim();
git('init','-b','main');fs.writeFileSync(root+'/repository/tracked.txt','fixture\\n');git('add','tracked.txt');git('commit','-m','fixture');
for(let n=1;n<=5;n++)execFileSync('/usr/bin/mkfifo',[root+'/signals/'+n+'.fifo']);
const executable=buildNativeWorker(root);
const initial=createLocalControlPlane({paths});initial.createGoal(goalId,'coordinator');
initial.addTask(goalId,taskId,[{id:'worker',title:'worker',kind:'implementation',owner:'initial-owner',workPackage:'work',dependsOn:[],parallel:false,status:'pending',dod:'check',requiredTests:['check']}],0);
const manifest={schemaVersion:1,goalId,taskId,unitId:'worker',repositories:[{path:root+'/repository',baseSha:git('rev-parse','HEAD')}],assignments:[{runtimeId:'replacement-assignment',ownerAgentId:'replacement-owner'}],command:{executable,kind:'native',args:['instruction'],env:{ZIGRIX_INSTRUCTION_FIXTURE:root+'/signals'},timeoutMs:1800000}};
fs.writeFileSync(root+'/manifest.json',JSON.stringify(manifest));
const control=createLocalControlPlane({paths,runtimeManifest:manifest,agentConfiguration:config.agents});
let watcher;let timer;const published=new Promise((resolve,reject)=>{watcher=fs.watch(root+'/signals',(_,name)=>{if(String(name)==='1.json')resolve();});timer=setTimeout(()=>reject(new Error('initial native publication timed out')),600000);});
await control.activeRuntime.start();await published;watcher.close();clearTimeout(timer);
control.createDecisionGate(goalId,taskId,'browser-review',control.inspect(goalId).goal.revision);
execFileSync(process.execPath,['/work/node_modules/typescript/bin/tsc','-p','/work/tsconfig.json'],{cwd:'/work',stdio:'inherit',timeout:600000});
execFileSync(process.execPath,['/work/dashboard/node_modules/next/dist/bin/next','build'],{cwd:'/work/dashboard',env:{...process.env,HOME:root+'/home',NEXT_TELEMETRY_DISABLED:'1',ZIGRIX_LOCAL_RUNTIME_MANIFEST:root+'/manifest.json'},stdio:'inherit',timeout:600000});
const standalone='/work/dashboard/.next/standalone/dashboard';fs.cpSync('/work/dashboard/.next/static',standalone+'/.next/static',{recursive:true});
if(fs.existsSync('/work/dashboard/public'))fs.cpSync('/work/dashboard/public',standalone+'/public',{recursive:true});
let generation=0,server,stopping=false;
const start=()=>{generation++;let output='',reported=false;server=spawn(process.execPath,[standalone+'/server.js'],{cwd:standalone,env:{...process.env,HOME:root+'/home',HOSTNAME:'0.0.0.0',PORT:${JSON.stringify(String(port))},NEXT_TELEMETRY_DISABLED:'1',ZIGRIX_CANONICAL_WORKER_ENTRYPOINT:'/work/dist/orchestration/dashboard-worker.js',ZIGRIX_LOCAL_RUNTIME_MANIFEST:root+'/manifest.json'},stdio:['ignore','pipe','pipe']});
server.stdout.on('data',chunk=>{process.stdout.write(chunk);output+=chunk.toString();if(!reported&&output.includes('Ready in')){reported=true;console.log('CONTROL_SERVER_READY '+JSON.stringify({generation,pid:server.pid}));}});server.stderr.pipe(process.stderr);
server.once('exit',()=>{if(!stopping)start();});};
process.on('SIGTERM',()=>{stopping=true;server?.kill('SIGTERM');process.exitCode=0;});start();
`;
fs.writeFileSync(path.join(root, 'bootstrap.mjs'), bootstrap);
fs.writeFileSync(path.join(root, 'contention.mjs'), `import fs from 'node:fs';
import {MutationCoordinatorError} from '/work/src/state/mutation-coordinator.ts';
// Subscribe before the real operation. Retry only typed contention after an
// actual lock transition, with the same full verification on every attempt.
export async function afterContention(paths,operation){
  let wake;const watchers=[paths.goalLocksDir,paths.locksDir].map(directory=>fs.watch(directory,()=>wake?.()));
  let timer;const expired=new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('canonical fixture lock transition timed out')),${timeout});});
  try{for(;;){const changed=new Promise(resolve=>{wake=resolve;});
    try{return operation();}catch(error){if(!(error instanceof MutationCoordinatorError)||!['goal_lock_busy','ingress_lock_busy'].includes(error.code))throw error;
      console.error('Fixture awaiting canonical lock transition',error.code);await Promise.race([changed,expired]);}
  }}finally{clearTimeout(timer);for(const watcher of watchers)watcher.close();}
}
`);
fs.writeFileSync(path.join(root, 'inspect.mjs'), `import fs from 'node:fs';
import {afterContention} from './contention.mjs';
import {createLocalControlPlane} from '/work/src/orchestration/local-control-plane.ts';
import {buildDefaultConfig} from '/work/src/config/defaults.ts';
import {zigrixConfigSchema} from '/work/src/config/schema.ts';
import {resolvePaths} from '/work/src/state/paths.ts';
import {readCanonicalTaskPlan} from '/work/src/state/task-plans.ts';
import {createLocalExecutionStore} from '/work/src/runtime/local-process-adapter.ts';
const paths=resolvePaths(zigrixConfigSchema.parse(buildDefaultConfig('/tmp/zigrix-browser-runtime/home/.zigrix')));
const config=JSON.parse(fs.readFileSync('/tmp/zigrix-browser-runtime/home/.zigrix/zigrix.config.json','utf8'));
const control=await afterContention(paths,()=>createLocalControlPlane({paths,runtimeManifest:JSON.parse(fs.readFileSync('/tmp/zigrix-browser-runtime/manifest.json','utf8')),agentConfiguration:config.agents}));
const inspected=await afterContention(paths,()=>control.inspect(${JSON.stringify(goalId)}));
const proofs=[];
for(const command of inspected.commands)proofs.push({commandId:command.request.commandId,valid:await afterContention(paths,()=>command.status==='applied'&&(command.consumerId===control.coreCommands.consumerId?control.coreCommands:control.runtimeBridge).verifyApplied(command,command.acknowledgement.effectProof))});
console.log(JSON.stringify({uid:process.getuid(),platform:process.platform,inspected,plan:readCanonicalTaskPlan(paths,${JSON.stringify(goalId)},${JSON.stringify(taskId)}),proofs,executions:createLocalExecutionStore(control.activeRuntime.adapter.getCompositionIdentity().durableStorePath).recordsForAdapter(control.activeRuntime.adapter.adapterId).map(record=>({context:record.context,handle:record.handle,cleanupConfirmed:record.cleanupConfirmed})),publications:fs.readdirSync('/tmp/zigrix-browser-runtime/signals').filter(name=>name.endsWith('.json')).sort().map(name=>JSON.parse(fs.readFileSync('/tmp/zigrix-browser-runtime/signals/'+name,'utf8')))}));
`);
fs.writeFileSync(path.join(root, 'gate.mjs'), `import fs from 'node:fs';
import {createLocalControlPlane} from '/work/src/orchestration/local-control-plane.ts';
import {resolvePaths} from '/work/src/state/paths.ts';
import {afterContention} from './contention.mjs';
import {randomUUID} from 'node:crypto';
import {zigrixConfigSchema} from '/work/src/config/schema.ts';
const config=zigrixConfigSchema.parse(JSON.parse(fs.readFileSync('/tmp/zigrix-browser-runtime/home/.zigrix/zigrix.config.json','utf8')));
const paths=resolvePaths(config);
const control=await afterContention(paths,()=>createLocalControlPlane({paths,agentConfiguration:config.agents}));
const goal=(await afterContention(paths,()=>control.inspect(${JSON.stringify(goalId)}))).goal;
if(goal.taskMemberships.find(task=>task.taskId===${JSON.stringify(taskId)})?.lifecycle!=='active')throw new Error('live gate fixture requires actual active task');
const operationId=randomUUID();
await afterContention(paths,()=>control.createDecisionGate(goal.goalId,${JSON.stringify(taskId)},'live-review',goal.revision,operationId));
`);
fs.writeFileSync(path.join(root, 'state.mjs'), `import fs from 'node:fs';
import {buildDefaultConfig} from '/work/src/config/defaults.ts';
import {zigrixConfigSchema} from '/work/src/config/schema.ts';
import {resolvePaths} from '/work/src/state/paths.ts';
import {readGoalRecord} from '/work/src/state/goals.ts';
import {readGoalControl} from '/work/src/state/goal-controls.ts';
import {listDispatchAttemptRecords} from '/work/src/state/dispatch-attempts.ts';
import {createLocalExecutionStore} from '/work/src/runtime/local-process-adapter.ts';
const paths=resolvePaths(zigrixConfigSchema.parse(buildDefaultConfig('/tmp/zigrix-browser-runtime/home/.zigrix')));
console.log(JSON.stringify({goal:readGoalRecord(paths,${JSON.stringify(goalId)}),controls:readGoalControl(paths,${JSON.stringify(goalId)}),attempts:listDispatchAttemptRecords(paths),supervisor:JSON.parse(fs.readFileSync(paths.baseDir+'/runtime-supervisor.json','utf8')),executions:createLocalExecutionStore(paths.baseDir+'/local-service/executions.jsonl').recordsForAdapter('local-process').map(record=>({context:record.context,handle:record.handle,state:record.state,cleanupConfirmed:record.cleanupConfirmed,result:record.result,rawResult:record.rawResult}))}));
`);
const image = 'zigrix-native-conformance:node24';
execFileSync('docker', ['build', '-q', '-t', image, '-f', path.join(repository, 'tests/fixtures/native-runtime.Dockerfile'), path.join(repository, 'tests/fixtures')], { timeout, stdio: ['ignore', 'pipe', 'pipe'] });
const shell = 'mkdir /work; tar -C /source --exclude=dashboard/node_modules --exclude=dashboard/.next -cf - src tests rules dashboard package.json package-lock.json tsconfig.json | tar -C /work -xf -; '
  + 'chown -R node:node /work; cd /work; '
  + 'runuser -u node -- env HOME=/home/node npm ci --ignore-scripts --no-audit --no-fund --silent; '
  + 'runuser -u node -- env HOME=/home/node npm --prefix dashboard ci --ignore-scripts --no-audit --no-fund --silent; '
  + 'exec runuser -u node -- env HOME=/scenario/home node --import /work/node_modules/tsx/dist/loader.mjs /scenario/bootstrap.mjs';
const docker = spawn('docker', ['run', '--rm', '--name', containerName, '--cpus=2', '--memory=4g', '-p', `127.0.0.1:${port}:${port}`,
  '-v', repository + ':/source:ro', '-v', root + ':/scenario', image, '/bin/sh', '-ec', shell], { stdio: ['ignore', 'pipe', 'pipe'] });
const log = fs.createWriteStream(path.join(root, 'container.log')); docker.stdout!.pipe(log); docker.stderr!.pipe(log);
const readyRecords: Array<{ generation: number; pid: number }> = [];
const readyListeners = new Set<(record: { generation: number; pid: number }) => void>();
let pendingOutput = '';
docker.stdout!.on('data', (chunk: Buffer) => {
  pendingOutput += chunk.toString(); const lines = pendingOutput.split('\n'); pendingOutput = lines.pop()!;
  for (const line of lines) if (line.startsWith('CONTROL_SERVER_READY ')) {
    const record = JSON.parse(line.slice('CONTROL_SERVER_READY '.length)); readyRecords.push(record);
    for (const listener of readyListeners) listener(record);
  }
});
function serverReady(generation: number): Promise<{ generation: number; pid: number }> {
  const existing = readyRecords.find((record) => record.generation === generation); if (existing) return Promise.resolve(existing);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { readyListeners.delete(listener); reject(new Error('Container server readiness timed out: ' + root)); }, timeout);
    const listener = (record: { generation: number; pid: number }) => { if (record.generation === generation) { clearTimeout(timer); readyListeners.delete(listener); resolve(record); } };
    readyListeners.add(listener);
    docker.once('exit', (code) => { clearTimeout(timer); readyListeners.delete(listener); reject(new Error('Runtime browser container exited: ' + code)); });
  });
}
function playwrightDirectory(): string {
  if (process.env.ZIGRIX_E2E_PLAYWRIGHT_DIR) return process.env.ZIGRIX_E2E_PLAYWRIGHT_DIR;
  const cache = path.join(os.homedir(), '.npm', '_npx');
  for (const entry of fs.readdirSync(cache)) { const candidate = path.join(cache, entry, 'node_modules/playwright'); if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate; }
  throw new Error('Playwright installation required');
}
const require = createRequire(import.meta.url);
const labels = require(path.join(repository, 'dashboard', 'src', 'i18n', 'messages.ts')).en;
const label = (key: string): string => { const value = labels[key]; assert.equal(typeof value, 'string', key); return value; };
const { chromium } = require(playwrightDirectory());
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ locale: 'en-US' }); context.setDefaultTimeout(timeout);
// Preserve names in callbacks serialized by tsx; this does not mock application behavior.
await context.addInitScript('globalThis.__name = (target, value) => Object.defineProperty(target, "name", { value, configurable: true });');
const page = await context.newPage();
const commands: DashboardCommandRecord[] = [];
try {
  const firstServer = await serverReady(1);
  await page.goto(origin, { timeout });
  await page.getByLabel(label('auth.username'), { exact: true }).fill('runtime-admin');
  await page.getByLabel(label('setup.passwordMin'), { exact: true }).fill('runtime-password-01');
  await page.getByLabel(label('setup.passwordConfirm'), { exact: true }).fill('runtime-password-01');
  const home = page.waitForResponse((response: { url(): string }) => new URL(response.url()).pathname === '/', { timeout });
  const hydrated = page.waitForResponse((response: { url(): string }) => new URL(response.url()).pathname === '/api/stream', { timeout });
  await page.getByRole('button', { name: label('setup.submit'), exact: true }).click();
  assert.equal((await home).status(), 200, 'real configured Dashboard renders');
  assert.equal((await hydrated).status(), 200, 'the hydrated runtime client establishes its real SSE stream');
  await page.getByRole('heading', { name: label('canonical.title'), exact: true }).waitFor();
  assert.equal(await page.locator('[data-gate-id="browser-review"]').count(), 1);
  await page.getByRole('combobox', { name: label('canonical.interventionFilter'), exact: true }).selectOption('decision_gate_open');
  assert.equal(await page.locator('[data-gate-id="browser-review"]').count(), 1);
  await page.getByRole('combobox', { name: label('canonical.taskTarget'), exact: true }).selectOption(taskId);
  await page.evaluate(({ timeout }: { timeout: number }) => {
    const state = window as unknown as { runtimeEvents: Array<{ eventId: string; payload?: { command?: DashboardCommandRecord } }>; runtimeStream: EventSource; runtimeReady: Promise<void> };
    state.runtimeEvents = []; state.runtimeStream = new EventSource('/api/stream');
    state.runtimeReady = new Promise<void>((resolve, reject) => { const timer = setTimeout(() => reject(new Error('runtime SSE snapshot timed out')), timeout);
      state.runtimeStream.addEventListener('snapshot_catchup', () => { clearTimeout(timer); resolve(); }, { once: true }); });
    state.runtimeStream.addEventListener('canonical_event', (event) => state.runtimeEvents.push(JSON.parse((event as MessageEvent).data)));
  }, { timeout });
  await page.evaluate(() => (window as unknown as { runtimeReady: Promise<void> }).runtimeReady);
  const waitStatus = async (commandId: string, status: string): Promise<DashboardCommandRecord> => page.evaluate(({ commandId, status, timeout }: { commandId: string; status: string; timeout: number }) => {
    const state = window as unknown as { runtimeEvents: Array<{ eventId: string; payload?: { command?: DashboardCommandRecord } }>; runtimeStream: EventSource };
    const match = (event: { eventId: string; payload?: { command?: DashboardCommandRecord } }) => {
      const record = event.payload?.command;
      return record?.request.commandId === commandId && (record.status === status
        || ['intervention_required', 'delivery_blocked', 'rejected', 'superseded'].includes(record.status));
    };
    const current = state.runtimeEvents.find(match);
    if (current?.payload?.command) {
      if (current.payload.command.status !== status) throw new Error('Runtime command failed: ' + JSON.stringify(current));
      return { ...current.payload.command, eventId: current.eventId };
    }
    return new Promise<DashboardCommandRecord>((resolve, reject) => {
      const timer = setTimeout(() => { state.runtimeStream.removeEventListener('canonical_event', listener); reject(new Error('runtime status timed out: ' + commandId + ':' + status)); }, timeout);
      const listener = (message: Event) => { const event = JSON.parse((message as MessageEvent).data); if (!match(event)) return;
        clearTimeout(timer); state.runtimeStream.removeEventListener('canonical_event', listener);
        if (event.payload.command.status !== status) reject(new Error('Runtime command failed: ' + JSON.stringify(event)));
        else resolve({ ...event.payload.command, eventId: event.eventId }); };
      state.runtimeStream.addEventListener('canonical_event', listener);
    });
  }, { commandId, status, timeout });
  const submit = async (kind: string, button: string, status = 'applied', pauseState: string | null = null): Promise<DashboardCommandRecord> => {
    await page.evaluate(({ kind, status, pauseState, timeout }: { kind: string; status: string; pauseState: string | null; timeout: number }) => {
      const prior = new Set([...document.querySelectorAll('[data-command-id]')].map((element) => element.getAttribute('data-command-id')));
      (window as unknown as { runtimeDom: Promise<string> }).runtimeDom = new Promise((resolve, reject) => {
        const observer = new MutationObserver(() => {
          const element = [...document.querySelectorAll(`[data-command-kind="${kind}"][data-command-status="${status}"]`)].find((candidate) => !prior.has(candidate.getAttribute('data-command-id')));
          const controlsReady = document.querySelector('section[aria-labelledby="canonical-controls-title"] button[type="submit"]:not(:disabled)') !== null;
          if (element && controlsReady && (pauseState === null || document.querySelector('[data-pause-state]')?.getAttribute('data-pause-state') === pauseState)) {
            observer.disconnect(); clearTimeout(timer); resolve(element.getAttribute('data-command-id')!);
          }
        });
        const timer = setTimeout(() => { observer.disconnect(); reject(new Error('runtime DOM projection timed out: ' + kind)); }, timeout);
        observer.observe(document.body, { childList: true, attributes: true, subtree: true });
      });
    }, { kind, status, pauseState, timeout });
    const controlButton = page.getByRole('button', { name: button, exact: true });
    assert.equal(await controlButton.isEnabled(), true, kind + ' control must be enabled');
    const response = page.waitForResponse((item: { url(): string }) => item.url().endsWith('/api/commands'), { timeout });
    const [received] = await Promise.all([response, controlButton.click()]);
    const body = await received.json();
    evidence.lastCommandResponse = { status: received.status(), body };
    assert.equal(received.status(), 202);
    const submitted = body.command as DashboardCommandRecord;
    evidence.lastSubmittedCommand = submitted;
    assert.equal(submitted.request.kind, kind);
    const observed = await waitStatus(submitted.request.commandId, status);
    assert.equal(await page.evaluate(() => (window as unknown as { runtimeDom: Promise<string> }).runtimeDom), submitted.request.commandId);
    if (status === 'applied') assert.ok(observed.acknowledgement?.effectProof);
    commands.push(observed); return observed;
  };
  await page.getByLabel(label('canonical.gateId'), { exact: true }).fill('browser-review');
  await page.getByLabel(label('canonical.gateNote'), { exact: true }).fill('Raw configured browser decision');
  // The HTTP snapshot is deliberately available before the fork is ready.
  // Await its actual capability projection, not a startup timing assumption.
  await page.getByRole('button', { name: label('canonical.resolveGate'), exact: true }).evaluate((button: HTMLButtonElement, timeout: number) => {
    if (!button.disabled) return;
    return new Promise<void>((resolve, reject) => {
      const observer = new MutationObserver(() => { if (!button.disabled) { clearTimeout(timer); observer.disconnect(); resolve(); } });
      const timer = setTimeout(() => { observer.disconnect(); reject(new Error('worker readiness did not enable the actual gate control')); }, timeout);
      observer.observe(button, { attributes: true, attributeFilter: ['disabled'] });
    });
  }, timeout);
  await submit('resolve_gate', label('canonical.resolveGate'));
  assert.equal(await page.locator('[data-gate-id="browser-review"]').count(), 0);
  // Local one-shot restart containment reaps the bootstrap execution instead of
  // pretending to adopt its in-memory runner. Recover through the real Retry UI.
  await submit('retry', label('canonical.retry'));
  await page.evaluate(({ timeout }: { timeout: number }) => {
    (window as unknown as { liveGateVisible: Promise<void> }).liveGateVisible = new Promise((resolve, reject) => {
      const observer = new MutationObserver(() => { if (document.querySelector('[data-gate-id="live-review"]')) { observer.disconnect(); clearTimeout(timer); resolve(); } });
      const timer = setTimeout(() => { observer.disconnect(); reject(new Error('active-task gate did not reach the Dashboard')); }, timeout);
      observer.observe(document.body, { childList: true, subtree: true });
    });
  }, { timeout });
  execFileSync('docker', ['exec', '--user', 'node', '-w', '/work', containerName, 'node', '--import', '/work/node_modules/tsx/dist/loader.mjs', '/scenario/gate.mjs'], { timeout, stdio: ['ignore', 'pipe', 'pipe'] });
  await page.evaluate(() => (window as unknown as { liveGateVisible: Promise<void> }).liveGateVisible);
  await page.getByRole('combobox', { name: label('canonical.interventionFilter'), exact: true }).selectOption('decision_gate_open');
  assert.equal(await page.locator('[data-gate-id="live-review"]').count(), 1);
  await page.getByLabel(label('canonical.gateId'), { exact: true }).fill('live-review');
  await submit('resolve_gate', label('canonical.resolveGate'));
  assert.equal(await page.locator('[data-gate-id="live-review"]').count(), 0);
  await page.getByLabel(label('canonical.followUpMessage'), { exact: true }).fill('Raw next-start instruction from Chromium');
  const followUp = await submit('follow_up', label('canonical.followUp'), 'delivered'); assert.equal(followUp.acknowledgement, null);
  await submit('pause', 'Pause Goal', 'applied', 'paused');
  await page.evaluate(({ commandId, timeout }: { commandId: string; timeout: number }) => {
    (window as unknown as { followUpProjected: Promise<void> }).followUpProjected = new Promise((resolve, reject) => {
      const observer = new MutationObserver(() => {
        if (document.querySelector(`[data-command-id="${commandId}"][data-command-status="applied"]`)) {
          clearTimeout(timer); observer.disconnect(); resolve();
        }
      });
      const timer = setTimeout(() => { observer.disconnect(); reject(new Error('consumed follow-up did not reach the actual control form projection')); }, timeout);
      observer.observe(document.body, { childList: true, attributes: true, subtree: true });
    });
  }, { commandId: followUp.request.commandId, timeout });
  await submit('resume', label('canonical.resume'), 'applied', 'running');
  const appliedFollowUp = await waitStatus(followUp.request.commandId, 'applied');
  commands[commands.findIndex((record) => record.request.commandId === followUp.request.commandId)] = appliedFollowUp;
  await page.evaluate(() => (window as unknown as { followUpProjected: Promise<void> }).followUpProjected);
  const retry = await submit('retry', label('canonical.retry'));
  await page.getByRole('combobox', { name: label('canonical.runtimeTask'), exact: true }).selectOption(taskId);
  await page.getByLabel(label('canonical.runtimeId'), { exact: true }).fill('replacement-assignment');
  const reassigned = await submit('reassign_runtime', label('canonical.reassignRuntime'));
  const restarted = serverReady(2);
  execFileSync('docker', ['exec', '--user', 'node', containerName, 'node', '-e', `process.kill(${firstServer.pid}, 'SIGKILL')`], { timeout });
  await restarted;
  const duplicate = await context.request.post(origin + '/api/commands', { data: reassigned.request });
  assert.equal(duplicate.status(), 202); assert.deepEqual((await duplicate.json()).command, reassigned);
  const stale = await context.request.post(origin + '/api/commands', { data: { ...reassigned.request, commandId: randomUUID() } });
  assert.equal(stale.status(), 409);
  const conflict = await context.request.post(origin + '/api/commands', { data: { ...reassigned.request, payload: { runtimeId: 'changed-assignment' } } });
  assert.equal(conflict.status(), 409);
  const replay = await page.evaluate(async ({ cursor, commandId, timeout }: { cursor: string; commandId: string; timeout: number }) => {
    const abort = new AbortController(); const timer = setTimeout(() => abort.abort(), timeout);
    try {
      const response = await fetch('/api/stream', { headers: { 'Last-Event-ID': cursor }, signal: abort.signal });
      if (!response.ok) throw new Error('runtime SSE replay HTTP ' + response.status);
      const reader = response.body!.getReader(); const decoder = new TextDecoder(); let pending = '';
      for (;;) { const part = await reader.read(); if (part.done) throw new Error('runtime SSE replay ended early');
        pending += decoder.decode(part.value, { stream: true }); const frames = pending.split('\n\n'); pending = frames.pop()!;
        for (const frame of frames) if (frame.includes('event: canonical_event')) {
          const event = JSON.parse(frame.split('\n').find((line) => line.startsWith('data: '))!.slice(6));
          if (event.payload?.command?.request.commandId === commandId && event.payload.command.status === 'applied') return event;
        }
      }
    } finally { clearTimeout(timer); abort.abort(); }
  }, { cursor: retry.eventId, commandId: reassigned.request.commandId, timeout });
  assert.equal(replay.eventId, reassigned.eventId); evidence.replay = replay;
  await submit('pause', 'Pause Goal', 'applied', 'paused');
  const inspected = JSON.parse(execFileSync('docker', ['exec', '--user', 'node', '-w', '/work', containerName, 'node', '--import', '/work/node_modules/tsx/dist/loader.mjs', '/scenario/inspect.mjs'], { timeout, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }));
  assert.equal(inspected.platform, 'linux'); assert.notEqual(inspected.uid, 0);
  assert.equal(inspected.plan.executionPlanVersion, 2); assert.equal(inspected.plan.executionUnits[0].owner, 'replacement-owner');
  assert.equal(inspected.inspected.attempts.find((attempt: { dispatchGeneration: number }) => attempt.dispatchGeneration === 5).ownerAgentId, 'replacement-owner');
  assert.deepEqual(inspected.inspected.goal.approvals, []);
  assert.equal(inspected.proofs.length, commands.length); assert.ok(inspected.proofs.every((proof: { valid: boolean }) => proof.valid));
  assert.ok(inspected.executions.every((execution: { cleanupConfirmed: boolean }) => execution.cleanupConfirmed));
  assert.deepEqual(inspected.publications[0].instructions, []);
  assert.deepEqual(inspected.publications[1].instructions, []);
  assert.deepEqual(inspected.publications[2].instructions.map((instruction: { instruction: string }) => instruction.instruction), ['Raw next-start instruction from Chromium']);
  assert.deepEqual(inspected.publications.slice(3).map((publication: { instructions: unknown[] }) => publication.instructions), [[], []]);
  evidence.inspected = inspected; evidence.commands = commands;
  execFileSync('docker', ['cp', containerName + ':/tmp/zigrix-browser-runtime', path.join(root, 'durable-state')], { timeout });
  evidence.events = await page.evaluate(() => (window as unknown as { runtimeEvents: unknown[] }).runtimeEvents);
  assert.equal((await page.reload({ timeout })).status(), 200);
  for (const command of commands) assert.equal(await page.locator(`[data-command-id="${command.request.commandId}"][data-command-status="applied"]`).count(), 1);
  assert.equal(await page.locator('[data-pause-state]').getAttribute('data-pause-state'), 'paused');
  const screenshot = path.join(path.dirname(artifact), 'dashboard-runtime-controls-browser.png');
  await page.screenshot({ path: screenshot, fullPage: true });
  evidence.screenshot = screenshot;
  evidence.sourceHashes = execFileSync('docker', ['exec', '--user', 'node', containerName, 'sha256sum',
    '/work/src/orchestration/canonical-runtime.ts', '/work/src/orchestration/dashboard-worker.ts',
    '/work/dashboard/src/lib/canonical-worker-client.ts',
    '/work/src/orchestration/local-dashboard-bridge.ts', '/work/src/orchestration/local-control-plane.ts',
    '/work/src/orchestration/runtime-control-plane.ts', '/work/src/orchestration/supervisor.ts', '/work/src/orchestration/local-runtime.ts',
    '/work/dashboard/src/lib/canonical-control.ts', '/work/dashboard/src/components/CanonicalControlPanel.tsx'], { timeout, encoding: 'utf8' });
  const serverLog = fs.readFileSync(path.join(root, 'container.log'), 'utf8');
  assert.equal(serverLog.includes('Canonical event subscription failed'), false, 'active SSE subscriptions must not expire or churn');
  assert.equal(serverLog.includes('lease has expired'), false, 'no lease-expiry errors across the complete browser flow');
  evidence.result = 'passed'; console.log(JSON.stringify({ result: 'passed', artifact, root, runtimePlatform: 'linux', browserPlatform: process.platform }));
} catch (error) {
  evidence.result = 'failed'; evidence.error = error instanceof Error ? error.stack : String(error);
  evidence.commands = commands;
  const screenshot = path.join(path.dirname(artifact), 'dashboard-runtime-controls-browser-failed.png');
  try { await page.screenshot({ path: screenshot, fullPage: true }); evidence.screenshot = screenshot; }
  catch (screenshotError) { evidence.screenshotError = String(screenshotError); }
  if (docker.exitCode === null && docker.signalCode === null) {
    try { evidence.failureState = JSON.parse(execFileSync('docker', ['exec', '--user', 'node', '-w', '/work', containerName, 'node', '--import', '/work/node_modules/tsx/dist/loader.mjs', '/scenario/state.mjs'], { timeout, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })); }
    catch (inspectionError) { evidence.failureInspectionError = inspectionError instanceof Error ? inspectionError.message : String(inspectionError); }
    try { execFileSync('docker', ['cp', containerName + ':/tmp/zigrix-browser-runtime', path.join(root, 'failure-durable-state')], { timeout }); }
    catch (copyError) { evidence.failureStateCopyError = String(copyError); }
  }
  throw error;
}
finally {
  fs.mkdirSync(path.dirname(artifact), { recursive: true }); fs.writeFileSync(artifact, JSON.stringify(evidence, null, 2) + '\n');
  fs.copyFileSync(path.join(root, 'container.log'), path.join(path.dirname(artifact), 'dashboard-runtime-controls-browser-container.log'));
  await context.close(); await browser.close();
  if (docker.exitCode === null && docker.signalCode === null) execFileSync('docker', ['stop', '-t', '10', containerName], { timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] });
}
