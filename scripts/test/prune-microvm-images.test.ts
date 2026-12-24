import { describe, expect, it } from 'vitest';
import { DELETE_TIMEOUT_MS, deleteVersions, planPrune } from '../prune-microvm-images.ts';

const v = (n: number) => ({ imageVersion: String(n), createdAt: new Date(n * 1000), state: 'SUCCESSFUL' });

describe('planPrune', () => {
  it('deletes versions older than the one before the in-use version', () => {
    expect(planPrune([v(5), v(1), v(3), v(2), v(4)], '4')).toEqual(['1', '2']);
  });
  it('keeps everything when the in-use version is the oldest or second oldest', () => {
    expect(planPrune([v(1), v(2), v(3)], '1')).toEqual([]);
    expect(planPrune([v(1), v(2), v(3)], '2')).toEqual([]);
  });
  it('refuses when fewer than 2 versions would remain', () => {
    expect(() => planPrune([v(1)], '1')).toThrow(/at least 2/);
  });
  it('ignores FAILED versions when choosing the previous one and counting the floor', () => {
    const failed = { imageVersion: '3', createdAt: new Date(3000), state: 'FAILED' };
    expect(planPrune([v(1), v(2), failed, v(4), v(5)], '4')).toEqual(['1']);
    expect(() => planPrune([v(1), failed], '1')).toThrow(/at least 2/);
  });
  it('refuses an unknown in-use version', () => {
    expect(() => planPrune([v(1), v(2), v(3)], '9')).toThrow(/not a SUCCESSFUL/);
  });
});

/** Lambda's behaviour: a delete leaves the image UPDATING for a while, and a delete meanwhile is refused. */
function fakeLambda(busyMs: number) {
  let clock = 0;
  let busyUntil = 0;
  const deleted: string[] = [];
  const updating = () => clock < busyUntil;
  return {
    deleted,
    startUpdate: () => { busyUntil = clock + busyMs; },
    deps: {
      client: {
        async send(command: any): Promise<any> {
          if (command.constructor.name === 'GetMicrovmImageCommand') return { state: updating() ? 'UPDATING' : 'UPDATED' };
          if (updating()) throw new Error('MicroVM Image is already in state: UPDATING');
          deleted.push(command.input.imageVersion);
          busyUntil = clock + busyMs;
          return {};
        },
      },
      sleep: async (ms: number) => { clock += ms; },
      now: () => clock,
      log: () => {},
    },
  };
}

describe('deleteVersions', () => {
  it('deletes every version although each delete leaves the image UPDATING', async () => {
    const lambda = fakeLambda(8_000);
    await deleteVersions('arn:image', ['1.0', '2.0', '3.0'], lambda.deps);
    expect(lambda.deleted).toEqual(['1.0', '2.0', '3.0']);
  });
  it('waits for an update already running before the first delete', async () => {
    const lambda = fakeLambda(8_000);
    lambda.startUpdate();
    await deleteVersions('arn:image', ['1.0'], lambda.deps);
    expect(lambda.deleted).toEqual(['1.0']);
  });
  it('gives up when the image stays UPDATING past the timeout', async () => {
    const lambda = fakeLambda(DELETE_TIMEOUT_MS * 2);
    await expect(deleteVersions('arn:image', ['1.0', '2.0'], lambda.deps)).rejects.toThrow(/still UPDATING.*2\.0/);
    expect(lambda.deleted).toEqual(['1.0']);
  });
});
