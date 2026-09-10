import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

import { ActorContextAuthority, deriveActorAuthorityFloorFile, type IssueActorContextInput } from '../state/actor-context.js';
import { type ActorContext, type ControlPlaneOperation, expectExactKeys, expectRecord, expectString, validateActorContext, withCanonicalStoreLock, writeCanonicalJsonFileAtomic } from '../state/control-plane-schema.js';
import { readGoalRecord } from '../state/goals.js';
import { ensureBaseState, type ZigrixPaths } from '../state/paths.js';
import type { RuntimeControlPlaneCapabilityProvider, RuntimeControlPlaneCapabilityRequest } from './runtime-control-plane.js';

const ISSUER = 'zigrix-local-service-v1';
type Credentials = { schemaVersion: 1; kind: 'local_service_credentials'; secret: string };

function credentials(value: unknown): Credentials {
  const record = expectRecord(value, 'localServiceCredentials');
  expectExactKeys(record, ['schemaVersion', 'kind', 'secret'], [], 'localServiceCredentials');
  if (record.schemaVersion !== 1 || record.kind !== 'local_service_credentials') {
    throw new Error('unsupported local service credentials');
  }
  const secret = expectString(record.secret, 'localServiceCredentials.secret');
  if (!/^[0-9a-f]{64}$/.test(secret)) throw new Error('invalid local service secret');
  return { schemaVersion: 1, kind: 'local_service_credentials', secret };
}

function assertPrivate(file: string, directory = false): void {
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile())
    || (stat.mode & 0o077) !== 0
    || (process.getuid !== undefined && stat.uid !== process.getuid())) {
    throw new Error('local service authority must be an owner-only real ' + (directory ? 'directory' : 'file'));
  }
}

/** Trusted local service boundary; command bodies never provide actor identity. */
export class LocalServiceAuthority implements RuntimeControlPlaneCapabilityProvider {
  readonly actorAuthority: ActorContextAuthority;
  readonly credentialsPath: string;

  constructor(private readonly paths: ZigrixPaths, now: () => Date = () => new Date()) {
    ensureBaseState(paths);
    const directory = path.join(paths.baseDir, 'local-service');
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    assertPrivate(directory, true);
    this.credentialsPath = path.join(directory, 'credentials.json');
    const provisioned = withCanonicalStoreLock(path.join(paths.locksDir, 'local-service-provision.lock'), () => {
      if (!fs.existsSync(this.credentialsPath)) {
        writeCanonicalJsonFileAtomic(this.credentialsPath, {
          schemaVersion: 1, kind: 'local_service_credentials', secret: randomBytes(32).toString('hex'),
        }, credentials);
      }
      assertPrivate(this.credentialsPath);
      return credentials(JSON.parse(fs.readFileSync(this.credentialsPath, 'utf8')));
    });
    const nonceLedgerFile = path.join(directory, 'actor-nonces.json');
    this.actorAuthority = new ActorContextAuthority({
      issuers: { [ISSUER]: { secret: provisioned.secret, allowedActorKinds: ['administrator', 'coordinator', 'service'] } },
      nonceLedgerFile,
      authorityFloorFile: deriveActorAuthorityFloorFile(nonceLedgerFile),
      now,
    });
  }

  issue(request: RuntimeControlPlaneCapabilityRequest): ActorContext {
    const goal = readGoalRecord(this.paths, request.goalId);
    if (goal === null || goal.coordinatorBinding.coordinatorAgentId === null) {
      throw new Error('coordinator_binding_required');
    }
    return this.issueBound({
      issuer: ISSUER,
      actorKind: 'coordinator',
      principalId: goal.coordinatorBinding.coordinatorAgentId,
      bindingGeneration: goal.coordinatorBinding.bindingGeneration,
      goalId: request.goalId,
      allowedOperation: request.allowedOperation,
      operationId: request.operationId,
      ttlMs: 300_000,
    });
  }

  administrator(goalId: string, operation: ControlPlaneOperation, operationId: string, principalId = 'local-administrator'): ActorContext {
    const goal = readGoalRecord(this.paths, goalId);
    if (goal === null && operation !== 'create_goal') throw new Error('goal_not_found');
    return this.issueBound({
      issuer: ISSUER,
      actorKind: 'administrator',
      principalId,
      bindingGeneration: goal?.administratorBindingGeneration ?? 1,
      goalId,
      allowedOperation: operation,
      operationId,
      ttlMs: 300_000,
    });
  }

  private issueBound(input: IssueActorContextInput): ActorContext {
    const directory = path.join(this.paths.baseDir, 'local-service', 'attestations');
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    assertPrivate(directory, true);
    const key = createHash('sha256').update(input.operationId).digest('hex');
    const file = path.join(directory, key + '.json');
    return withCanonicalStoreLock(path.join(this.paths.locksDir, 'local-attestation-' + key + '.lock'), () => {
      if (fs.existsSync(file)) {
        assertPrivate(file);
        const existing = validateActorContext(JSON.parse(fs.readFileSync(file, 'utf8')));
        if (existing.issuer !== input.issuer || existing.goalId !== input.goalId || existing.operationId !== input.operationId
          || existing.allowedOperation !== input.allowedOperation || existing.actorKind !== input.actorKind
          || existing.principalId !== input.principalId || existing.bindingGeneration !== input.bindingGeneration) {
          throw new Error('actor_operation_scope_or_generation_changed');
        }
        return existing;
      }
      const actor = this.actorAuthority.issue(input);
      writeCanonicalJsonFileAtomic(file, actor, validateActorContext);
      return actor;
    });
  }
}
