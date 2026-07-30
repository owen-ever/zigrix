export type TaskStatus = 'OPEN' | 'IN_PROGRESS' | 'BLOCKED' | 'DONE_PENDING_REPORT' | 'REPORTED';

export type TaskScale = 'simple' | 'normal' | 'risky' | 'large' | string;

export type ZigrixEventRow = {
  ts?: string;
  event?: string;
  action?: string;
  taskId?: string;
  status?: string;
  actor?: string;
  agentId?: string;
  targetAgent?: string;
  title?: string;
  [key: string]: unknown;
};

export type ZigrixOverviewData = {
  generatedAt: string;
  updatedAt: string | null;
  bucketCounts: Record<string, number>;
  statusBuckets: Record<string, unknown[]>;
  activeTasks: Array<{ taskId: string; status: string | null; updatedAt: string | null; scale: string | null; title: string | null }>;
  recentEvents: ZigrixEventRow[];
  taskHistory: Array<{ taskId: string; ts: string | null; event: string | null; status: string | null; scale: string | null; title: string | null; actor: string | null }>;
};

export type ZigrixTaskDetailData = {
  generatedAt: string;
  task: { taskId: string; status: string | null; scale: string | null; title: string | null; updatedAt: string | null; latestEvent: string | null; events: ZigrixEventRow[] };
  spec: { exists: boolean; path: string; metadata: Record<string, string>; nextAction: string | null; resumeHint: string | null; preview?: string };
  meta: { exists: boolean; path: string; data: Record<string, unknown> };
  evidence: { exists: boolean; path: string; agents: Array<{ file: string; path: string; agentId: string; runId: string | null; sessionKey: string | null; sessionId: string | null; ts: string | null }>; merged: (Record<string, unknown> & { path?: string }) | null };
};

export type RoomSteerProjectionEntry = {
  roomId: string;
  steerId: string;
  seq: number;
  status: 'queued' | 'delivered' | 'consumed' | 'diagnostic';
  transport: 'codex' | 'claude';
  recipient: string;
  kind: 'input' | 'interrupt';
  in_flight?: true;
  assumed?: true;
  diagnostic?: 'rejected' | 'delivery_unknown';
};
export type RoomBlockedData = {
  reason: 'provider_auth' | 'provider_quota';
  stage: string;
  provider: 'codex' | 'claude';
};


export type RoomProjectionData = {
  roomId: string;
  taskId: string;
  leaseEpoch: number;
  events: Array<{ roomId: string; taskId: string; seq: number; leaseEpoch: number; phase: string; timestamp: string }>;
  blocked: RoomBlockedData | null;
  steers: RoomSteerProjectionEntry[];
};

export type ZigrixRoomConversationData = {
  generatedAt: string;
  taskId: string;
  rooms: RoomProjectionData[];
};

export type RoomSteerAction = 'interrupt' | 'redirect' | 'assume_delivered' | 'resend';

export type TaskListItem = { taskId: string; status: string | null; title: string | null; scale: string | null; actor: string | null; updatedAt: string | null };
