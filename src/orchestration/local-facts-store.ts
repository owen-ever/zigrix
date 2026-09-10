import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { writeCanonicalJsonFileAtomic, withCanonicalStoreLock } from '../state/control-plane-schema.js';
import { readGoalRecord } from '../state/goals.js';
import type { ZigrixPaths } from '../state/paths.js';
import { canonicalDispatchFactsReceiptContent, type CanonicalDispatchFacts } from './dispatch.js';
import type { CanonicalDispatchFactsReceipt, CanonicalDispatchFactsReceiptStore } from './canonical-runtime.js';

type StoredFacts = {
  schemaVersion: 1;
  kind: 'local_complete_dispatch_facts';
  facts: CanonicalDispatchFacts;
  receipt: CanonicalDispatchFactsReceipt;
};

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value, null, 2) + '\n').digest('hex');
}

/** Content-addressed receipts avoid read/modify/write loss across Goals. */
export class LocalFactsReceiptStore implements CanonicalDispatchFactsReceiptStore {
  private readonly directory: string;
  private readonly authorityId: string;
  private readonly directoryIdentity: string;

  constructor(private readonly paths: ZigrixPaths) {
    this.directory = path.join(paths.baseDir, 'local-service', 'facts');
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(this.directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) {
      throw new Error('facts store must be an owner-only real directory');
    }
    this.directoryIdentity = stat.dev + ':' + stat.ino;
    this.authorityId = 'local-facts:' + hash({ path: fs.realpathSync(this.directory), identity: this.directoryIdentity });
  }

  getCompositionIdentity() {
    const stat = fs.lstatSync(this.directory);
    if (stat.dev + ':' + stat.ino !== this.directoryIdentity || stat.isSymbolicLink()) {
      throw new Error('facts store authority was replaced');
    }
    return Object.freeze({
      kind: 'canonical-facts-store' as const,
      authorityId: this.authorityId,
      baseDir: fs.realpathSync(this.paths.baseDir),
      durableStorePath: this.directory,
    });
  }

  record(facts: CanonicalDispatchFacts): CanonicalDispatchFactsReceipt {
    const current = readGoalRecord(this.paths, facts.goal.goalId);
    if (current === null || hash(current) !== hash(facts.goal)) throw new Error('stale_complete_facts');
    const receipt: CanonicalDispatchFactsReceipt = {
      receiptId: 'facts-' + facts.snapshotHash,
      authorityId: this.getCompositionIdentity().authorityId,
      ...canonicalDispatchFactsReceiptContent(facts),
    };
    const stored: StoredFacts = { schemaVersion: 1, kind: 'local_complete_dispatch_facts', facts, receipt };
    return withCanonicalStoreLock(path.join(this.paths.locksDir, 'local-facts-' + facts.snapshotHash + '.lock'), () => {
      const file = this.file(facts.snapshotHash);
      if (fs.existsSync(file)) {
        const existing = this.read(facts.snapshotHash);
        if (hash(existing) !== hash(stored)) throw new Error('facts receipt replay changed content');
      } else {
        writeCanonicalJsonFileAtomic(file, stored, (value) => this.validate(value, facts.snapshotHash));
      }
      return receipt;
    });
  }

  readCompleteFactsReceipt(snapshotHash: string): CanonicalDispatchFactsReceipt | null {
    this.getCompositionIdentity();
    const file = this.file(snapshotHash);
    return fs.existsSync(file) ? this.read(snapshotHash).receipt : null;
  }

  private file(snapshotHash: string): string {
    if (!/^[0-9a-f]{64}$/.test(snapshotHash)) throw new Error('invalid facts snapshot hash');
    return path.join(this.directory, snapshotHash + '.json');
  }

  private read(snapshotHash: string): StoredFacts {
    const file = this.file(snapshotHash);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) throw new Error('invalid facts receipt file');
    return this.validate(JSON.parse(fs.readFileSync(file, 'utf8')), snapshotHash);
  }

  private validate(value: unknown, snapshotHash: string): StoredFacts {
    const stored = value as StoredFacts;
    if (stored === null || typeof stored !== 'object' || stored.schemaVersion !== 1
      || stored.kind !== 'local_complete_dispatch_facts' || !stored.facts || !stored.receipt
      || stored.facts.snapshotHash !== snapshotHash || stored.receipt.authorityId !== this.authorityId
      || stored.receipt.receiptId !== 'facts-' + snapshotHash) throw new Error('corrupt_complete_facts_receipt');
    const { snapshotHash: actualHash, ...snapshot } = stored.facts;
    if (hash(snapshot) !== actualHash) throw new Error('corrupt_complete_facts_snapshot');
    const expected = {
      receiptId: stored.receipt.receiptId,
      authorityId: this.authorityId,
      sourceRevision: stored.facts.sourceRevision,
      goalHash: hash(stored.facts.goal),
      decisionGatesHash: hash({ declaredDecisionGateIds: stored.facts.declaredDecisionGateIds, decisionGates: stored.facts.decisionGates }),
      executionUnitsHash: hash(stored.facts.executionUnits),
      nextStartInstructionsHash: hash({ required: stored.facts.requiredNextStartInstructionIds, acknowledged: stored.facts.acknowledgedNextStartInstructionIds }),
      completeFactsHash: actualHash,
    };
    if (hash(expected) !== hash(stored.receipt)) throw new Error('corrupt_complete_facts_receipt');
    return stored;
  }
}
