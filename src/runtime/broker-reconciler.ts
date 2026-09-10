import fs from "node:fs";
import path from "node:path";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { execFileSync } from "node:child_process";
import { z } from "zod";
import {
  createArgvOneShotRunner, validateOneShotBrokerAuthority,
  type ArgvOneShotRunner, type OneShotBrokerAuthority,
} from "../runner/run.js";
import type { LocalProcessRestartReconciler } from "./local-process-adapter.js";

const envelopeSchema = z.object({ payload: z.string().max(8192), mac: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
const receiptSchema = z.object({
  version: z.literal(1),
  brokerAuthority: z.unknown().transform(value => validateOneShotBrokerAuthority(value)),
  phase: z.enum(["ready", "started", "cancelled-before-launch", "prestart-failed", "reaped"]),
  targetStarted: z.boolean(),
  noStartReason: z.enum(["cancelled_before_launch", "prestart_failed"]).nullable(),
  observedAt: z.iso.datetime(),
  backend: z.enum(["darwin-fork-sandbox", "posix-descendant-tracker"]),
}).strict().refine(value => {
  switch (value.phase) {
    case "ready": return !value.targetStarted && value.noStartReason === null;
    case "started": return value.targetStarted && value.noStartReason === null;
    case "cancelled-before-launch": return !value.targetStarted && value.noStartReason === "cancelled_before_launch";
    case "prestart-failed": return !value.targetStarted && value.noStartReason === "prestart_failed";
    case "reaped": return value.targetStarted ? value.noStartReason === null : value.noStartReason !== null;
  }
});
export type BrokerContainmentReceipt = Readonly<z.infer<typeof receiptSchema>>;

// The separate client can block while the caller owns the synchronous store lock.
// The broker runs independently, including after the original runner exits.
const CONTROL_CLIENT = String.raw`
import json, os, socket, sys
root, name, timeout = sys.argv[1:]
os.chdir(root)
with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
    client.settimeout(float(timeout))
    client.connect(name)
    client.sendall(sys.stdin.buffer.read(16384))
    response = bytearray()
    while b"\n" not in response and len(response) <= 16384:
        chunk = client.recv(16385 - len(response))
        if not chunk:
            break
        response.extend(chunk)
    if len(response) > 16384 or not response.endswith(b"\n"):
        raise RuntimeError("unbounded or incomplete broker response")
    sys.stdout.buffer.write(response)
`;

function protectedRead(file: string): Buffer {
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0
      || stat.nlink !== 1 || stat.size > 16384) throw new Error("broker file authority is malformed or weakened");
    return fs.readFileSync(descriptor);
  } finally { fs.closeSync(descriptor); }
}

export function createBrokerBackedOneShotRuntime(options: Readonly<{
  durableRoot: string;
  controlTimeoutMs?: number;
}>): Readonly<{
  runner: ArgvOneShotRunner;
  restartReconciler: LocalProcessRestartReconciler;
  inspectReceipt: (authority: OneShotBrokerAuthority) => BrokerContainmentReceipt | null;
  verifyProcessLive: (authority: OneShotBrokerAuthority) => boolean;
}> {
  if (process.platform !== "darwin" && process.platform !== "linux") throw new Error("exact POSIX broker is unavailable");
  const timeout = options.controlTimeoutMs ?? 5000;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 30000) throw new Error("controlTimeoutMs must be between 1 and 30000");
  if (typeof options.durableRoot !== "string" || options.durableRoot.length === 0) throw new Error("durableRoot is required");
  const requestedRoot = path.resolve(options.durableRoot);
  fs.mkdirSync(requestedRoot, { recursive: true, mode: 0o700 });
  const rootStat = fs.lstatSync(requestedRoot);
  const directory = fs.realpathSync(requestedRoot);
  const assertRoot = () => {
    const stat = fs.lstatSync(requestedRoot);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.()
      || (stat.mode & 0o077) !== 0 || stat.dev !== rootStat.dev || stat.ino !== rootStat.ino
      || fs.realpathSync(requestedRoot) !== directory) throw new Error("durableRoot must remain an owner-only real directory");
  };
  assertRoot();
  const keyPath = path.join(directory, ".broker-key");
  if (!fs.existsSync(keyPath)) {
    const temporary = path.join(directory, `.key-${randomBytes(16).toString("hex")}`);
    const descriptor = fs.openSync(temporary, "wx", 0o600);
    try {
      fs.writeFileSync(descriptor, randomBytes(32));
      fs.fsyncSync(descriptor);
      try { fs.linkSync(temporary, keyPath); }
      catch (error) { if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error; }
    } finally { fs.closeSync(descriptor); fs.unlinkSync(temporary); }
    const rootDescriptor = fs.openSync(directory, "r");
    try { fs.fsyncSync(rootDescriptor); } finally { fs.closeSync(rootDescriptor); }
  }
  const key = protectedRead(keyPath);
  if (key.length !== 32) throw new Error("broker authentication material is malformed");
  const authenticate = (value: unknown): unknown => {
    const envelope = envelopeSchema.parse(value);
    const expected = createHmac("sha256", key).update(envelope.payload).digest();
    if (!timingSafeEqual(expected, Buffer.from(envelope.mac, "hex"))) throw new Error("broker authentication failed");
    return JSON.parse(envelope.payload);
  };
  const readReceipt = (authority: OneShotBrokerAuthority): BrokerContainmentReceipt | null => {
    try {
      assertRoot();
      if (!timingSafeEqual(key, protectedRead(keyPath))) return null;
      // Containment names are generated UUIDs, never caller-controlled paths.
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(authority.containmentId)) return null;
      return Object.freeze(receiptSchema.parse(authenticate(JSON.parse(
        protectedRead(path.join(directory, `${authority.containmentId}.receipt`)).toString("utf8"),
      ))));
    } catch (error) {
      if (error instanceof Error) return null; // Untrusted or lost durable authority fails closed.
      throw error;
    }
  };
  const sameAuthority = (left: OneShotBrokerAuthority, right: OneShotBrokerAuthority) =>
    left.containmentId === right.containmentId && left.processIdentity.pid === right.processIdentity.pid
    && left.processIdentity.pgid === right.processIdentity.pgid && left.processIdentity.startToken === right.processIdentity.startToken;
  const inspectReceipt = (authority: OneShotBrokerAuthority): BrokerContainmentReceipt | null => {
    const receipt = readReceipt(authority);
    return receipt && sameAuthority(receipt.brokerAuthority, authority) ? receipt : null;
  };
  const control = (authority: OneShotBrokerAuthority, operation: "inspect" | "reap"):
    { receipt: BrokerContainmentReceipt; targetLive: boolean } | null => {
    try {
      const nonce = randomBytes(32).toString("hex");
      const payload = JSON.stringify({ authority, operation, nonce });
      const response = execFileSync("/usr/bin/python3", ["-I", "-c", CONTROL_CLIENT,
        directory, `${authority.containmentId}.sock`, String(timeout / 1000)], {
        input: `${JSON.stringify({ payload, mac: createHmac("sha256", key).update(payload).digest("hex") })}\n`,
        encoding: "utf8", timeout, maxBuffer: 16384,
        env: { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" }, stdio: ["pipe", "pipe", "ignore"],
      });
      const reply = z.object({ nonce: z.literal(nonce), receipt: envelopeSchema, targetLive: z.boolean().optional() }).strict().parse(authenticate(JSON.parse(response)));
      const receipt = receiptSchema.parse(authenticate(reply.receipt));
      return sameAuthority(receipt.brokerAuthority, authority) ? { receipt, targetLive: reply.targetLive === true } : null;
    } catch (error) {
      if (error instanceof Error) return null; // Timeout, unavailable broker, and bad authentication are unknown.
      throw error;
    }
  };
  const verifyProcessLive = (authority: OneShotBrokerAuthority): boolean => {
    if (inspectReceipt(authority)?.phase !== "started") return false;
    const observed = control(authority, "inspect");
    return observed?.receipt.phase === "started" && observed.targetLive;
  };
  const restartReconciler: LocalProcessRestartReconciler = Object.freeze({
    inspect(authority) {
      const receipt = readReceipt(authority);
      const status = !receipt ? "unknown" : !sameAuthority(receipt.brokerAuthority, authority) ? "mismatch"
        : receipt.phase === "reaped" || control(authority, "inspect") !== null
          || inspectReceipt(authority)?.phase === "reaped" ? "matching" : "unknown";
      return Object.freeze({ status, brokerAuthority: authority, observedAt: new Date().toISOString() });
    },
    reap(authority) {
      const before = inspectReceipt(authority);
      if (before && before.phase !== "reaped") control(authority, "reap");
      // The broker may publish completion and close between the first read and
      // connecting. Only authenticated durable proof, not socket loss, settles it.
      const receipt = before ? inspectReceipt(authority) : null;
      const observedAt = new Date().toISOString();
      return Object.freeze({
        status: receipt?.phase === "reaped" ? "reaped" : "unknown",
        brokerAuthority: authority, observedAt,
        reapEvidence: receipt?.phase === "reaped" ? Object.freeze({
          processIdentity: authority.processIdentity, containmentId: authority.containmentId,
          backend: receipt.backend, observedAt,
        }) : null,
      });
    },
  });
  const run = createArgvOneShotRunner({ brokerDurability: { directory, key } });
  const runner: ArgvOneShotRunner = async request => {
    assertRoot();
    if (!request.launchAuthority || !request.onBrokerReady) throw new Error("durable broker requires descriptor-bound launch authorization");
    for (const cwd of request.allowedCwds) {
      const relative = path.relative(fs.realpathSync(cwd), directory);
      if (relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) {
        throw new Error("durableRoot must be outside target worktrees");
      }
    }
    let authority: OneShotBrokerAuthority | null = null;
    const result = await run({ ...request, onBrokerReady(value: OneShotBrokerAuthority) {
      authority = value;
      if (inspectReceipt(value)?.phase !== "ready") throw new Error("broker ready receipt is unavailable");
      return request.onBrokerReady(value);
    } });
    if (authority && inspectReceipt(authority)?.phase === "reaped") {
      return result.noStartEvidence?.reason === "cancelled_before_launch" && result.status === "success"
        ? Object.freeze({ ...result, status: "cancelled" }) : result;
    }
    return Object.freeze({ ...result, status: "cleanup_failed", treeReaped: false, leaked: true,
      reapEvidence: null, noStartEvidence: null });
  };
  return Object.freeze({ runner, restartReconciler, inspectReceipt, verifyProcessLive });
}
