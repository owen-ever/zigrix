export type ProviderBlockReason = 'provider_auth' | 'provider_quota';
export type ScheduledSessionState = 'QUEUED' | 'RUNNING' | 'BLOCKED' | 'COMPLETED';

export type ScheduledSession = {
  id: string;
  roomId: string;
  provider: string;
  state: ScheduledSessionState;
  blockReason?: ProviderBlockReason;
};

export type SchedulerOptions = { perRoomCap?: number; globalCap?: number };

/**
 * An in-memory admission scheduler. It deliberately manages capacity only: callers own
 * provider selection and must explicitly report provider authentication/quota failures.
 */
export class RoomScheduler {
  readonly perRoomCap: number;
  readonly globalCap: number;
  private readonly sessions = new Map<string, ScheduledSession>();
  private readonly queues = new Map<string, string[]>();
  private readonly roomOrder: string[] = [];
  private cursor = 0;

  constructor(options: SchedulerOptions = {}) {
    this.perRoomCap = options.perRoomCap ?? 4;
    this.globalCap = options.globalCap ?? 8;
    if (!Number.isSafeInteger(this.perRoomCap) || this.perRoomCap < 1 || !Number.isSafeInteger(this.globalCap) || this.globalCap < 1) {
      throw new Error('Scheduler caps must be positive integers');
    }
  }

  enqueue(input: { id: string; roomId: string; provider: string }): ScheduledSession {
    if (!input.id || !input.roomId || !input.provider) throw new Error('Session id, room id, and provider are required');
    if (this.sessions.has(input.id)) throw new Error(`Session already exists: ${input.id}`);
    const session: ScheduledSession = { ...input, state: 'QUEUED' };
    this.sessions.set(session.id, session);
    let queue = this.queues.get(session.roomId);
    if (!queue) {
      queue = [];
      this.queues.set(session.roomId, queue);
      this.roomOrder.push(session.roomId);
    }
    queue.push(session.id);
    this.dispatch();
    return { ...this.sessions.get(session.id)! };
  }

  /** Returns newly admitted sessions in deterministic FIFO + round-robin room order. */
  dispatch(): ScheduledSession[] {
    const admitted: ScheduledSession[] = [];
    while (this.runningCount() < this.globalCap) {
      const roomId = this.nextAdmissibleRoom();
      if (!roomId) break;
      const queue = this.queues.get(roomId)!;
      const id = queue.shift()!;
      const session = this.sessions.get(id)!;
      session.state = 'RUNNING';
      delete session.blockReason;
      admitted.push({ ...session });
    }
    return admitted;
  }

  complete(id: string): ScheduledSession {
    const session = this.require(id);
    if (session.state !== 'RUNNING') throw new Error(`Session is not running: ${id}`);
    session.state = 'COMPLETED';
    delete session.blockReason;
    this.dispatch();
    return { ...session };
  }

  block(id: string, reason: ProviderBlockReason): ScheduledSession {
    const session = this.require(id);
    if (session.state !== 'RUNNING') throw new Error(`Session is not running: ${id}`);
    session.state = 'BLOCKED';
    session.blockReason = reason;
    this.dispatch();
    return { ...session };
  }

  get(id: string): ScheduledSession | undefined {
    const session = this.sessions.get(id);
    return session && { ...session };
  }

  list(roomId?: string): ScheduledSession[] {
    return [...this.sessions.values()].filter((session) => roomId === undefined || session.roomId === roomId).map((session) => ({ ...session }));
  }

  private require(id: string): ScheduledSession {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`Unknown session: ${id}`);
    return session;
  }

  private runningCount(roomId?: string): number {
    let count = 0;
    for (const session of this.sessions.values()) if (session.state === 'RUNNING' && (roomId === undefined || session.roomId === roomId)) count++;
    return count;
  }

  private nextAdmissibleRoom(): string | undefined {
    for (let scanned = 0; scanned < this.roomOrder.length; scanned++) {
      const index = (this.cursor + scanned) % this.roomOrder.length;
      const roomId = this.roomOrder[index]!;
      if ((this.queues.get(roomId)?.length ?? 0) > 0 && this.runningCount(roomId) < this.perRoomCap) {
        this.cursor = (index + 1) % this.roomOrder.length;
        return roomId;
      }
    }
    return undefined;
  }
}

export { RoomScheduler as Scheduler };
