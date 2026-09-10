import { getFn, type Test, type VitestRunner } from '@vitest/runner';
import { VitestTestRunner } from 'vitest/runners';

export default class ReporterAcknowledgedRunner extends VitestTestRunner {
  declare onTaskUpdate: NonNullable<VitestRunner['onTaskUpdate']>;

  async runTask(this: Pick<ReporterAcknowledgedRunner, 'onTaskUpdate'>, test: Test): Promise<void> {
    // Consume the reporter acknowledgement before synchronous fsync work can
    // block its RPC response. Vitest still owns hooks, timeouts and assertions.
    await this.onTaskUpdate([], []);
    await getFn(test)();
  }
}
