import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import bcrypt from 'bcryptjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const cliPath = path.join(repoRoot, 'dist', 'index.js');

function requiredDirectoryEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} must be set for the Docker E2E environment`);
  return path.resolve(value);
}

function writeJsonAtomic(filePath, value, mode) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: 'utf8',
      mode,
    });
    fs.renameSync(temporaryPath, filePath);
    fs.chmodSync(filePath, mode);
  } finally {
    fs.rmSync(temporaryPath, { force: true });
  }
}

function runCliJson(args, env, label) {
  if (!fs.existsSync(cliPath)) {
    throw new Error(`Built Zigrix CLI not found at ${cliPath}`);
  }

  const result = spawnSync(process.execPath, [cliPath, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    env,
    maxBuffer: 10 * 1024 * 1024,
  });

  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `${label} failed with exit code ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    );
  }

  let payload;
  try {
    payload = JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(`${label} returned invalid JSON: ${result.stdout}`, { cause: error });
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.ok !== true) {
    throw new Error(`${label} did not report success: ${result.stdout}`);
  }
  return payload;
}

function runOnboard(env) {
  return runCliJson(['onboard', '--yes', '--json'], env, 'Zigrix onboard');
}

function registerAgent(env, id, role) {
  return runCliJson(
    ['agent', 'add', '--id', id, '--role', role, '--runtime', 'claude', '--include', '--json'],
    env,
    `Zigrix agent add ${id}`,
  );
}

function setOrchestratorId(env, id) {
  return runCliJson(
    ['configure', '--orchestrator-id', id, '--yes', '--json'],
    env,
    'Zigrix configure orchestrator',
  );
}

async function dashboardConfigIsCurrent(filePath, username, password) {
  try {
    const config = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (
      !config ||
      !Array.isArray(config.admins) ||
      config.admins.length !== 1 ||
      config.admins[0]?.username !== username ||
      typeof config.admins[0]?.passwordHash !== 'string' ||
      typeof config.sessionSecret !== 'string' ||
      config.sessionSecret.length < 64
    ) {
      return false;
    }
    return await bcrypt.compare(password, config.admins[0].passwordHash);
  } catch {
    return false;
  }
}

async function main() {
  const home = requiredDirectoryEnv('HOME');
  const username = process.env.E2E_ADMIN_USER?.trim() || 'admin';
  const password = process.env.E2E_ADMIN_PASSWORD ?? 'zigrix-demo';

  if (!password) throw new Error('E2E_ADMIN_PASSWORD must not be empty');

  fs.mkdirSync(home, { recursive: true });

  const env = { ...process.env, HOME: home };
  const onboard = runOnboard(env);
  const orchestrator = registerAgent(env, 'orch-main', 'orchestrator');
  const qa = registerAgent(env, 'qa-main', 'qa');
  setOrchestratorId(env, 'orch-main');

  const dashboardPath = path.join(home, '.zigrix', 'dashboard.json');
  const dashboardWasCurrent = await dashboardConfigIsCurrent(dashboardPath, username, password);
  if (!dashboardWasCurrent) {
    const dashboardConfig = {
      admins: [{ username, passwordHash: await bcrypt.hash(password, 12) }],
      sessionSecret: crypto.randomBytes(64).toString('hex'),
      corsOrigins: ['http://localhost:3838', 'http://127.0.0.1:3838'],
      createdAt: new Date().toISOString(),
    };
    writeJsonAtomic(dashboardPath, dashboardConfig, 0o600);
  } else {
    fs.chmodSync(dashboardPath, 0o600);
  }

  console.log(
    JSON.stringify({
      ok: true,
      home,
      zigrixBaseDir: onboard.baseDir,
      orchestratorAgentId: orchestrator.agentId,
      qaAgentId: qa.agentId,
      dashboardPath,
      dashboardUser: username,
      dashboardCredentialsUpdated: !dashboardWasCurrent,
    }),
  );
}

main().catch((error) => {
  console.error(`[docker-setup] ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  process.exitCode = 1;
});
