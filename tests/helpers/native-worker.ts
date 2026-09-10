import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execute = promisify(execFile);

/** Darwin's custom-native conformance runs the identical test on supported ELF containment, never a script bypass. */
export async function executeNativeTest(testUrl: string): Promise<boolean> {
  if (process.platform === 'linux') return false;
  if (process.platform !== 'darwin') throw new Error('native integration requires Linux or local Docker on Darwin');
  const workspace = fileURLToPath(new URL('../../', import.meta.url));
  const test = path.relative(workspace, fileURLToPath(testUrl));
  if (!test.startsWith('tests/') || !test.endsWith('.test.ts')) throw new Error('invalid native integration target');
  const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-native-container-'));
  fs.chmodSync(artifacts, 0o777);
  const image = 'zigrix-native-conformance:node24';
  await execute('docker', ['build', '-q', '-t', image, '-f', path.join(workspace, 'tests/fixtures/native-runtime.Dockerfile'), path.join(workspace, 'tests/fixtures')],
    { timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });
  const command = [
    'mkdir /work; cp -R /source/src /source/tests /source/package.json /source/package-lock.json /source/tsconfig.json /source/vitest.config.ts /work/;',
    'chown node:node /work; cd /work;',
    'find src tests -type f -print0 | sort -z | xargs -0 sha256sum > /evidence/source-hashes.txt;',
    'runuser -u node -- env HOME=/home/node npm ci --ignore-scripts --no-audit --no-fund --silent;',
    'set +e; runuser -u node -- env HOME=/home/node TMPDIR=/tmp ZIGRIX_TEST_EVIDENCE_DIR=/evidence ./node_modules/.bin/vitest run "$TEST_FILE" --maxWorkers=1 --no-file-parallelism --reporter=default --reporter=json --outputFile=/evidence/results.json;',
    'result=$?; find /evidence -maxdepth 1 -type f -name "*.cli.jsonl" -exec chmod 0644 {} +; exit "$result";',
  ].join(' ');
  console.log('Native integration backend: non-root Linux; artifacts: ' + artifacts);
  const result = await execute('docker', ['run', '--rm', '--cpus=2', '--memory=4g', '-v', workspace + ':/source:ro', '-v', artifacts + ':/evidence',
    '-e', 'TEST_FILE=' + test, image, '/bin/sh', '-ec', command], { timeout: 1_800_000, maxBuffer: 32 * 1024 * 1024 }).catch((error: unknown) => {
    const failure = error as { stdout?: unknown; stderr?: unknown };
    fs.writeFileSync(path.join(artifacts, 'container-output.log'), String(failure.stdout ?? '') + '\n' + String(failure.stderr ?? ''));
    throw error;
  });
  console.log(result.stdout);
  if (result.stderr) console.error(result.stderr);
  const report = JSON.parse(fs.readFileSync(path.join(artifacts, 'results.json'), 'utf8')) as { success: boolean; numPassedTests: number; numPendingTests: number };
  if (!report.success || report.numPassedTests < 1 || report.numPendingTests !== 0) throw new Error('native conformance did not execute all required assertions');
  return true;
}

export function buildNativeWorker(root: string): string {
  if (process.platform !== 'linux') throw new Error('custom native worker requires the supported Linux descriptor-snapshot backend');
  const directory = path.join(root, 'native-worker');
  fs.mkdirSync(directory);
  const executable = path.join(directory, 'worker');
  execFileSync('/usr/bin/c++', ['-std=c++17', '-O2', fileURLToPath(new URL('../fixtures/local-native-worker.cpp', import.meta.url)), '-o', executable],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return executable;
}
