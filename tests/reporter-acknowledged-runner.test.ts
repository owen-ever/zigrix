import { getCurrentTest, setFn, type Test } from '@vitest/runner';
import { describe, expect, it } from 'vitest';

import ReporterAcknowledgedRunner from './helpers/reporter-acknowledged-runner.js';

function probeTask(): Test {
  const current = getCurrentTest();
  if (current === undefined) throw new Error('runner probe requires an active test');
  return { ...current, id: `${current.id}-reporter-probe` };
}

describe('reporter acknowledgement before synchronous durable tests', () => {
  it('does not execute the test until its reporter acknowledgement arrives', async () => {
    const task = probeTask();
    const calls: string[] = [];
    let acknowledge: () => void = () => {
      throw new Error('reporter acknowledgement is not registered');
    };
    const acknowledgement = new Promise<void>((resolve) => {
      acknowledge = resolve;
    });
    setFn(task, () => {
      calls.push('test');
    });

    const result = ReporterAcknowledgedRunner.prototype.runTask.call(
      {
        onTaskUpdate: () => {
          calls.push('reporter');
          return acknowledgement;
        },
      },
      task,
    );
    expect(calls).toEqual(['reporter']);
    acknowledge();
    await result;
    expect(calls).toEqual(['reporter', 'test']);
  });

  it('propagates reporter failure without starting the test', async () => {
    const task = probeTask();
    const failure = new Error('reporter disconnected');
    let invoked = false;
    setFn(task, () => {
      invoked = true;
    });

    await expect(
      ReporterAcknowledgedRunner.prototype.runTask.call(
        {
          onTaskUpdate: async () => {
            throw failure;
          },
        },
        task,
      ),
    ).rejects.toBe(failure);
    expect(invoked).toBe(false);
  });

  it('preserves failures from the original test function', async () => {
    const task = probeTask();
    const failure = new Error('test assertion failed');
    setFn(task, () => {
      throw failure;
    });

    await expect(
      ReporterAcknowledgedRunner.prototype.runTask.call(
        {
          onTaskUpdate: async () => undefined,
        },
        task,
      ),
    ).rejects.toBe(failure);
  });
});
