import type { ZigrixPaths } from '../state/paths.js';
import type { AdapterCapabilities } from '../agents/adapters/capabilities.js';
 

export type CoordinatorRetryKind =
  | 'not_found'
  | 'terminating'
  | 'stale_epoch'
  | 'runtime_replaced'
  | 'partial_commit'
  | 'recoverable_in_doubt';

export type WorkerSession = {
  sessionKey: string;
  sessionId: string;
  runId: string;
};

export type WorkerAssignment = {
  taskId: string;
  unitId: string;
  assignmentEpoch: number;
  agentId: string;
  label: string;
  projectDir: string;
  promptDigest: string;
  prompt?: string;
};

export type WorkerResult = { payload: unknown };
export type CoordinatorLifecyclePhase =
  | 'TASK_STARTED'
  | 'WORKER_PREPARED'
  | 'WORKER_SPAWNED'
  | 'WORKER_REGISTERED'
  | 'UNIT_SUBMITTED'
  | 'UNIT_APPROVED'
  | 'TASK_FINALIZED'
  | 'TASK_REPORTED';

export type CoordinatorLifecycleEvent = {
  phase: CoordinatorLifecyclePhase;
  taskId: string;
  revision: number;
  unitId?: string;
  assignmentEpoch?: number;
  sessionId?: string;
};

/**
 * Provider spawning is deliberately injected until W1 supplies concrete adapters.
 * A coordinator never fabricates a session when an adapter is unavailable.
 */
export interface AgentSessionAdapter {
  spawnWorker(assignment: WorkerAssignment): WorkerSession | Promise<WorkerSession>;
  awaitUnitResult(assignment: WorkerAssignment, session: WorkerSession): WorkerResult | Promise<WorkerResult>;
  readonly capabilities?: AdapterCapabilities;
}

export type CoordinatorUnit = {
  unitId: string;
  title: string;
  owner: string;
  eligibleAgents: string[];
  agentId: string;
  label: string;
  promptDigest: string;
  prompt?: string;
};

export type CoordinatorPipelineParams = {
  title: string;
  description: string;
  orchestratorAgentId: string;
  orchestratorSessionKey: string;
  orchestratorSessionId: string;
  taskId?: string;
  projectDir: string;
  requiredAgents?: string[];
  eligibleOrchestratorAgentIds?: string[];
};

export type ProviderRecovery = {
  reason: 'provider_auth' | 'provider_quota';
  requestId: string;
  provider?: 'codex' | 'claude';
  detail?: string;
};

export type SupervisorRecovery = {
  requestProviderBlock(input: {
    taskId: string;
    reason: ProviderRecovery['reason'];
    requestId: string;
    provider?: 'codex' | 'claude';
    detail?: string;
  }): void | Promise<void>;
  ackAndRebind(input: {
    taskId: string;
    reason: ProviderRecovery['reason'];
    requestId: string;
    orchestratorAgentId: string;
    sessionKey: string;
    sessionId: string;
  }): void | Promise<void>;
  resumeWithMarker(input: {
    taskId: string;
    reason: ProviderRecovery['reason'];
    requestId: string;
  }): void | Promise<void>;
};
/**
 * Provider adapters expose this narrow liveness seam; W1 deliberately does
 * not own process spawning or signal forwarding yet.
 */
export interface SupervisedChild {
  pid: number;
  pidStartTime?: string;
  heartbeat(): boolean;
  stopWhenParentDies(): void;
}

export type PipelineRunner = (paths: ZigrixPaths, params: CoordinatorPipelineParams) => Record<string, unknown>;

export type CoordinatorInput = {
  paths: ZigrixPaths;
  pipeline: CoordinatorPipelineParams;
  units: CoordinatorUnit[];
  adapter: AgentSessionAdapter;
  reportDigest?: string;
  qaAccepted: boolean;
  securityAccepted: boolean;
  maxRetries?: number;
  providerRecovery?: ProviderRecovery;
  supervisorRecovery?: SupervisorRecovery;
  pipelineRunner?: PipelineRunner;
  onLifecycleEvent?: (event: CoordinatorLifecycleEvent) => void | Promise<void>;
  prepareReport?: (input: { taskId: string }) => { reportDigest: string } | Promise<{ reportDigest: string }>;
};
export type RoomSteerTransport = 'codex' | 'claude';

export type RoomSteerProviderRequest = {
  roomId: string;
  steerId: string;
  transport: RoomSteerTransport;
  kind: 'input' | 'interrupt';
  payload: unknown;
  turnId?: string;
  attempt: number;
  attemptId: string;
};

export type RoomSteerProviderResult =
  | { acknowledged: true; consumed?: boolean }
  | { acknowledged: false; reason?: string };
export type RoomSteerProvider = (request: RoomSteerProviderRequest) => Promise<RoomSteerProviderResult>;
export type SteerProvider = RoomSteerProvider;


export type RoomProviderRegistry = {
  providerFor(input: {
    roomId: string;
    taskId: string;
    transport: RoomSteerTransport;
  }): RoomSteerProvider | undefined;
};
export type RoomSessionRecord = {
  roomId: string;
  taskId: string;
  recipient: string;
  provider: SteerProvider;
};
