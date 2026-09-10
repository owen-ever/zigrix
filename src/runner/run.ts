import fs from 'node:fs';
import path from 'node:path';
import {
  execFileSync,
  spawn,
  type ChildProcessWithoutNullStreams,
  type SpawnOptions,
} from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';

import type { ZigrixConfig } from '../config/schema.js';
import { withFencedFileLock } from '../state/actor-context.js';
import {
  type StepRunRecord,
  type Workflow,
  type WorkflowRunRecord,
  workflowSchema,
} from './schema.js';

export type OneShotProcessIdentity = Readonly<{
  pid: number;
  pgid: number;
  startToken: string;
}>;
export type OneShotBrokerAuthority = Readonly<{
  processIdentity: OneShotProcessIdentity;
  containmentId: string;
}>;
export function validateOneShotBrokerAuthority(
  value: unknown,
  location = 'brokerAuthority',
): OneShotBrokerAuthority {
  if (
    !value ||
    typeof value !== 'object' ||
    JSON.stringify(Reflect.ownKeys(value).map(String).sort()) !==
      JSON.stringify(['containmentId', 'processIdentity'])
  ) {
    throw new Error(`${location} must contain exactly processIdentity and containmentId`);
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.containmentId !== 'string' ||
    record.containmentId.length < 1 ||
    Buffer.byteLength(record.containmentId) > 1_024
  ) {
    throw new Error(`${location}.containmentId must be bounded and non-empty`);
  }
  return Object.freeze({
    processIdentity: validateOneShotProcessIdentity(
      record.processIdentity,
      `${location}.processIdentity`,
    ),
    containmentId: record.containmentId,
  });
}
export type OneShotReapEvidence = Readonly<{
  processIdentity: OneShotProcessIdentity;
  observedAt: string;
  backend:
    | 'posix-descendant-tracker'
    | 'darwin-fork-sandbox'
    | 'windows-job'
    | 'injected-containment';
  containmentId: string;
}>;
export type OneShotNoStartEvidence = Readonly<{
  processIdentity: OneShotProcessIdentity;
  observedAt: string;
  backend: 'posix-descendant-tracker' | 'darwin-fork-sandbox';
  containmentId: string;
  reason: 'cancelled_before_launch' | 'prestart_failed';
}>;

export type OneShotLaunchIdentity = Readonly<{
  executable: Readonly<{ dev: string; ino: string; sha256: string }>;
  cwd: Readonly<{ dev: string; ino: string }>;
}>;

function exactFileIdentity(stat: fs.BigIntStats): Readonly<{ dev: string; ino: string }> {
  return Object.freeze({ dev: stat.dev.toString(), ino: stat.ino.toString() });
}
function descriptorSha256(descriptor: number): string {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let position = 0;
  while (true) {
    const bytes = fs.readSync(descriptor, buffer, 0, buffer.length, position);
    if (bytes === 0) break;
    hash.update(buffer.subarray(0, bytes));
    position += bytes;
  }
  return hash.digest('hex');
}

function exactExecutableIdentity(
  stat: fs.BigIntStats,
  descriptor: number,
): Readonly<{ dev: string; ino: string; sha256: string }> {
  return Object.freeze({
    dev: stat.dev.toString(),
    ino: stat.ino.toString(),
    sha256: descriptorSha256(descriptor),
  });
}

export function validateOneShotLaunchIdentity(
  value: unknown,
  location = 'launchIdentity',
): OneShotLaunchIdentity {
  if (
    !value ||
    typeof value !== 'object' ||
    JSON.stringify(Reflect.ownKeys(value).map(String).sort()) !==
      JSON.stringify(['cwd', 'executable'])
  ) {
    throw new Error(`${location} must contain exactly executable and cwd identities`);
  }
  const record = value as Record<string, unknown>;
  const validateFile = (
    candidate: unknown,
    fileLocation: string,
    allowZeroDevice: boolean,
    contentBound: boolean,
  ) => {
    const expectedKeys = contentBound ? ['dev', 'ino', 'sha256'] : ['dev', 'ino'];
    if (
      !candidate ||
      typeof candidate !== 'object' ||
      JSON.stringify(Reflect.ownKeys(candidate).map(String).sort()) !== JSON.stringify(expectedKeys)
    ) {
      throw new Error(`${fileLocation} has an invalid exact identity`);
    }
    const identity = candidate as Record<string, unknown>;
    const validDecimal = (field: unknown, allowZero: boolean) =>
      typeof field === 'string' &&
      /^(?:0|[1-9]\d*)$/.test(field) &&
      field.length <= 20 &&
      BigInt(field) <= 18_446_744_073_709_551_615n &&
      (allowZero || field !== '0');
    if (
      !validDecimal(identity.dev, allowZeroDevice) ||
      !validDecimal(identity.ino, false) ||
      (contentBound &&
        (typeof identity.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(identity.sha256)))
    ) {
      throw new Error(
        `${fileLocation} must contain canonical device, inode, and required content identity`,
      );
    }
    return Object.freeze({
      dev: identity.dev as string,
      ino: identity.ino as string,
      ...(contentBound ? { sha256: identity.sha256 as string } : {}),
    });
  };
  return Object.freeze({
    executable: validateFile(
      record.executable,
      `${location}.executable`,
      true,
      true,
    ) as OneShotLaunchIdentity['executable'],
    cwd: validateFile(record.cwd, `${location}.cwd`, true, false),
  });
}

export type OneShotLaunchAuthority = Readonly<{
  executableFd: number;
  cwdFd: number;
  identity: OneShotLaunchIdentity;
}>;

export function validateOneShotProcessIdentity(
  value: unknown,
  location = 'processIdentity',
): OneShotProcessIdentity {
  if (!value || typeof value !== 'object') throw new Error(`${location} must be an object`);
  const record = value as Record<string, unknown>;
  if (
    Reflect.ownKeys(record).some((key) => !['pid', 'pgid', 'startToken'].includes(String(key))) ||
    !Number.isSafeInteger(record.pid) ||
    (record.pid as number) < 1 ||
    !Number.isSafeInteger(record.pgid) ||
    (record.pgid as number) < 1 ||
    typeof record.startToken !== 'string' ||
    record.startToken.length < 1 ||
    Buffer.byteLength(record.startToken) > 1_024
  ) {
    throw new Error(
      `${location} must contain only positive safe pid/pgid and a bounded non-empty startToken`,
    );
  }
  return Object.freeze({
    pid: record.pid as number,
    pgid: record.pgid as number,
    startToken: record.startToken,
  });
}

export function validateOneShotReapEvidence(
  value: unknown,
  identity: OneShotProcessIdentity,
  location = 'reapEvidence',
): OneShotReapEvidence {
  if (!value || typeof value !== 'object') throw new Error(`${location} must be an object`);
  const record = value as Record<string, unknown>;
  if (
    Reflect.ownKeys(record).some(
      (key) => !['processIdentity', 'observedAt', 'backend', 'containmentId'].includes(String(key)),
    )
  ) {
    throw new Error(`${location} contains unknown fields`);
  }
  const observedIdentity = validateOneShotProcessIdentity(
    record.processIdentity,
    `${location}.processIdentity`,
  );
  if (
    JSON.stringify(observedIdentity) !== JSON.stringify(identity) ||
    typeof record.observedAt !== 'string' ||
    !Number.isFinite(Date.parse(record.observedAt)) ||
    ![
      'posix-descendant-tracker',
      'darwin-fork-sandbox',
      'windows-job',
      'injected-containment',
    ].includes(String(record.backend)) ||
    typeof record.containmentId !== 'string' ||
    record.containmentId.length < 1 ||
    Buffer.byteLength(record.containmentId) > 1_024
  ) {
    throw new Error(`${location} is not exact identity-bound containment evidence`);
  }
  return Object.freeze({
    processIdentity: observedIdentity,
    observedAt: record.observedAt,
    backend: record.backend as OneShotReapEvidence['backend'],
    containmentId: record.containmentId,
  });
}

export function validateOneShotNoStartEvidence(
  value: unknown,
  identity: OneShotProcessIdentity,
  location = 'noStartEvidence',
): OneShotNoStartEvidence {
  if (!value || typeof value !== 'object') throw new Error(`${location} must be an object`);
  const record = value as Record<string, unknown>;
  if (
    JSON.stringify(Reflect.ownKeys(record).map(String).sort()) !==
    JSON.stringify(['backend', 'containmentId', 'observedAt', 'processIdentity', 'reason'])
  ) {
    throw new Error(`${location} must contain only exact pre-start containment evidence`);
  }
  const observedIdentity = validateOneShotProcessIdentity(
    record.processIdentity,
    `${location}.processIdentity`,
  );
  if (
    JSON.stringify(observedIdentity) !== JSON.stringify(identity) ||
    typeof record.observedAt !== 'string' ||
    !Number.isFinite(Date.parse(record.observedAt)) ||
    !['posix-descendant-tracker', 'darwin-fork-sandbox'].includes(String(record.backend)) ||
    typeof record.containmentId !== 'string' ||
    record.containmentId.length < 1 ||
    Buffer.byteLength(record.containmentId) > 1_024 ||
    !['cancelled_before_launch', 'prestart_failed'].includes(String(record.reason))
  ) {
    throw new Error(`${location} is not exact identity-bound pre-start evidence`);
  }
  return Object.freeze({
    processIdentity: observedIdentity,
    observedAt: record.observedAt,
    backend: record.backend as OneShotNoStartEvidence['backend'],
    containmentId: record.containmentId,
    reason: record.reason as OneShotNoStartEvidence['reason'],
  });
}

export type OneShotProcessStatus =
  | 'success'
  | 'failed'
  | 'timed_out'
  | 'cancelled'
  | 'spawn_error'
  | 'cleanup_failed';

export type OneShotProcessRequest = Readonly<
  {
    argv: readonly string[];
    cwd: string;
    allowedCwds: readonly string[];
    env: Readonly<Record<string, string>>;
    envAllowlist: readonly string[];
    timeoutMs: number;
    killGraceMs: number;
    maxOutputBytes?: number;
    signal?: AbortSignal;
    onSpawn?: (identity: OneShotProcessIdentity) => void;
  } & (
    | {
        onBrokerReady: (authority: OneShotBrokerAuthority) => void | Promise<void>;
        launchAuthority: OneShotLaunchAuthority;
      }
    | {
        onBrokerReady?: undefined;
        launchAuthority?: undefined;
      }
  )
>;

export type ProcessSignalAttempt = Readonly<{
  signal: 'SIGTERM' | 'SIGKILL';
  accepted: boolean;
}>;

export type OneShotProcessResult = Readonly<{
  argv: readonly string[];
  cwd: string;
  allowedCwds: readonly string[];
  env: Readonly<Record<string, string>>;
  envAllowlist: readonly string[];
  status: OneShotProcessStatus;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  timeoutMs: number;
  killGraceMs: number;
  maxOutputBytes: number;
  processIdentity: OneShotProcessIdentity | null;
  terminationSignals: readonly ('SIGTERM' | 'SIGKILL')[];
  signalAttempts: readonly ProcessSignalAttempt[];
  observedSignal: string | null;
  treeReaped: boolean;
  leaked: boolean;
  reapEvidence: OneShotReapEvidence | null;
  launchIdentity: OneShotLaunchIdentity | null;
  targetStarted: boolean;
  noStartEvidence: OneShotNoStartEvidence | null;
}>;

export type OneShotSpawn = (
  executable: string,
  argv: readonly string[],
  options: Omit<SpawnOptions, 'env'> & { env: Readonly<Record<string, string>> },
) => ChildProcessWithoutNullStreams;

export type OneShotRunnerDependencies = Readonly<{
  brokerDurability?: Readonly<{ directory: string; key: Buffer }>;
  spawn?: OneShotSpawn;
  now?: () => Date;
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
  signalProcessTree?: (
    child: ChildProcessWithoutNullStreams,
    signal: 'SIGTERM' | 'SIGKILL',
    identity: OneShotProcessIdentity,
  ) => boolean;
  confirmProcessTreeReaped?: (
    child: ChildProcessWithoutNullStreams,
    identity: OneShotProcessIdentity,
  ) => OneShotReapEvidence | null;
  identifyProcess?: (child: ChildProcessWithoutNullStreams) => OneShotProcessIdentity;
  platform?: NodeJS.Platform;
  enumerateProcesses?: () => string;
  readDarwinProcessIdentity?: (pid: number) => Readonly<{ pgid: number; startToken: string }>;
}>;
const DARWIN_PROCESS_BIRTH_HELPER = String.raw`
import ctypes
import sys

class ProcBsdInfo(ctypes.Structure):
    _fields_ = [
        ("pbi_flags", ctypes.c_uint32),
        ("pbi_status", ctypes.c_uint32),
        ("pbi_xstatus", ctypes.c_uint32),
        ("pbi_pid", ctypes.c_uint32),
        ("pbi_ppid", ctypes.c_uint32),
        ("pbi_uid", ctypes.c_uint32),
        ("pbi_gid", ctypes.c_uint32),
        ("pbi_ruid", ctypes.c_uint32),
        ("pbi_rgid", ctypes.c_uint32),
        ("pbi_svuid", ctypes.c_uint32),
        ("pbi_svgid", ctypes.c_uint32),
        ("rfu_1", ctypes.c_uint32),
        ("pbi_comm", ctypes.c_char * 16),
        ("pbi_name", ctypes.c_char * 32),
        ("pbi_nfiles", ctypes.c_uint32),
        ("pbi_pgid", ctypes.c_uint32),
        ("pbi_pjobc", ctypes.c_uint32),
        ("e_tdev", ctypes.c_uint32),
        ("e_tpgid", ctypes.c_uint32),
        ("pbi_nice", ctypes.c_int32),
        ("pbi_start_tvsec", ctypes.c_uint64),
        ("pbi_start_tvusec", ctypes.c_uint64),
    ]

pid = int(sys.argv[1])
PROC_PIDTBSDINFO = 3
info = ProcBsdInfo()
size = ctypes.sizeof(info)
if size != 136:
    raise SystemExit(4)
libproc = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True)
libproc.proc_pidinfo.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int]
libproc.proc_pidinfo.restype = ctypes.c_int
observed = libproc.proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, ctypes.byref(info), size)
if observed != size:
    raise SystemExit(2)
if info.pbi_pid != pid or info.pbi_pgid < 1 or info.pbi_start_tvsec < 1 or info.pbi_start_tvusec > 999999:
    raise SystemExit(3)
sys.stdout.write("{}:{}:{:06d}".format(info.pbi_pgid, info.pbi_start_tvsec, info.pbi_start_tvusec))
`;

function darwinKernelProcessIdentity(pid: number): Readonly<{ pgid: number; startToken: string }> {
  const observed = execFileSync(
    '/usr/bin/python3',
    ['-I', '-c', DARWIN_PROCESS_BIRTH_HELPER, String(pid)],
    {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  ).trim();
  const match = /^([1-9]\d*):([1-9]\d*):(\d{6})$/.exec(observed);
  if (!match) throw new Error('Darwin kernel process birth identity could not be observed exactly');
  const pgid = Number(match[1]);
  if (!Number.isSafeInteger(pgid))
    throw new Error('Darwin kernel process group identity is outside the safe integer range');
  return Object.freeze({ pgid, startToken: `darwin-proc-bsdinfo:${match[2]}:${match[3]}` });
}

export type ArgvOneShotRunner = (request: OneShotProcessRequest) => Promise<OneShotProcessResult>;

const NON_INTERACTIVE_ENV = Object.freeze({
  CI: '1',
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: 'Never',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_CONFIG_SYSTEM: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_PAGER: 'cat',
  PAGER: 'cat',
  GIT_OPTIONAL_LOCKS: '0',
  NO_COLOR: '1',
  TERM: 'dumb',
});
const STDOUT_TRUNCATED_MARKER = '\n[zigrix:stdout_truncated]\n';
const STDERR_TRUNCATED_MARKER = '\n[zigrix:stderr_truncated]\n';
const POSIX_CONTAINMENT_BROKER = String.raw`
import ctypes
import fcntl
import hashlib
import hmac
import json
import os
import select
import signal
import socket
import stat
import sys
import tempfile
import time
from datetime import datetime, timezone
libc = ctypes.CDLL(None, use_errno=True)

containment_id = sys.argv[1]
kill_grace = max(0.001, int(sys.argv[2]) / 2000.0)
expected_sha256 = sys.argv[3]
durable = sys.argv[4] == "durable"
target_argv = sys.argv[5:]
receipt_fd = 5
target_pid = None
requested_signal = None
signal_started = None
tracker_failed = False
target_status = None
staging_directory = None
control = None
pending_reaps = []
current_receipt = None
started = False
no_start_reason = None
wakeup_read, wakeup_write = os.pipe()
os.set_blocking(wakeup_read, False)
os.set_blocking(wakeup_write, False)
signal.set_wakeup_fd(wakeup_write)
signal.signal(signal.SIGCHLD, lambda _signum, _frame: None)
if durable:
    with os.fdopen(6, "r") as configuration:
        config = json.loads(configuration.readline(16384))
    authority = config["authority"]
    if authority["processIdentity"]["pid"] != os.getpid() or authority["processIdentity"]["pgid"] != os.getpgrp():
        raise RuntimeError("broker identity changed before durable readiness")
    secret = bytes.fromhex(config["key"])
    durable_root = config["directory"]
    root_fd = os.open(durable_root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    root_stat = os.fstat(root_fd)
    if root_stat.st_uid != os.getuid() or root_stat.st_mode & 0o077:
        raise RuntimeError("broker durable root is not protected")
    control = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    os.fchdir(root_fd)
    control.bind(containment_id + ".sock")
    os.chmod(containment_id + ".sock", 0o600)
    control.listen(16)
    os.chdir("/")

def signed(value):
    payload = json.dumps(value, separators=(",", ":"))
    return {"payload": payload, "mac": hmac.new(secret, payload.encode(), hashlib.sha256).hexdigest()}

def target_is_live():
    global target_status, tracker_failed
    if not started or target_pid is None or target_status is not None:
        return False
    try:
        waited_pid, waited_status = os.waitpid(target_pid, os.WNOHANG)
    except ChildProcessError:
        tracker_failed = True
        return False
    if waited_pid == target_pid:
        target_status = waited_status
        return False
    # The unreaped direct child is still owned by this broker; its PID cannot
    # have been reused. Preserve any collected exit status for the main loop.
    return waited_pid == 0

def respond(connection, nonce):
    try:
        connection.sendall((json.dumps(signed({"nonce": nonce, "receipt": current_receipt,
            "targetLive": target_is_live()})) + "\n").encode())
    except OSError:
        pass  # A disconnected controller does not invalidate durable containment proof.
    finally:
        connection.close()

def receipt(phase):
    global current_receipt, started, no_start_reason
    if phase == "started":
        started = True
    if phase in ("cancelled-before-launch", "prestart-failed"):
        no_start_reason = phase.replace("-", "_")
    if durable:
        current_receipt = signed({"version": 1, "brokerAuthority": authority, "phase": phase,
            "targetStarted": started, "noStartReason": no_start_reason,
            "observedAt": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            "backend": "darwin-fork-sandbox" if sys.platform == "darwin" else "posix-descendant-tracker"})
        temporary = containment_id + ".tmp"
        descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=root_fd)
        with os.fdopen(descriptor, "w") as output:
            json.dump(current_receipt, output)
            output.flush()
            os.fsync(output.fileno())
        os.rename(temporary, containment_id + ".receipt", src_dir_fd=root_fd, dst_dir_fd=root_fd)
        os.fsync(root_fd)
        if phase == "reaped":
            for connection, nonce in pending_reaps:
                respond(connection, nonce)
            pending_reaps.clear()
            control.close()
            os.unlink(containment_id + ".sock", dir_fd=root_fd)
    try:
        os.write(receipt_fd, ("zigrix-" + phase + ":" + containment_id + "\n").encode("ascii"))
    except OSError:
        if not durable:
            raise

def await_event(before_launch=False):
    remaining = None if signal_started is None else kill_grace - (time.monotonic() - signal_started)
    timeout = remaining if remaining is not None and remaining > 0 else None
    readers = [wakeup_read]
    if control is not None:
        readers.append(control)
    if before_launch:
        readers.append(0)
    events, _, _ = select.select(readers, [], [], timeout)
    if wakeup_read in events:
        os.read(wakeup_read, 4096)
    # Recovery cancellation wins over launch when both are queued.
    if control in events:
        connection, _ = control.accept()
        connection.settimeout(0.25)
        deadline = time.monotonic() + 0.25
        retained = False
        try:
            data = bytearray()
            while b"\n" not in data and len(data) <= 8192:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise ValueError("control request deadline exceeded")
                connection.settimeout(remaining)
                chunk = connection.recv(8192 - len(data) + 1)
                if not chunk:
                    break
                data.extend(chunk)
            envelope = json.loads(data)
            payload = envelope["payload"]
            if not hmac.compare_digest(envelope["mac"], hmac.new(secret, payload.encode(), hashlib.sha256).hexdigest()):
                raise ValueError("unauthenticated control")
            request = json.loads(payload)
            if request["authority"] != authority or request["operation"] not in ("inspect", "reap"):
                raise ValueError("foreign control authority")
            if request["operation"] == "inspect":
                respond(connection, request["nonce"])
            elif len(pending_reaps) < 16:
                pending_reaps.append((connection, request["nonce"]))
                retained = True
                record_signal(signal.SIGTERM, None)
        except (OSError, ValueError, KeyError, TypeError):
            pass  # Invalid bounded control input never authorizes a signal.
        finally:
            if not retained:
                connection.close()
    if before_launch and 0 in events:
        return os.read(0, 64)
    return None

def record_signal(signum, _frame):
    global requested_signal, signal_started
    requested_signal = signum
    if signal_started is None:
        signal_started = time.monotonic()

for handled_signal in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
    signal.signal(handled_signal, record_signal)
receipt("ready")

command = None
command_buffer = bytearray()
while command is None and requested_signal is None:
    chunk = await_event(True)
    if chunk == b"":
        command = b"zigrix-cancel\n"
    elif chunk is not None:
        command_buffer.extend(chunk)
        if b"\n" in command_buffer or len(command_buffer) >= 64:
            command = bytes(command_buffer)
if command == b"zigrix-cancel\n" or requested_signal is not None:
    receipt("cancelled-before-launch")
    receipt("reaped")
    raise SystemExit(0)
if command != b"zigrix-launch\n":
    raise SystemExit(126)

os.fchdir(4)
def descriptor_digest():
    digest = hashlib.sha256()
    os.lseek(3, 0, os.SEEK_SET)
    while True:
        chunk = os.read(3, 1024 * 1024)
        if not chunk:
            break
        digest.update(chunk)
    os.lseek(3, 0, os.SEEK_SET)
    return digest.hexdigest()

def copy_descriptor(destination_fd):
    digest = hashlib.sha256()
    os.lseek(3, 0, os.SEEK_SET)
    while True:
        chunk = os.read(3, 1024 * 1024)
        if not chunk:
            break
        digest.update(chunk)
        offset = 0
        while offset < len(chunk):
            offset += os.write(destination_fd, chunk[offset:])
    os.lseek(3, 0, os.SEEK_SET)
    os.lseek(destination_fd, 0, os.SEEK_SET)
    if digest.hexdigest() != expected_sha256:
        raise RuntimeError("descriptor content digest changed after durable launch authorization")

def fail_prestart(message):
    sys.stderr.write(message + "\n")
    receipt("prestart-failed")
    receipt("reaped")
    raise SystemExit(126)

if descriptor_digest() != expected_sha256:
    fail_prestart("descriptor content digest changed after durable launch authorization")
def protected_original_path(candidate):
    if not os.path.isabs(candidate):
        return False
    try:
        descriptor_stat = os.fstat(3)
        candidate_stat = os.stat(candidate)
        if (candidate_stat.st_dev, candidate_stat.st_ino) != (descriptor_stat.st_dev, descriptor_stat.st_ino):
            return False
        current = os.path.abspath(candidate)
        while True:
            current_stat = os.lstat(current)
            if stat.S_ISLNK(current_stat.st_mode) or current_stat.st_uid != 0 or current_stat.st_mode & 0o22:
                return False
            parent = os.path.dirname(current)
            if parent == current:
                return True
            current = parent
    except OSError:
        return False

def descriptor_is_macho():
    os.lseek(3, 0, os.SEEK_SET)
    magic = os.read(3, 4)
    os.lseek(3, 0, os.SEEK_SET)
    return magic in (
        b"\xfe\xed\xfa\xce", b"\xce\xfa\xed\xfe",
        b"\xfe\xed\xfa\xcf", b"\xcf\xfa\xed\xfe",
        b"\xca\xfe\xba\xbe", b"\xbe\xba\xfe\xca",
        b"\xca\xfe\xba\xbf", b"\xbf\xba\xfe\xca",
    )

if sys.platform == "darwin":
    if protected_original_path(target_argv[0]):
        staged_executable = target_argv[0]
    elif descriptor_is_macho():
        sys.stderr.write("Darwin cannot execute a mutable-path Mach-O descriptor snapshot safely\n")
        receipt("prestart-failed")
        receipt("reaped")
        raise SystemExit(126)
    else:
        staging_directory = tempfile.mkdtemp(prefix="zigrix-launch-", dir="/tmp")
        os.chmod(staging_directory, 0o700)
        staged_executable = os.path.join(staging_directory, "executable")
        try:
            with open(staged_executable, "xb", buffering=0) as destination:
                copy_descriptor(destination.fileno())
                os.fchmod(destination.fileno(), os.fstat(3).st_mode & 0o777)
        except BaseException:
            try:
                if os.path.exists(staged_executable):
                    os.unlink(staged_executable)
                os.rmdir(staging_directory)
            except OSError:
                pass
            fail_prestart("descriptor snapshot failed exact digest verification")
    sandbox_profile = b"(version 1)(allow default)(deny process-fork)"
    if durable:
        sandbox_profile += ("(deny file-read* file-write* (subpath " + json.dumps(durable_root) + "))").encode()
elif sys.platform.startswith("linux"):
    if libc.prctl(36, 1, 0, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), "PR_SET_CHILD_SUBREAPER failed")
    staged_executable = os.memfd_create(
        "zigrix-executable",
        os.MFD_CLOEXEC | os.MFD_ALLOW_SEALING,
    )
    try:
        copy_descriptor(staged_executable)
        os.fchmod(staged_executable, os.fstat(3).st_mode & 0o777)
        fcntl.fcntl(
            staged_executable,
            fcntl.F_ADD_SEALS,
            fcntl.F_SEAL_SEAL | fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_GROW | fcntl.F_SEAL_WRITE,
        )
    except BaseException:
        os.close(staged_executable)
        fail_prestart("descriptor snapshot failed exact digest verification")
else:
    raise RuntimeError("exact POSIX containment is unsupported on this platform")

def protect_linux_receipts():
    # Filesystem modes do not isolate a same-uid target. Landlock excludes the
    # durable subtree and procfs, including alternate paths to broker memory.
    # Unsupported kernels fail before exec instead of exposing signing material.
    class Ruleset(ctypes.Structure):
        _fields_ = [("handled_access_fs", ctypes.c_uint64)]
    class PathRule(ctypes.Structure):
        _pack_ = 1
        _fields_ = [("allowed_access", ctypes.c_uint64), ("parent_fd", ctypes.c_int32)]
    abi = libc.syscall(444, 0, 0, 1)
    if abi < 3:
        raise RuntimeError("durable broker requires Landlock ABI 3 or later")
    access = (1 << 15) - 1  # Through TRUNCATE; includes cross-directory REFER.
    ruleset = Ruleset(access)
    ruleset_fd = libc.syscall(444, ctypes.byref(ruleset), ctypes.sizeof(ruleset), 0)
    if ruleset_fd < 0:
        raise OSError(ctypes.get_errno(), "landlock_create_ruleset failed")
    try:
        excluded = (durable_root, "/proc")
        ancestors = {"/"}
        for excluded_path in excluded:
            parent = os.path.dirname(excluded_path)
            while parent != "/":
                ancestors.add(parent)
                parent = os.path.dirname(parent)
        for parent in sorted(ancestors):
            candidates = [(parent, 1 << 3)]  # READ_DIR, not authority over descendants.
            with os.scandir(parent) as entries:
                for entry in entries:
                    if entry.path in excluded or entry.path in ancestors or entry.is_symlink():
                        continue
                    allowed = access if entry.is_dir(follow_symlinks=False) else access & ((1 << 0) | (1 << 1) | (1 << 2) | (1 << 14))
                    candidates.append((entry.path, allowed))
            for candidate, allowed in candidates:
                descriptor = os.open(candidate, os.O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC)
                try:
                    rule = PathRule(allowed, descriptor)
                    if libc.syscall(445, ruleset_fd, 1, ctypes.byref(rule), 0) != 0:
                        raise OSError(ctypes.get_errno(), "landlock_add_rule failed")
                finally:
                    os.close(descriptor)
        if libc.prctl(38, 1, 0, 0, 0) != 0 or libc.syscall(446, ruleset_fd, 0) != 0:
            raise OSError(ctypes.get_errno(), "landlock_restrict_self failed")
    finally:
        os.close(ruleset_fd)

exec_status_read, exec_status_write = os.pipe()
os.set_inheritable(exec_status_read, False)
os.set_inheritable(exec_status_write, False)
target_pid = os.fork()
if target_pid == 0:
    os.close(exec_status_read)
    signal.set_wakeup_fd(-1)
    os.close(wakeup_read)
    os.close(wakeup_write)
    if durable:
        control.close()
        os.close(root_fd)
    for handled_signal in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(handled_signal, signal.SIG_DFL)
    os.set_inheritable(receipt_fd, False)
    try:
        if durable and sys.platform.startswith("linux"):
            protect_linux_receipts()
        if sys.platform == "darwin":
            sandbox_error = ctypes.c_char_p()
            if libc.sandbox_init(sandbox_profile, 0, ctypes.byref(sandbox_error)) != 0:
                os.write(exec_status_write, b"sandbox")
                os._exit(126)
        os.execve(staged_executable, target_argv, os.environ)
    except BaseException:
        try:
            os.write(exec_status_write, b"exec")
        except OSError:
            pass
        os._exit(127)

os.close(exec_status_write)
exec_failure = os.read(exec_status_read, 64)
os.close(exec_status_read)
if exec_failure:
    receipt("prestart-failed")
else:
    receipt("started")

def signal_pid(pid, signum):
    try:
        os.kill(pid, signum)
    except ProcessLookupError:
        pass

if sys.platform == "darwin":
    while target_status is None:
        try:
            waited_pid, waited_status = os.waitpid(target_pid, os.WNOHANG)
        except ChildProcessError:
            tracker_failed = True
            break
        if waited_pid == target_pid:
            target_status = waited_status
            break
        if requested_signal is not None:
            forwarded_signal = signal.SIGKILL if time.monotonic() - signal_started >= kill_grace else requested_signal
            signal_pid(target_pid, forwarded_signal)
        await_event()
else:
    while True:
        has_children = False
        while True:
            try:
                waited_pid, waited_status = os.waitpid(-1, os.WNOHANG)
            except ChildProcessError:
                waited_pid = -1
                break
            if waited_pid == 0:
                has_children = True
                break
            if waited_pid == target_pid:
                target_status = waited_status
        if waited_pid == -1:
            break
        if requested_signal is not None:
            forwarded_signal = signal.SIGKILL if time.monotonic() - signal_started >= kill_grace else requested_signal
            try:
                with open("/proc/self/task/{}/children".format(os.getpid()), "r", encoding="ascii") as children:
                    child_pids = [int(pid) for pid in children.read().split()]
            except OSError:
                tracker_failed = True
                child_pids = []
            for pid in child_pids:
                signal_pid(pid, forwarded_signal)
        if has_children:
            await_event()

if target_status is None:
    tracker_failed = True

if staging_directory is not None:
    try:
        os.unlink(staged_executable)
        os.rmdir(staging_directory)
    except OSError:
        tracker_failed = True

if not tracker_failed:
    receipt("reaped")

if tracker_failed:
    raise SystemExit(125)
if os.WIFEXITED(target_status):
    raise SystemExit(os.WEXITSTATUS(target_status))
raise SystemExit(128 + os.WTERMSIG(target_status))
`;

export function validateOneShotProcessRequest(request: OneShotProcessRequest): {
  argv: readonly string[];
  cwd: string;
  allowedCwds: readonly string[];
  env: Readonly<Record<string, string>>;
  envAllowlist: readonly string[];
  timeoutMs: number;
  killGraceMs: number;
  maxOutputBytes: number;
} {
  if (!Array.isArray(request.argv) || request.argv.length === 0)
    throw new Error('one-shot argv must contain an executable');
  const argv = request.argv.map((argument, index) => {
    if (typeof argument !== 'string' || argument.length === 0 || argument.includes('\0')) {
      throw new Error(`one-shot argv[${index}] must be a non-empty string without NUL bytes`);
    }
    return argument;
  });
  const cwd = path.resolve(request.cwd);
  const allowedCwds = request.allowedCwds.map((allowed) => path.resolve(allowed));
  if (new Set(allowedCwds).size !== allowedCwds.length) {
    throw new Error('one-shot allowedCwds must not contain duplicates');
  }
  if (!allowedCwds.includes(cwd)) throw new Error(`one-shot cwd is not allowlisted: ${cwd}`);
  if (new Set(request.envAllowlist).size !== request.envAllowlist.length) {
    throw new Error('one-shot envAllowlist must not contain duplicates');
  }
  const envAllowlist = request.envAllowlist.map((key) => {
    if (typeof key !== 'string' || key.length === 0 || key.includes('=') || key.includes('\0')) {
      throw new Error(`invalid one-shot environment allowlist key: ${String(key)}`);
    }
    return key;
  });
  const allowedEnvironment = new Set(envAllowlist);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(request.env)) {
    if (!allowedEnvironment.has(key))
      throw new Error(`one-shot environment variable is not allowlisted: ${key}`);
    if (
      typeof value !== 'string' ||
      value.includes('\0') ||
      Buffer.byteLength(value) > 4_096 ||
      key.length === 0 ||
      key.includes('=') ||
      key.includes('\0')
    ) {
      throw new Error(`invalid one-shot environment entry: ${key}`);
    }
    env[key] = value;
  }
  Object.assign(env, NON_INTERACTIVE_ENV);
  if (
    !Number.isSafeInteger(request.timeoutMs) ||
    request.timeoutMs < 1 ||
    request.timeoutMs > 86_400_000
  ) {
    throw new Error('one-shot timeoutMs must be between 1 and 86400000');
  }
  if (
    !Number.isSafeInteger(request.killGraceMs) ||
    request.killGraceMs < 1 ||
    request.killGraceMs > 30_000
  ) {
    throw new Error('one-shot killGraceMs must be between 1 and 30000');
  }
  const maxOutputBytes = request.maxOutputBytes ?? 1_048_576;
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1 || maxOutputBytes > 16_777_216) {
    throw new Error('one-shot maxOutputBytes must be between 1 and 16777216');
  }
  return {
    argv: Object.freeze(argv),
    cwd,
    allowedCwds: Object.freeze(allowedCwds),
    env: Object.freeze(env),
    envAllowlist: Object.freeze(envAllowlist),
    timeoutMs: request.timeoutMs,
    killGraceMs: request.killGraceMs,
    maxOutputBytes,
  };
}

function boundedOutput(
  chunks: readonly Buffer[],
  truncated: boolean,
  limit: number,
  marker: string,
): string {
  const combined = Buffer.concat(chunks);
  const markerBuffer = truncated ? Buffer.from(marker).subarray(0, limit) : Buffer.alloc(0);
  const effectiveMarker = markerBuffer.toString('utf8');
  const byteLimit = Math.max(0, limit - Buffer.byteLength(effectiveMarker));
  let end = Math.min(combined.length, byteLimit);
  let prefix = '';
  while (end >= 0) {
    prefix = combined.subarray(0, end).toString('utf8');
    if (!prefix.endsWith('\uFFFD') && Buffer.byteLength(prefix) <= byteLimit) break;
    end -= 1;
  }
  return `${prefix}${effectiveMarker}`;
}

export function createArgvOneShotRunner(
  dependencies: OneShotRunnerDependencies = {},
): ArgvOneShotRunner {
  const spawnProcess: OneShotSpawn =
    dependencies.spawn ??
    ((executable, argv, options) =>
      spawn(executable, [...argv], options) as ChildProcessWithoutNullStreams);
  const currentTime = dependencies.now ?? (() => new Date());
  const setTimer = dependencies.setTimer ?? setTimeout;
  const clearTimer = dependencies.clearTimer ?? clearTimeout;
  const platform = dependencies.platform ?? process.platform;
  const injectedConfirmTreeReaped = dependencies.confirmProcessTreeReaped;
  const readDarwinProcessIdentity =
    dependencies.readDarwinProcessIdentity ?? darwinKernelProcessIdentity;
  const identifyProcess =
    dependencies.identifyProcess ??
    ((child: ChildProcessWithoutNullStreams) => {
      if (
        platform === 'win32' ||
        typeof child.pid !== 'number' ||
        !Number.isSafeInteger(child.pid) ||
        child.pid < 1
      ) {
        throw new Error(
          'one-shot runner requires exact process identity from a supported job/process-group backend',
        );
      }
      let pgid = child.pid;
      let startToken: string;
      if (platform === 'linux') {
        const bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
        if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(bootId)) {
          throw new Error('Linux kernel boot identity is malformed');
        }
        const stat = fs.readFileSync(`/proc/${child.pid}/stat`, 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        pgid = Number(fields[2]);
        const startTicks = fields[19] ?? '';
        if (!/^[1-9]\d*$/.test(startTicks)) {
          throw new Error('Linux kernel process birth identity is malformed');
        }
        startToken = `linux-proc-stat:${bootId}:${startTicks}`;
      } else if (platform === 'darwin') {
        const observed = readDarwinProcessIdentity(child.pid);
        pgid = observed.pgid;
        startToken = observed.startToken;
      } else {
        throw new Error(`one-shot process start-token identity is unsupported on ${platform}`);
      }
      if (!Number.isSafeInteger(pgid) || pgid < 1 || startToken.length === 0) {
        throw new Error('one-shot process start token could not be observed exactly');
      }
      return Object.freeze({ pid: child.pid, pgid, startToken });
    });
  const signalTree =
    dependencies.signalProcessTree ??
    ((
      child: ChildProcessWithoutNullStreams,
      signal: 'SIGTERM' | 'SIGKILL',
      identity: OneShotProcessIdentity,
    ) => {
      let liveIdentity: OneShotProcessIdentity;
      try {
        liveIdentity = identifyProcess(child);
      } catch {
        return false;
      }
      if (JSON.stringify(liveIdentity) !== JSON.stringify(identity)) return false;
      if (platform !== 'win32') {
        try {
          process.kill(-identity.pgid, signal);
          return true;
        } catch {
          return false;
        }
      }
      return child.kill(signal);
    });

  return async (request) => {
    if (request.signal?.aborted) {
      throw new Error('one-shot operation was aborted before launch reservation');
    }
    if (request.launchAuthority && typeof request.onBrokerReady !== 'function') {
      throw new Error('descriptor-bound launch requires durable onBrokerReady authorization');
    }
    const validated = validateOneShotProcessRequest(request);
    const startedAt = currentTime();
    const containmentId = randomUUID();
    let containmentFailure: string | null = null;
    return new Promise<OneShotProcessResult>((resolve) => {
      let child: ChildProcessWithoutNullStreams;
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let stdoutTruncated = false;
      let stderrTruncated = false;
      let requestedStatus: 'timed_out' | 'cancelled' | null = null;
      let spawnError: Error | null = null;
      let spawnReturned = false;
      let processIdentity: OneShotProcessIdentity | null = null;
      let reapEvidence: OneShotReapEvidence | null = null;
      let noStartEvidence: OneShotNoStartEvidence | null = null;
      let targetStarted = false;
      let containmentReceipt = '';
      let containmentReceiptOverflow = false;
      let brokerReady = false;
      let brokerStarted = false;
      let brokerCommandSubmitted = false;
      let spawnNotified = false;
      let brokerAuthorizationStarted = false;
      let closeObserved = false;
      let launchIdentity: OneShotLaunchIdentity | null = null;
      let closeCode: number | null = null;
      let closeSignal: NodeJS.Signals | null = null;
      let settled = false;
      const attempts: ProcessSignalAttempt[] = [];
      let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
      let killTimer: ReturnType<typeof setTimeout> | null = null;
      let reapTimer: ReturnType<typeof setTimeout> | null = null;

      const collect = (
        chunks: Buffer[],
        currentBytes: number,
        chunk: Buffer | string,
      ): { bytes: number; truncated: boolean } => {
        const bytes = Buffer.from(chunk);
        const remaining = Math.max(0, validated.maxOutputBytes - currentBytes);
        if (remaining > 0) chunks.push(bytes.subarray(0, remaining));
        return {
          bytes: currentBytes + Math.min(bytes.length, remaining),
          truncated: bytes.length > remaining,
        };
      };
      const finish = (exitCode: number | null, observedSignal: NodeJS.Signals | null) => {
        if (settled) return;
        settled = true;
        if (timeoutTimer) clearTimer(timeoutTimer);
        if (killTimer) clearTimer(killTimer);
        if (reapTimer) clearTimer(reapTimer);
        request.signal?.removeEventListener('abort', abort);
        const finishedAt = currentTime();
        if (containmentFailure !== null) {
          const collected = collect(stderrChunks, stderrBytes, containmentFailure);
          stderrBytes = collected.bytes;
          stderrTruncated ||= collected.truncated;
        }
        const exactReaped = spawnReturned ? reapEvidence !== null : spawnError !== null;
        if (spawnReturned && !exactReaped && containmentFailure === null) {
          containmentFailure = 'exact containment receipt unavailable after spawn';
          const collected = collect(stderrChunks, stderrBytes, containmentFailure);
          stderrBytes = collected.bytes;
          stderrTruncated ||= collected.truncated;
        }
        const status: OneShotProcessStatus = !exactReaped
          ? 'cleanup_failed'
          : spawnError
            ? 'spawn_error'
            : (requestedStatus ?? (exitCode === 0 ? 'success' : 'failed'));
        resolve(
          Object.freeze({
            argv: validated.argv,
            cwd: validated.cwd,
            allowedCwds: validated.allowedCwds,
            env: validated.env,
            envAllowlist: validated.envAllowlist,
            status,
            exitCode,
            signal: observedSignal,
            stdout: boundedOutput(
              stdoutChunks,
              stdoutTruncated,
              validated.maxOutputBytes,
              STDOUT_TRUNCATED_MARKER,
            ),
            stderr: boundedOutput(
              stderrChunks,
              stderrTruncated,
              validated.maxOutputBytes,
              STDERR_TRUNCATED_MARKER,
            ),
            stdoutTruncated,
            stderrTruncated,
            startedAt: startedAt.toISOString(),
            finishedAt: finishedAt.toISOString(),
            durationMs: Math.max(0, finishedAt.getTime() - startedAt.getTime()),
            timeoutMs: validated.timeoutMs,
            killGraceMs: validated.killGraceMs,
            maxOutputBytes: validated.maxOutputBytes,
            processIdentity,
            terminationSignals: Object.freeze(attempts.map((attempt) => attempt.signal)),
            signalAttempts: Object.freeze([...attempts]),
            observedSignal,
            treeReaped: exactReaped,
            leaked: !exactReaped,
            reapEvidence,
            launchIdentity,
            targetStarted,
            noStartEvidence,
          }),
        );
      };
      const confirmContainmentReaped = (): OneShotReapEvidence | null => {
        if (!processIdentity) return null;
        if (injectedConfirmTreeReaped) {
          try {
            const evidence = injectedConfirmTreeReaped(child, processIdentity);
            return evidence === null
              ? null
              : validateOneShotReapEvidence(evidence, processIdentity);
          } catch (error) {
            containmentFailure = `containment confirmation failed: ${error instanceof Error ? error.message : String(error)}`;
            return null;
          }
        }
        if (!request.launchAuthority || containmentReceiptOverflow) return null;
        const readyReceipt = `zigrix-ready:${containmentId}\n`;
        const startedReceipt = `${readyReceipt}zigrix-started:${containmentId}\nzigrix-reaped:${containmentId}\n`;
        const prestartFailedReceipt = `${readyReceipt}zigrix-prestart-failed:${containmentId}\nzigrix-reaped:${containmentId}\n`;
        const cancelledBeforeLaunchReceipt = `${readyReceipt}zigrix-cancelled-before-launch:${containmentId}\nzigrix-reaped:${containmentId}\n`;
        if (
          ![startedReceipt, prestartFailedReceipt, cancelledBeforeLaunchReceipt].includes(
            containmentReceipt,
          )
        ) {
          if (closeObserved && containmentFailure === null) {
            containmentFailure = 'POSIX containment broker closed without an exact reap receipt';
          }
          return null;
        }
        const observedAt = currentTime().toISOString();
        const backend =
          platform === 'darwin'
            ? ('darwin-fork-sandbox' as const)
            : ('posix-descendant-tracker' as const);
        const evidence = Object.freeze({
          processIdentity,
          observedAt,
          backend,
          containmentId,
        });
        if (containmentReceipt !== startedReceipt) {
          noStartEvidence = Object.freeze({
            ...evidence,
            reason:
              containmentReceipt === cancelledBeforeLaunchReceipt
                ? ('cancelled_before_launch' as const)
                : ('prestart_failed' as const),
          });
        }
        return evidence;
      };

      const attemptSignal = (signal: 'SIGTERM' | 'SIGKILL') => {
        let accepted = false;
        try {
          if (processIdentity !== null) {
            accepted = signalTree(child, signal, processIdentity) === true;
          }
        } catch {
          accepted = false;
        }
        attempts.push(Object.freeze({ signal, accepted }));
      };
      const finishAfterReapGrace = () => {
        reapEvidence = confirmContainmentReaped();
        finish(closeCode, closeSignal);
      };
      const forceKill = () => {
        if (settled) return;
        reapEvidence = confirmContainmentReaped();
        if (reapEvidence) {
          finish(closeCode, closeSignal);
          return;
        }
        attemptSignal('SIGKILL');
        reapTimer = setTimer(finishAfterReapGrace, validated.killGraceMs);
      };
      const beginEscalation = () => {
        if (attempts.length === 0) attemptSignal('SIGTERM');
        if (!killTimer) killTimer = setTimer(forceKill, validated.killGraceMs);
      };
      const submitBrokerCommand = (command: 'zigrix-launch\n' | 'zigrix-cancel\n') => {
        if (brokerCommandSubmitted || closeObserved || settled || child.stdin.destroyed) return;
        brokerCommandSubmitted = true;
        child.stdin.end(command);
      };
      const rejectBrokerAuthorization = (error: unknown) => {
        if (settled || requestedStatus) {
          submitBrokerCommand('zigrix-cancel\n');
          return;
        }
        spawnError = error instanceof Error ? error : new Error(String(error));
        const collected = collect(stderrChunks, stderrBytes, spawnError.message);
        stderrBytes = collected.bytes;
        stderrTruncated ||= collected.truncated;
        requestedStatus = 'cancelled';
        submitBrokerCommand('zigrix-cancel\n');
      };
      const authorizeBrokerLaunch = () => {
        if (brokerAuthorizationStarted) return;
        brokerAuthorizationStarted = true;
        if (requestedStatus || !processIdentity) {
          submitBrokerCommand('zigrix-cancel\n');
          return;
        }
        let authorization: void | Promise<void>;
        try {
          authorization = request.onBrokerReady!(Object.freeze({ processIdentity, containmentId }));
        } catch (error) {
          rejectBrokerAuthorization(error);
          return;
        }
        if (!authorization || typeof authorization.then !== 'function') {
          submitBrokerCommand(requestedStatus ? 'zigrix-cancel\n' : 'zigrix-launch\n');
          return;
        }
        void Promise.resolve(authorization).then(
          () => submitBrokerCommand(requestedStatus ? 'zigrix-cancel\n' : 'zigrix-launch\n'),
          rejectBrokerAuthorization,
        );
      };
      const terminate = (status: 'timed_out' | 'cancelled') => {
        if (settled || requestedStatus) return;
        requestedStatus = status;
        if (!request.launchAuthority || brokerStarted) {
          beginEscalation();
          return;
        }
        if (brokerReady) submitBrokerCommand('zigrix-cancel\n');
        if (!killTimer) killTimer = setTimer(forceKill, validated.killGraceMs);
      };
      const abort = () => terminate('cancelled');

      let spawnExecutable = validated.argv[0]!;
      let spawnCwd: string | undefined = validated.cwd;
      let spawnStdio: SpawnOptions['stdio'] = ['ignore', 'pipe', 'pipe'];
      if (request.launchAuthority) {
        if (platform !== 'linux' && platform !== 'darwin') {
          throw new Error(`descriptor-bound exact containment is unavailable on ${platform}`);
        }
        launchIdentity = validateOneShotLaunchIdentity(request.launchAuthority.identity);
        const executableStat = fs.fstatSync(request.launchAuthority.executableFd, { bigint: true });
        const cwdStat = fs.fstatSync(request.launchAuthority.cwdFd, { bigint: true });
        if (
          !executableStat.isFile() ||
          !cwdStat.isDirectory() ||
          JSON.stringify(
            exactExecutableIdentity(executableStat, request.launchAuthority.executableFd),
          ) !== JSON.stringify(launchIdentity.executable) ||
          JSON.stringify(exactFileIdentity(cwdStat)) !== JSON.stringify(launchIdentity.cwd)
        ) {
          throw new Error('descriptor-bound launch authority identity drifted');
        }
        spawnExecutable = '/usr/bin/python3';
        spawnCwd = '/';
        spawnStdio = [
          'pipe',
          'pipe',
          'pipe',
          request.launchAuthority.executableFd,
          request.launchAuthority.cwdFd,
          'pipe',
        ];
        if (dependencies.brokerDurability) spawnStdio.push('pipe');
      }
      try {
        const spawnArgv = request.launchAuthority
          ? [
              '-I',
              '-c',
              POSIX_CONTAINMENT_BROKER,
              containmentId,
              String(validated.killGraceMs),
              launchIdentity!.executable.sha256,
              dependencies.brokerDurability ? 'durable' : 'ephemeral',
              ...validated.argv,
            ]
          : validated.argv.slice(1);
        child = spawnProcess(spawnExecutable, spawnArgv, {
          cwd: spawnCwd,
          env: validated.env,
          shell: false,
          detached: platform !== 'win32',
          stdio: spawnStdio,
          windowsHide: true,
        });
      } catch (error) {
        spawnError = error instanceof Error ? error : new Error(String(error));
        const collected = collect(stderrChunks, stderrBytes, spawnError.message);
        stderrBytes = collected.bytes;
        stderrTruncated ||= collected.truncated;
        finish(null, null);
        return;
      }
      spawnReturned = true;
      try {
        processIdentity = validateOneShotProcessIdentity(identifyProcess(child));
      } catch (error) {
        spawnError = error instanceof Error ? error : new Error(String(error));
        const collected = collect(stderrChunks, stderrBytes, spawnError.message);
        stderrBytes = collected.bytes;
        stderrTruncated ||= collected.truncated;
        requestedStatus = 'cancelled';
      }
      if (request.launchAuthority) {
        // A restart controller may close a ready broker before authorization resolves.
        child.stdin.on('error', (error: NodeJS.ErrnoException) => {
          if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED') {
            containmentFailure = `broker command failed: ${error.message}`;
          }
        });
        if (dependencies.brokerDurability) {
          const streams: readonly (
            | NodeJS.ReadableStream
            | NodeJS.WritableStream
            | null
            | undefined
          )[] = child.stdio;
          const configuration = streams[6];
          if (configuration && 'end' in configuration) {
            configuration.on('error', (error: Error) => {
              containmentFailure = `broker configuration failed: ${error.message}`;
            });
            configuration.end(
              `${JSON.stringify({
                directory: dependencies.brokerDurability.directory,
                key: dependencies.brokerDurability.key.toString('hex'),
                authority: { processIdentity, containmentId },
              })}\n`,
            );
          }
        }
        const receiptStream = (child.stdio as unknown as Array<NodeJS.ReadableStream | null>)[5];
        if (!receiptStream || typeof receiptStream.on !== 'function') {
          containmentFailure = 'POSIX containment broker receipt descriptor is unavailable';
          beginEscalation();
        } else {
          const readyReceipt = `zigrix-ready:${containmentId}\n`;
          const startedReceipt = `${readyReceipt}zigrix-started:${containmentId}\n`;
          const completeReceipts = [
            `${startedReceipt}zigrix-reaped:${containmentId}\n`,
            `${readyReceipt}zigrix-prestart-failed:${containmentId}\nzigrix-reaped:${containmentId}\n`,
            `${readyReceipt}zigrix-cancelled-before-launch:${containmentId}\nzigrix-reaped:${containmentId}\n`,
          ];
          const advanceBroker = () => {
            if (!completeReceipts.some((receipt) => receipt.startsWith(containmentReceipt))) {
              containmentReceiptOverflow = true;
              containmentReceipt = '';
              containmentFailure = 'POSIX containment broker emitted a malformed receipt';
              beginEscalation();
              return;
            }
            if (!brokerReady && containmentReceipt.length >= readyReceipt.length) {
              brokerReady = true;
              authorizeBrokerLaunch();
            }
            if (!brokerStarted && containmentReceipt.startsWith(startedReceipt)) {
              brokerStarted = true;
              targetStarted = true;
              if (!spawnNotified && processIdentity) {
                spawnNotified = true;
                try {
                  request.onSpawn?.(processIdentity);
                } catch (error) {
                  spawnError = error instanceof Error ? error : new Error(String(error));
                  const collected = collect(stderrChunks, stderrBytes, spawnError.message);
                  stderrBytes = collected.bytes;
                  stderrTruncated ||= collected.truncated;
                  requestedStatus = 'cancelled';
                }
              }
              if (requestedStatus) beginEscalation();
            }
          };
          receiptStream.on('data', (chunk: Buffer | string) => {
            const next = `${containmentReceipt}${Buffer.from(chunk).toString('ascii')}`;
            if (Buffer.byteLength(next) > 2_048) {
              containmentReceiptOverflow = true;
              containmentReceipt = '';
            } else {
              containmentReceipt = next;
              advanceBroker();
            }
          });
        }
      } else if (processIdentity) {
        try {
          targetStarted = true;
          spawnNotified = true;
          request.onSpawn?.(processIdentity);
          if (request.signal?.aborted) {
            requestedStatus = 'cancelled';
            beginEscalation();
          }
        } catch (error) {
          spawnError = error instanceof Error ? error : new Error(String(error));
          const collected = collect(stderrChunks, stderrBytes, spawnError.message);
          stderrBytes = collected.bytes;
          stderrTruncated ||= collected.truncated;
          requestedStatus = 'cancelled';
          beginEscalation();
        }
      }
      child.stdout.on('data', (chunk: Buffer | string) => {
        const collected = collect(stdoutChunks, stdoutBytes, chunk);
        stdoutBytes = collected.bytes;
        stdoutTruncated ||= collected.truncated;
      });
      child.stderr.on('data', (chunk: Buffer | string) => {
        const collected = collect(stderrChunks, stderrBytes, chunk);
        stderrBytes = collected.bytes;
        stderrTruncated ||= collected.truncated;
      });
      child.once('error', (error) => {
        spawnError = error;
        const collected = collect(stderrChunks, stderrBytes, error.message);
        stderrBytes = collected.bytes;
        stderrTruncated ||= collected.truncated;
      });
      child.once('close', (code, signal) => {
        closeObserved = true;
        closeCode = code;
        closeSignal = signal;
        reapEvidence = confirmContainmentReaped();
        if (reapEvidence) finish(code, signal);
        else beginEscalation();
      });
      timeoutTimer = setTimer(() => terminate('timed_out'), validated.timeoutMs);
      if (request.signal?.aborted) abort();
      else request.signal?.addEventListener('abort', abort, { once: true });
    });
  };
}

type TrustedWorkflowExecutableProfile = Readonly<{
  profileId: 'echo' | 'pwd' | 'sleep' | 'true' | 'false';
  executablePaths: readonly string[];
  validateArgs: (args: readonly string[]) => boolean;
}>;

const TRUSTED_WORKFLOW_EXECUTABLE_PROFILES: readonly TrustedWorkflowExecutableProfile[] =
  Object.freeze([
    Object.freeze({
      profileId: 'echo',
      executablePaths: Object.freeze(['/usr/bin/echo', '/bin/echo']),
      validateArgs: (_args: readonly string[]) => true,
    }),
    Object.freeze({
      profileId: 'pwd',
      executablePaths: Object.freeze(['/usr/bin/pwd', '/bin/pwd']),
      validateArgs: (args: readonly string[]) => args.length === 0,
    }),
    Object.freeze({
      profileId: 'sleep',
      executablePaths: Object.freeze(['/usr/bin/sleep', '/bin/sleep']),
      validateArgs: (args: readonly string[]) =>
        args.length === 1 && /^(?:0|[1-9]\d*)$/.test(args[0]!),
    }),
    Object.freeze({
      profileId: 'true',
      executablePaths: Object.freeze(['/usr/bin/true', '/bin/true']),
      validateArgs: (args: readonly string[]) => args.length === 0,
    }),
    Object.freeze({
      profileId: 'false',
      executablePaths: Object.freeze(['/usr/bin/false', '/bin/false']),
      validateArgs: (args: readonly string[]) => args.length === 0,
    }),
  ]);

function resolveTrustedWorkflowExecutable(
  stepId: string,
  requestedExecutable: string,
  args: readonly string[],
): string {
  const requestedProfile = path.isAbsolute(requestedExecutable)
    ? null
    : TRUSTED_WORKFLOW_EXECUTABLE_PROFILES.find(
        (profile) => profile.profileId === requestedExecutable,
      );
  const requestedCanonical = path.isAbsolute(requestedExecutable)
    ? fs.realpathSync(requestedExecutable)
    : null;
  const profile =
    requestedProfile ??
    TRUSTED_WORKFLOW_EXECUTABLE_PROFILES.find((candidate) =>
      candidate.executablePaths.some((executablePath) => {
        try {
          return fs.realpathSync(executablePath) === requestedCanonical;
        } catch {
          return false;
        }
      }),
    );
  if (!profile || !profile.validateArgs(args)) {
    throw new Error(
      `workflow step ${stepId} is not authorized by an exact trusted executable profile`,
    );
  }
  for (const executablePath of profile.executablePaths) {
    try {
      fs.accessSync(executablePath, fs.constants.X_OK);
      const canonical = fs.realpathSync(executablePath);
      if (requestedCanonical === null || canonical === requestedCanonical) return canonical;
    } catch {
      // Continue through the profile's fixed system paths.
    }
  }
  throw new Error(`workflow trusted executable profile is unavailable: ${profile.profileId}`);
}

function parseWorkflowArgv(command: string): string[] {
  if (/[\n\r\0;&|<>`$]/.test(command))
    throw new Error('workflow step contains shell syntax; only direct argv commands are supported');
  const argv: string[] = [];
  let token = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;
  const push = () => {
    if (token.length > 0) {
      argv.push(token);
      token = '';
    }
  };
  for (const character of command.trim()) {
    if (escaped) {
      token += character;
      escaped = false;
      continue;
    }
    if (character === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (character === quote) quote = null;
      else token += character;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (/\s/.test(character)) push();
    else token += character;
  }
  if (escaped || quote) throw new Error('workflow step contains an unterminated quote or escape');
  push();
  if (argv.length === 0) throw new Error('workflow step command is empty');
  return argv;
}

type PreparedWorkflowStep = Readonly<{
  step: Workflow['steps'][number];
  argv: readonly string[];
  cwd: string;
  launchIdentity: OneShotLaunchIdentity;
}>;

type DurableStepRunRecord =
  | Readonly<{
      id: string;
      run: string;
      cwd: string;
      state: 'reserved';
      launchIdentity: OneShotLaunchIdentity;
    }>
  | Readonly<{
      id: string;
      run: string;
      cwd: string;
      state: 'broker_ready';
      launchIdentity: OneShotLaunchIdentity;
      brokerAuthority: OneShotBrokerAuthority;
    }>
  | Readonly<{
      id: string;
      run: string;
      cwd: string;
      state: 'running';
      launchIdentity: OneShotLaunchIdentity;
      brokerAuthority: OneShotBrokerAuthority;
      processIdentity: OneShotProcessIdentity;
    }>
  | (Omit<StepRunRecord, 'status'> &
      Readonly<{
        state: 'terminal';
        status: StepRunRecord['status'] | 'cleanup_blocked';
        launchIdentity: OneShotLaunchIdentity;
        brokerAuthority: OneShotBrokerAuthority | null;
        processIdentity: OneShotProcessIdentity | null;
        oneShotResult: OneShotProcessResult;
      }>);

export type DurableWorkflowRunRecord = Omit<WorkflowRunRecord, 'steps' | 'status'> &
  Readonly<{
    status: WorkflowRunRecord['status'] | 'cleanup_blocked';
    steps: readonly DurableStepRunRecord[];
    cleanupBlocked?: true;
  }>;
function describeWorkflowError(error: unknown): string {
  if (!(error instanceof AggregateError)) {
    return error instanceof Error ? error.message : String(error);
  }
  return [error.message, ...error.errors.map((cause) => describeWorkflowError(cause))].join(
    '; caused by: ',
  );
}

async function runStep(
  prepared: PreparedWorkflowStep,
  signal: AbortSignal,
  onTransition: (record: DurableStepRunRecord) => void | Promise<void>,
): Promise<DurableStepRunRecord> {
  let executableFd: number | null = null;
  let cwdFd: number | null = null;
  let brokerAuthority: OneShotBrokerAuthority | null = null;
  let result: OneShotProcessResult | null = null;
  let operationError: unknown = null;
  let operationFailed = false;
  try {
    executableFd = fs.openSync(prepared.argv[0]!, 'r');
    cwdFd = fs.openSync(prepared.cwd, 'r');
    const executableStat = fs.fstatSync(executableFd, { bigint: true });
    const cwdStat = fs.fstatSync(cwdFd, { bigint: true });
    const currentIdentity = {
      executable: exactExecutableIdentity(executableStat, executableFd),
      cwd: exactFileIdentity(cwdStat),
    };
    if (
      !executableStat.isFile() ||
      !cwdStat.isDirectory() ||
      JSON.stringify(currentIdentity) !== JSON.stringify(prepared.launchIdentity)
    ) {
      throw new Error(`workflow step ${prepared.step.id} launch authority changed after preflight`);
    }
    result = await createArgvOneShotRunner()({
      argv: prepared.argv,
      cwd: prepared.cwd,
      allowedCwds: [prepared.cwd],
      env: {},
      envAllowlist: [],
      timeoutMs: prepared.step.timeoutMs ?? 300_000,
      killGraceMs: 2_000,
      signal,
      launchAuthority: Object.freeze({
        executableFd,
        cwdFd,
        identity: prepared.launchIdentity,
      }),
      onBrokerReady: async (authority) => {
        const validated = validateOneShotBrokerAuthority(authority);
        brokerAuthority = validated;
        await onTransition(
          Object.freeze({
            id: prepared.step.id,
            run: prepared.step.run,
            cwd: prepared.cwd,
            state: 'broker_ready',
            launchIdentity: prepared.launchIdentity,
            brokerAuthority: validated,
          }),
        );
      },
      onSpawn: (processIdentity) => {
        const validated = validateOneShotProcessIdentity(processIdentity);
        if (
          !brokerAuthority ||
          JSON.stringify(validated) !== JSON.stringify(brokerAuthority.processIdentity)
        ) {
          throw new Error(
            `workflow step ${prepared.step.id} started without exact durable broker authority`,
          );
        }
        void onTransition(
          Object.freeze({
            id: prepared.step.id,
            run: prepared.step.run,
            cwd: prepared.cwd,
            state: 'running',
            launchIdentity: prepared.launchIdentity,
            brokerAuthority,
            processIdentity: validated,
          }),
        );
      },
    });
  } catch (error) {
    operationFailed = true;
    operationError = error;
  }

  let terminalRecord: DurableStepRunRecord | null = null;
  if (!operationFailed) {
    if (!result) {
      operationFailed = true;
      operationError = new Error(`workflow step ${prepared.step.id} completed without a result`);
    } else {
      terminalRecord = Object.freeze({
        id: prepared.step.id,
        run: prepared.step.run,
        cwd: prepared.cwd,
        state: 'terminal',
        launchIdentity: prepared.launchIdentity,
        brokerAuthority,
        processIdentity: result.processIdentity,
        status:
          result.status === 'success'
            ? 'success'
            : result.status === 'timed_out'
              ? 'timeout'
              : result.status === 'cleanup_failed'
                ? 'cleanup_blocked'
                : 'failed',
        exitCode: result.exitCode,
        startedAt: result.startedAt,
        finishedAt: result.finishedAt,
        durationMs: result.durationMs,
        stdout: result.stdout,
        stderr: result.stderr,
        oneShotResult: result,
      });
      try {
        await onTransition(terminalRecord);
      } catch (error) {
        operationFailed = true;
        operationError = error;
      }
    }
  }

  const cleanupErrors: unknown[] = [];
  for (const descriptor of [cwdFd, executableFd]) {
    if (descriptor === null) continue;
    try {
      fs.closeSync(descriptor);
    } catch (error) {
      cleanupErrors.push(error);
    }
  }
  if (operationFailed || cleanupErrors.length > 0) {
    const errors = [...(operationFailed ? [operationError] : []), ...cleanupErrors];
    if (errors.length === 1) throw errors[0];
    throw new AggregateError(
      errors,
      `workflow step ${prepared.step.id} failed and descriptor cleanup was incomplete`,
    );
  }
  if (terminalRecord === null)
    throw new Error(`workflow step ${prepared.step.id} completed without a terminal record`);
  return terminalRecord;
}

function descriptorHasShebang(descriptor: number): boolean {
  const prefix = Buffer.alloc(2);
  return (
    fs.readSync(descriptor, prefix, 0, prefix.length, 0) === prefix.length &&
    prefix[0] === 0x23 &&
    prefix[1] === 0x21
  );
}

function terminalStepHasExactCleanupProof(step: Record<string, unknown>): boolean {
  try {
    const resultValue = step.oneShotResult;
    if (!resultValue || typeof resultValue !== 'object' || Array.isArray(resultValue)) return false;
    const result = resultValue as Record<string, unknown>;
    const expectedResultKeys = [
      'allowedCwds',
      'argv',
      'cwd',
      'durationMs',
      'env',
      'envAllowlist',
      'exitCode',
      'finishedAt',
      'killGraceMs',
      'launchIdentity',
      'leaked',
      'maxOutputBytes',
      'noStartEvidence',
      'observedSignal',
      'processIdentity',
      'reapEvidence',
      'signal',
      'signalAttempts',
      'startedAt',
      'status',
      'stderr',
      'stderrTruncated',
      'stdout',
      'stdoutTruncated',
      'targetStarted',
      'terminationSignals',
      'timeoutMs',
      'treeReaped',
    ].sort();
    if (
      JSON.stringify(Reflect.ownKeys(result).map(String).sort()) !==
      JSON.stringify(expectedResultKeys)
    ) {
      return false;
    }
    if (
      !Array.isArray(result.argv) ||
      !result.argv.every((item) => typeof item === 'string') ||
      typeof result.cwd !== 'string' ||
      !Array.isArray(result.allowedCwds) ||
      !result.allowedCwds.every((item) => typeof item === 'string') ||
      !result.allowedCwds.includes(result.cwd) ||
      result.env === null ||
      typeof result.env !== 'object' ||
      Array.isArray(result.env) ||
      !Object.values(result.env).every((item) => typeof item === 'string') ||
      !Array.isArray(result.envAllowlist) ||
      !result.envAllowlist.every((item) => typeof item === 'string') ||
      !['success', 'failed', 'timed_out', 'cancelled', 'spawn_error', 'cleanup_failed'].includes(
        String(result.status),
      ) ||
      (result.exitCode !== null && !Number.isSafeInteger(result.exitCode)) ||
      (result.signal !== null && typeof result.signal !== 'string') ||
      typeof result.stdout !== 'string' ||
      typeof result.stderr !== 'string' ||
      typeof result.stdoutTruncated !== 'boolean' ||
      typeof result.stderrTruncated !== 'boolean' ||
      typeof result.startedAt !== 'string' ||
      !Number.isFinite(Date.parse(result.startedAt)) ||
      typeof result.finishedAt !== 'string' ||
      !Number.isFinite(Date.parse(result.finishedAt)) ||
      !Number.isSafeInteger(result.durationMs) ||
      (result.durationMs as number) < 0 ||
      !Number.isSafeInteger(result.timeoutMs) ||
      (result.timeoutMs as number) < 1 ||
      !Number.isSafeInteger(result.killGraceMs) ||
      (result.killGraceMs as number) < 0 ||
      !Number.isSafeInteger(result.maxOutputBytes) ||
      (result.maxOutputBytes as number) < 1 ||
      !Array.isArray(result.terminationSignals) ||
      !result.terminationSignals.every((item) => item === 'SIGTERM' || item === 'SIGKILL') ||
      !Array.isArray(result.signalAttempts) ||
      (result.observedSignal !== null && typeof result.observedSignal !== 'string') ||
      result.treeReaped !== true ||
      result.leaked !== false ||
      typeof result.targetStarted !== 'boolean' ||
      result.status === 'cleanup_failed' ||
      result.cwd !== step.cwd
    ) {
      return false;
    }
    const attempts = result.signalAttempts.map((value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new Error('invalid signal attempt');
      const attempt = value as Record<string, unknown>;
      if (
        JSON.stringify(Reflect.ownKeys(attempt).map(String).sort()) !==
          JSON.stringify(['accepted', 'signal']) ||
        (attempt.signal !== 'SIGTERM' && attempt.signal !== 'SIGKILL') ||
        typeof attempt.accepted !== 'boolean'
      ) {
        throw new Error('invalid signal attempt');
      }
      return attempt.signal;
    });
    if (JSON.stringify(attempts) !== JSON.stringify(result.terminationSignals)) return false;

    const launchIdentity = validateOneShotLaunchIdentity(
      result.launchIdentity,
      'oneShotResult.launchIdentity',
    );
    const stepLaunchIdentity = validateOneShotLaunchIdentity(
      step.launchIdentity,
      'step.launchIdentity',
    );
    if (JSON.stringify(launchIdentity) !== JSON.stringify(stepLaunchIdentity)) return false;

    if (result.processIdentity === null) {
      return (
        result.status === 'spawn_error' &&
        step.processIdentity === null &&
        step.brokerAuthority === null &&
        result.reapEvidence === null &&
        result.noStartEvidence === null &&
        result.targetStarted === false
      );
    }
    const processIdentity = validateOneShotProcessIdentity(
      result.processIdentity,
      'oneShotResult.processIdentity',
    );
    const stepProcessIdentity = validateOneShotProcessIdentity(
      step.processIdentity,
      'step.processIdentity',
    );
    const brokerAuthority = validateOneShotBrokerAuthority(
      step.brokerAuthority,
      'step.brokerAuthority',
    );
    if (
      JSON.stringify(processIdentity) !== JSON.stringify(stepProcessIdentity) ||
      JSON.stringify(processIdentity) !== JSON.stringify(brokerAuthority.processIdentity)
    ) {
      return false;
    }
    const reapEvidence = validateOneShotReapEvidence(
      result.reapEvidence,
      processIdentity,
      'oneShotResult.reapEvidence',
    );
    if (reapEvidence.containmentId !== brokerAuthority.containmentId) return false;
    if (result.targetStarted === true) return result.noStartEvidence === null;
    const noStartEvidence = validateOneShotNoStartEvidence(
      result.noStartEvidence,
      processIdentity,
      'oneShotResult.noStartEvidence',
    );
    return noStartEvidence.containmentId === brokerAuthority.containmentId;
  } catch {
    return false;
  }
}

function durableRecordHasUnreapedCleanup(candidate: Record<string, unknown>): boolean {
  if (!Array.isArray(candidate.steps)) return true;
  return candidate.steps.some((step) => {
    if (!step || typeof step !== 'object') return true;
    const durableStep = step as Record<string, unknown>;
    if (durableStep.state === 'reserved') return false;
    if (durableStep.state !== 'terminal') return true;
    return !terminalStepHasExactCleanupProof(durableStep);
  });
}

function reservedStepIsWellFormed(step: Record<string, unknown>): boolean {
  if (
    JSON.stringify(Reflect.ownKeys(step).map(String).sort()) !==
    JSON.stringify(['cwd', 'id', 'launchIdentity', 'run', 'state'])
  ) {
    return false;
  }
  if (
    step.state !== 'reserved' ||
    typeof step.id !== 'string' ||
    typeof step.run !== 'string' ||
    typeof step.cwd !== 'string'
  ) {
    return false;
  }
  try {
    validateOneShotLaunchIdentity(step.launchIdentity, 'step.launchIdentity');
    return true;
  } catch {
    return false;
  }
}

function reconciledTerminalWorkflowStatus(steps: readonly unknown[]): 'success' | 'failed' | null {
  let hasReservedStep = false;
  let workflowFailed = false;
  for (const value of steps) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const step = value as Record<string, unknown>;
    if (step.state === 'reserved') {
      if (!reservedStepIsWellFormed(step)) return null;
      hasReservedStep = true;
      continue;
    }
    if (step.state !== 'terminal' || !terminalStepHasExactCleanupProof(step)) return null;
    const result = step.oneShotResult as Record<string, unknown>;
    const expectedStatus =
      result.status === 'success'
        ? 'success'
        : result.status === 'timed_out'
          ? 'timeout'
          : 'failed';
    if (step.status !== expectedStatus) return null;
    if (expectedStatus !== 'success') workflowFailed = true;
  }
  return workflowFailed || hasReservedStep || steps.length === 0 ? 'failed' : 'success';
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
  );
}

function throwDurableWriteErrors(errors: readonly unknown[], message: string): never {
  if (errors.length === 1) throw errors[0];
  throw new AggregateError(errors, message, { cause: errors[0] });
}

function collectTemporaryCleanupError(temporary: string, errors: unknown[]): void {
  try {
    fs.unlinkSync(temporary);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') errors.push(error);
  }
}

function durableWriteRunRecord(config: ZigrixConfig, filePath: string, record: unknown): void {
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const descriptor = fs.openSync(temporary, 'wx', 0o600);
  const preparationErrors: unknown[] = [];
  try {
    fs.writeFileSync(
      descriptor,
      `${JSON.stringify(record, null, config.runtime.jsonIndent)}\n`,
      'utf8',
    );
    fs.fsyncSync(descriptor);
  } catch (error) {
    preparationErrors.push(error);
  }
  try {
    fs.closeSync(descriptor);
  } catch (error) {
    preparationErrors.push(error);
  }
  if (preparationErrors.length > 0) {
    collectTemporaryCleanupError(temporary, preparationErrors);
    throwDurableWriteErrors(preparationErrors, 'Durable run record preparation and cleanup failed');
  }

  try {
    fs.renameSync(temporary, filePath);
  } catch (error) {
    const publicationErrors: unknown[] = [error];
    collectTemporaryCleanupError(temporary, publicationErrors);
    throwDurableWriteErrors(publicationErrors, 'Durable run record publication and cleanup failed');
  }

  const directory = fs.openSync(path.dirname(filePath), 'r');
  const directoryErrors: unknown[] = [];
  try {
    fs.fsyncSync(directory);
  } catch (error) {
    directoryErrors.push(error);
  }
  try {
    fs.closeSync(directory);
  } catch (error) {
    directoryErrors.push(error);
  }
  if (directoryErrors.length > 0) {
    throwDurableWriteErrors(
      directoryErrors,
      'Durable run record directory sync and cleanup failed',
    );
  }
}

function syncRunDirectory(directoryPath: string): void {
  const descriptor = fs.openSync(
    directoryPath,
    fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0),
  );
  const errors: unknown[] = [];
  try {
    fs.fsyncSync(descriptor);
  } catch (error) {
    errors.push(error);
  }
  try {
    fs.closeSync(descriptor);
  } catch (error) {
    errors.push(error);
  }
  if (errors.length > 0) {
    throwDurableWriteErrors(errors, 'Durable run directory sync and descriptor cleanup failed');
  }
}

function cleanupRunReservation(filePath: string, directoryPath: string, errors: unknown[]): void {
  try {
    fs.unlinkSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') errors.push(error);
  }
  try {
    syncRunDirectory(directoryPath);
  } catch (error) {
    errors.push(error);
  }
}

function durableCreateRunReservation(
  config: ZigrixConfig,
  filePath: string,
  record: unknown,
): boolean {
  let descriptor: number;
  try {
    descriptor = fs.openSync(
      filePath,
      fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_EXCL |
        (fs.constants.O_NOFOLLOW ?? 0),
      0o600,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }

  const preparationErrors: unknown[] = [];
  try {
    fs.writeFileSync(
      descriptor,
      `${JSON.stringify(record, null, config.runtime.jsonIndent)}\n`,
      'utf8',
    );
    fs.fsyncSync(descriptor);
  } catch (error) {
    preparationErrors.push(error);
  }
  try {
    fs.closeSync(descriptor);
  } catch (error) {
    preparationErrors.push(error);
  }
  if (preparationErrors.length > 0) {
    cleanupRunReservation(filePath, path.dirname(filePath), preparationErrors);
    throwDurableWriteErrors(
      preparationErrors,
      'Durable run reservation preparation and cleanup failed',
    );
  }

  try {
    syncRunDirectory(path.dirname(filePath));
  } catch (error) {
    const publicationErrors: unknown[] = [error];
    cleanupRunReservation(filePath, path.dirname(filePath), publicationErrors);
    throwDurableWriteErrors(
      publicationErrors,
      'Durable run reservation publication and cleanup failed',
    );
  }
  return true;
}

function canonicalRunsDirectory(configuredRunsDir: string): string {
  const requested = path.resolve(configuredRunsDir);
  fs.mkdirSync(requested, { recursive: true });
  const requestedEntry = fs.lstatSync(requested, { bigint: true });
  if (requestedEntry.isSymbolicLink() || !requestedEntry.isDirectory()) {
    throw new Error('workflow runs directory must be a direct directory');
  }
  const canonical = fs.realpathSync.native(requested);
  const canonicalEntry = fs.lstatSync(canonical, { bigint: true });
  if (
    !canonicalEntry.isDirectory() ||
    canonicalEntry.dev !== requestedEntry.dev ||
    canonicalEntry.ino !== requestedEntry.ino
  ) {
    throw new Error('workflow runs directory does not have one canonical directory identity');
  }
  return canonical;
}

function workflowAdmissionLockPath(runsDir: string, workflowPath: string): string {
  const digest = createHash('sha256')
    .update('zigrix.workflow-admission.v1\0', 'utf8')
    .update(runsDir, 'utf8')
    .update('\0', 'utf8')
    .update(workflowPath, 'utf8')
    .digest('hex');
  return path.join(runsDir, `.workflow-admission-${digest}.lock`);
}

function workflowAdmissionLockRecoveryIsSafe(runsDir: string): boolean {
  try {
    const entry = fs.lstatSync(runsDir);
    return (
      entry.isDirectory() && !entry.isSymbolicLink() && fs.realpathSync.native(runsDir) === runsDir
    );
  } catch {
    return false;
  }
}

type WorkflowOwnerAuthority = Readonly<{
  processIdentity: Readonly<{
    bootId: string;
    pid: number;
    startToken: string;
  }>;
  instanceNonce: string;
}>;

type ActiveWorkflowOwnershipWitness = Readonly<{
  runId: string;
  workflowPath: string;
  ownerAuthority: WorkflowOwnerAuthority;
}>;

const WORKFLOW_PROCESS_INSTANCE_NONCE = randomBytes(32).toString('hex');
const activeWorkflowOwnershipWitnesses = new Map<string, ActiveWorkflowOwnershipWitness>();

function validateWorkflowOwnerAuthority(value: unknown): WorkflowOwnerAuthority {
  if (
    !value ||
    typeof value !== 'object' ||
    JSON.stringify(Reflect.ownKeys(value).map(String).sort()) !==
      JSON.stringify(['instanceNonce', 'processIdentity'])
  ) {
    throw new Error(
      'workflow owner authority must contain exactly processIdentity and instanceNonce',
    );
  }
  const record = value as Record<string, unknown>;
  const processIdentity = record.processIdentity;
  if (
    !processIdentity ||
    typeof processIdentity !== 'object' ||
    JSON.stringify(Reflect.ownKeys(processIdentity).map(String).sort()) !==
      JSON.stringify(['bootId', 'pid', 'startToken'])
  ) {
    throw new Error(
      'workflow owner process identity must contain exactly bootId, pid, and startToken',
    );
  }
  const identity = processIdentity as Record<string, unknown>;
  const linuxStartToken =
    typeof identity.startToken === 'string'
      ? /^linux-proc-stat:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}):[1-9]\d*$/.exec(
          identity.startToken,
        )
      : null;
  if (
    typeof identity.bootId !== 'string' ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(identity.bootId) ||
    !Number.isSafeInteger(identity.pid) ||
    (identity.pid as number) < 1 ||
    typeof identity.startToken !== 'string' ||
    !(
      linuxStartToken?.[1] === identity.bootId ||
      /^darwin-proc-bsdinfo:[1-9]\d*:\d{6}$/.test(identity.startToken)
    ) ||
    typeof record.instanceNonce !== 'string' ||
    !/^[0-9a-f]{64}$/.test(record.instanceNonce)
  ) {
    throw new Error('workflow owner authority has malformed process identity or instance nonce');
  }
  return Object.freeze({
    processIdentity: Object.freeze({
      bootId: identity.bootId,
      pid: identity.pid as number,
      startToken: identity.startToken,
    }),
    instanceNonce: record.instanceNonce,
  });
}

function currentProcessAuthority(): WorkflowOwnerAuthority {
  let startToken = '';
  let bootId = '';
  if (process.platform === 'linux') {
    bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(bootId)) {
      throw new Error('Linux kernel boot identity is malformed');
    }
    const stat = fs.readFileSync(`/proc/${process.pid}/stat`, 'utf8');
    const startTicks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? '';
    if (!/^[1-9]\d*$/.test(startTicks)) {
      throw new Error('Linux kernel process birth identity is malformed');
    }
    startToken = `linux-proc-stat:${bootId}:${startTicks}`;
  } else if (process.platform === 'darwin') {
    bootId = execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .trim()
      .toLowerCase();
    startToken = darwinKernelProcessIdentity(process.pid).startToken;
  }
  if (
    !Number.isSafeInteger(process.pid) ||
    process.pid < 1 ||
    bootId.length === 0 ||
    startToken.length === 0
  ) {
    throw new Error('workflow durable authority cannot identify its owning process exactly');
  }
  return validateWorkflowOwnerAuthority({
    processIdentity: { bootId, pid: process.pid, startToken },
    instanceNonce: WORKFLOW_PROCESS_INSTANCE_NONCE,
  });
}

export async function runWorkflow(params: {
  config: ZigrixConfig;
  workflowPath: string;
  projectRoot?: string;
  signal?: AbortSignal;
}): Promise<{ record: DurableWorkflowRunRecord; savedPath: string }> {
  if (params.signal?.aborted) {
    throw new Error('workflow operation was aborted before durable run reservation');
  }
  const requestedWorkflowPath = path.resolve(params.workflowPath);
  const workflowPath = fs.realpathSync(requestedWorkflowPath);
  if (fs.lstatSync(requestedWorkflowPath).isSymbolicLink()) {
    throw new Error('workflow path must be a canonical non-symlink path');
  }
  const workflowDir = path.dirname(workflowPath);
  const trustedRoot = fs.realpathSync(path.resolve(params.projectRoot ?? workflowDir));
  if (!isWithin(trustedRoot, workflowPath))
    throw new Error('workflow path is outside the independently trusted project root');
  const raw = fs.readFileSync(workflowPath, 'utf8');
  const parsed = workflowSchema.parse(JSON.parse(raw)) as Workflow;
  const prepared: PreparedWorkflowStep[] = parsed.steps.map((step) => {
    if (step.cwd && path.isAbsolute(step.cwd))
      throw new Error(`workflow step ${step.id} cwd must be relative to the trusted root`);
    const requestedCwd = path.resolve(workflowDir, step.cwd ?? '.');
    if (!isWithin(trustedRoot, requestedCwd))
      throw new Error(`workflow step ${step.id} cwd escapes the trusted root`);
    const cwd = fs.realpathSync(requestedCwd);
    if (fs.lstatSync(requestedCwd).isSymbolicLink() || !isWithin(trustedRoot, cwd)) {
      throw new Error(
        `workflow step ${step.id} cwd must be a canonical non-symlink path inside the trusted root`,
      );
    }
    const argv = parseWorkflowArgv(step.run);
    const requestedExecutable = argv[0];
    argv[0] = resolveTrustedWorkflowExecutable(step.id, requestedExecutable, argv.slice(1));
    const executableDescriptor = fs.openSync(argv[0], 'r');
    let launchIdentity: OneShotLaunchIdentity;
    try {
      const executableStat = fs.fstatSync(executableDescriptor, { bigint: true });
      const cwdStat = fs.statSync(cwd, { bigint: true });
      if (!executableStat.isFile())
        throw new Error(`workflow step ${step.id} executable must be a regular file`);
      if (descriptorHasShebang(executableDescriptor)) {
        throw new Error(
          `workflow step ${step.id} shebang executables require an interpreter and script bound by descriptor`,
        );
      }
      launchIdentity = Object.freeze({
        executable: exactExecutableIdentity(executableStat, executableDescriptor),
        cwd: exactFileIdentity(cwdStat),
      });
    } finally {
      fs.closeSync(executableDescriptor);
    }
    return Object.freeze({ step, argv: Object.freeze(argv), cwd, launchIdentity });
  });

  const runsDir = canonicalRunsDirectory(params.config.paths.runsDir);
  const admissionLockPath = workflowAdmissionLockPath(runsDir, workflowPath);
  return await withFencedFileLock(
    admissionLockPath,
    {
      now: () => new Date(),
      recoverySafe: () => workflowAdmissionLockRecoveryIsSafe(runsDir),
      busyError: (message) => new Error(`workflow admission is busy: ${message}`),
      unsafeRecoveryError: (message) =>
        new Error(`workflow admission lock cannot be recovered safely: ${message}`),
    },
    async () => {
      if (params.signal?.aborted) {
        throw new Error('workflow operation was aborted before durable run reservation');
      }
      const startedAt = new Date();
      const ownerAuthority = currentProcessAuthority();
      for (const entry of fs.readdirSync(runsDir)) {
        if (!entry.endsWith('.json')) continue;
        const candidatePath = path.join(runsDir, entry);
        let candidate: Record<string, unknown>;
        try {
          candidate = JSON.parse(fs.readFileSync(candidatePath, 'utf8')) as Record<string, unknown>;
        } catch {
          throw new Error(
            `workflow restart reconciliation cannot validate durable run record ${entry}`,
          );
        }
        if (candidate.workflowPath !== workflowPath) continue;
        const candidateSteps = candidate.steps;
        if (candidate.status === 'running' && !Array.isArray(candidateSteps)) {
          throw new Error(
            `workflow restart reconciliation found malformed durable run record ${entry}`,
          );
        }
        let candidateOwnerAuthority: WorkflowOwnerAuthority | null = null;
        if (candidate.status === 'running') {
          try {
            candidateOwnerAuthority = validateWorkflowOwnerAuthority(candidate.ownerAuthority);
          } catch {
            // Legacy or malformed durable authority is never an ownership witness.
          }
          const activeWitness = activeWorkflowOwnershipWitnesses.get(candidatePath);
          if (
            candidate.cleanupBlocked !== true &&
            candidateOwnerAuthority !== null &&
            activeWitness !== undefined &&
            activeWitness.runId === candidate.runId &&
            activeWitness.workflowPath === candidate.workflowPath &&
            JSON.stringify(activeWitness.ownerAuthority) === JSON.stringify(candidateOwnerAuthority)
          ) {
            continue;
          }
        }
        if (
          candidate.status === 'cleanup_blocked' ||
          candidate.cleanupBlocked === true ||
          durableRecordHasUnreapedCleanup(candidate)
        ) {
          if (candidate.status !== 'cleanup_blocked' || candidate.cleanupBlocked !== true) {
            durableWriteRunRecord(params.config, candidatePath, {
              ...candidate,
              status: 'cleanup_blocked',
              cleanupBlocked: true,
              executionError: 'exact cleanup proof is required before workflow replay',
            });
          }
          throw new Error(
            `workflow cleanup is blocked by ${entry}; exact cleanup proof is required before replay`,
          );
        }
        if (candidate.status !== 'running') continue;
        if (!Array.isArray(candidateSteps)) {
          throw new Error(
            `workflow restart reconciliation found malformed durable run record ${entry}`,
          );
        }
        const reconciledStatus = reconciledTerminalWorkflowStatus(candidateSteps);
        if (reconciledStatus === null) {
          durableWriteRunRecord(params.config, candidatePath, {
            ...candidate,
            status: 'cleanup_blocked',
            cleanupBlocked: true,
            finishedAt: new Date().toISOString(),
            executionError:
              'restart found an incomplete workflow; exact cleanup proof is required before replay',
          });
          throw new Error(
            `workflow restart found incomplete durable authority in ${entry}; exact cleanup proof is required before replay`,
          );
        }
        const {
          cleanupBlocked: _cleanupBlocked,
          executionError: _executionError,
          ownerAuthority: _ownerAuthority,
          ...reconciledCandidate
        } = candidate;
        durableWriteRunRecord(params.config, candidatePath, {
          ...reconciledCandidate,
          status: reconciledStatus,
          finishedAt: new Date().toISOString(),
          ...(reconciledStatus === 'failed'
            ? {
                executionError:
                  candidateSteps.length === 0
                    ? 'reconciled reserved workflow before any step side effect'
                    : 'reconciled workflow after exact terminal cleanup proof',
              }
            : {}),
        });
      }
      let runId = '';
      let savedPath = '';
      const steps: DurableStepRunRecord[] = [];
      let runningRecord: {
        runId: string;
        workflowName: string;
        workflowPath: string;
        ownerAuthority: WorkflowOwnerAuthority;
        status: 'running';
        startedAt: string;
        finishedAt: null;
        durationMs: number;
        steps: DurableStepRunRecord[];
      };
      while (true) {
        runId = `run-${startedAt.toISOString().replace(/[:.]/g, '-')}-${randomUUID()}`;
        savedPath = path.join(runsDir, `${runId}.json`);
        runningRecord = {
          runId,
          workflowName: parsed.name,
          workflowPath,
          ownerAuthority,
          status: 'running',
          startedAt: startedAt.toISOString(),
          finishedAt: null,
          durationMs: 0,
          steps,
        };
        if (durableCreateRunReservation(params.config, savedPath, runningRecord)) break;
      }
      activeWorkflowOwnershipWitnesses.set(
        savedPath,
        Object.freeze({
          runId,
          workflowPath,
          ownerAuthority,
        }),
      );
      let executionPhaseCompleted = false;

      const controller = new AbortController();
      const abortFromCaller = () => controller.abort(params.signal?.reason);
      const abortFromProcess = () => controller.abort('workflow process interrupted');
      if (params.signal?.aborted) abortFromCaller();
      else params.signal?.addEventListener('abort', abortFromCaller, { once: true });
      process.once('SIGINT', abortFromProcess);
      process.once('SIGTERM', abortFromProcess);

      let overallStatus: 'success' | 'failed' | 'cleanup_blocked' = 'success';
      let executionError: string | null = null;
      try {
        for (const step of prepared) {
          const index = steps.length;
          steps.push(
            Object.freeze({
              id: step.step.id,
              run: step.step.run,
              cwd: step.cwd,
              state: 'reserved',
              launchIdentity: step.launchIdentity,
            }),
          );
          durableWriteRunRecord(params.config, savedPath, {
            ...runningRecord,
            durationMs: Math.max(0, Date.now() - startedAt.getTime()),
            steps,
          });
          try {
            const result = await runStep(step, controller.signal, (transition) => {
              steps[index] = transition;
              durableWriteRunRecord(params.config, savedPath, {
                ...runningRecord,
                durationMs: Math.max(0, Date.now() - startedAt.getTime()),
                steps,
              });
            });
            steps[index] = result;
            if (result.state !== 'terminal') {
              overallStatus = 'failed';
            } else if (result.status === 'cleanup_blocked') {
              overallStatus = 'cleanup_blocked';
            } else if (result.status !== 'success') {
              overallStatus = 'failed';
            }
          } catch (error) {
            const interrupted = steps[index]!;
            const cleanupProven =
              interrupted.state === 'terminal' &&
              interrupted.oneShotResult.status !== 'cleanup_failed' &&
              interrupted.oneShotResult.treeReaped === true;
            overallStatus =
              interrupted.state !== 'reserved' && !cleanupProven ? 'cleanup_blocked' : 'failed';
            executionError = describeWorkflowError(error);
          }
          durableWriteRunRecord(params.config, savedPath, {
            ...runningRecord,
            status: overallStatus === 'success' ? 'running' : overallStatus,
            durationMs: Math.max(0, Date.now() - startedAt.getTime()),
            steps,
            ...(overallStatus === 'cleanup_blocked' ? { cleanupBlocked: true as const } : {}),
            ...(executionError === null ? {} : { executionError }),
          });
          if (overallStatus !== 'success') break;
        }
        executionPhaseCompleted = true;
      } finally {
        params.signal?.removeEventListener('abort', abortFromCaller);
        process.removeListener('SIGINT', abortFromProcess);
        process.removeListener('SIGTERM', abortFromProcess);
        if (!executionPhaseCompleted) activeWorkflowOwnershipWitnesses.delete(savedPath);
      }

      const finishedAt = new Date();
      const record: DurableWorkflowRunRecord = {
        runId,
        workflowName: parsed.name,
        workflowPath,
        status: overallStatus,
        startedAt: startedAt.toISOString(),
        finishedAt: finishedAt.toISOString(),
        durationMs: finishedAt.getTime() - startedAt.getTime(),
        steps,
        ...(executionError === null ? {} : { executionError }),
        ...(overallStatus === 'cleanup_blocked' ? { cleanupBlocked: true as const } : {}),
      };
      try {
        durableWriteRunRecord(params.config, savedPath, record);
        return { record, savedPath };
      } finally {
        activeWorkflowOwnershipWitnesses.delete(savedPath);
      }
    },
  );
}

export function summarizeRun(
  record: Pick<
    DurableWorkflowRunRecord,
    'runId' | 'workflowName' | 'status' | 'durationMs' | 'steps'
  >,
): string {
  return [
    `runId: ${record.runId}`,
    `workflow: ${record.workflowName}`,
    `status: ${record.status}`,
    `steps: ${record.steps.length}`,
    `durationMs: ${record.durationMs}`,
  ].join('\n');
}
