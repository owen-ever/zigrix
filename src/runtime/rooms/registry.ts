import type { SteerProvider } from '../types.js';

export type RoomSessionRecord = {
  roomId: string;
  taskId: string;
  recipient: string;
  provider: SteerProvider;
};

export type RoomSessionRegistry = {
  register(record: RoomSessionRecord): () => void;
  providerFor(input: { roomId: string; taskId: string; recipient: string }): SteerProvider | undefined;
  recipients(roomId: string): string[];
};

export function createRoomSessionRegistry(): RoomSessionRegistry {
  const records = new Map<string, RoomSessionRecord>();
  const keyFor = (record: Pick<RoomSessionRecord, 'roomId' | 'taskId' | 'recipient'>) =>
    `${record.roomId}\u0000${record.taskId}\u0000${record.recipient}`;

  return {
    register(record) {
      const key = keyFor(record);
      records.set(key, record);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        if (records.get(key) === record) records.delete(key);
      };
    },
    providerFor(input) {
      return records.get(keyFor(input))?.provider;
    },
    recipients(roomId) {
      return [...records.values()]
        .filter((record) => record.roomId === roomId)
        .map((record) => record.recipient)
        .sort();
    },
  };
}
