import { describe, expect, it } from 'vitest';
import { ProcessInfo, ProcessManager, ProcessSnapshot, type ProcessClient } from '@/container/process';

describe('ProcessManager', () => {
  it('TestProcessManagerNew', () => {
    expect(new ProcessManager(null)).toBeDefined();
  });

  it('takes a snapshot from docker top', async () => {
    const calls: unknown[][] = [];
    const client = {
      containerTop: (...args: unknown[]) => {
        calls.push(args);
        return Promise.resolve({
          Titles: ['PID', 'PPID', 'S', 'USER', 'CMD'],
          Processes: [['1', '0', 'S', 'root', 'sleep infinity'], ['42', '1', 'R', 'app', 'node server.js'], ['short']],
        });
      },
    } as unknown as ProcessClient;

    const snapshot = await new ProcessManager(client).takeSnapshot('abc');
    expect(calls[0]?.slice(0, 2)).toEqual(['abc', ['-eo', 'pid,ppid,state,user,cmd']]);
    expect(snapshot.pids()).toEqual([1, 42]);
    expect(snapshot.getByPid(42)).toMatchObject({ ppid: 1, state: 'R', user: 'app', command: 'node server.js' });
  });

  it('fails without a Docker client', async () => {
    await expect(new ProcessManager(null).takeSnapshot('abc')).rejects.toThrow('no Docker client available');
  });
});

describe('ProcessInfo', () => {
  it('TestProcessInfoString', () => {
    const str = new ProcessInfo({
      pid: 1234,
      ppid: 1,
      command: '/bin/bash',
      args: ['-c', 'sleep 100'],
      state: 'running',
    }).toString();
    expect(str).toContain('1234');
    expect(str).toContain('/bin/bash');
    expect(str).toBe('1234: /bin/bash -c sleep 100');
  });

  it('TestProcessInfoIsZombie', () => {
    expect(new ProcessInfo({ state: 'zombie' }).isZombie()).toBe(true);
    expect(new ProcessInfo({ state: 'running' }).isZombie()).toBe(false);
  });

  it('TestProcessInfoIsOrphan', () => {
    expect(new ProcessInfo({ ppid: 1 }).isOrphan()).toBe(true);
    expect(new ProcessInfo({ ppid: 1234 }).isOrphan()).toBe(false);
  });
});

describe('ProcessSnapshot', () => {
  it('TestProcessSnapshotNew', () => {
    expect(new ProcessSnapshot().processes).toHaveLength(0);
  });

  it('TestProcessSnapshotAdd', () => {
    const snapshot = new ProcessSnapshot();
    snapshot.add(new ProcessInfo({ pid: 1234, command: '/bin/bash' }));
    expect(snapshot.processes).toHaveLength(1);
  });

  it('TestProcessSnapshotGetByPID', () => {
    const snapshot = new ProcessSnapshot();
    snapshot.add(new ProcessInfo({ pid: 1234, command: '/bin/bash' }));
    expect(snapshot.getByPid(1234)?.command).toBe('/bin/bash');
  });

  it('TestProcessSnapshotGetByPIDNotFound', () => {
    expect(new ProcessSnapshot().getByPid(9999)).toBeUndefined();
  });

  it('TestProcessSnapshotDiff', () => {
    const old = new ProcessSnapshot();
    old.add(new ProcessInfo({ pid: 1, command: 'init' }));
    old.add(new ProcessInfo({ pid: 100, command: 'bash' }));

    const current = new ProcessSnapshot();
    current.add(new ProcessInfo({ pid: 1, command: 'init' }));
    current.add(new ProcessInfo({ pid: 100, command: 'bash' }));
    current.add(new ProcessInfo({ pid: 200, command: 'go' }));
    current.add(new ProcessInfo({ pid: 300, command: 'make' }));

    const diff = current.diff(old);
    expect(diff.added).toHaveLength(2);
    expect(diff.removed).toHaveLength(0);
  });

  it('TestProcessSnapshotDiffRemoved', () => {
    const old = new ProcessSnapshot();
    old.add(new ProcessInfo({ pid: 1, command: 'init' }));
    old.add(new ProcessInfo({ pid: 100, command: 'bash' }));
    old.add(new ProcessInfo({ pid: 200, command: 'go' }));

    const current = new ProcessSnapshot();
    current.add(new ProcessInfo({ pid: 1, command: 'init' }));
    current.add(new ProcessInfo({ pid: 100, command: 'bash' }));

    const diff = current.diff(old);
    expect(diff.added).toHaveLength(0);
    expect(diff.removed).toHaveLength(1);
    expect(diff.removed[0]?.pid).toBe(200);
  });

  it('TestProcessSnapshotZombies', () => {
    const snapshot = new ProcessSnapshot();
    snapshot.add(new ProcessInfo({ pid: 1, state: 'running' }));
    snapshot.add(new ProcessInfo({ pid: 100, state: 'zombie' }));
    snapshot.add(new ProcessInfo({ pid: 200, state: 'zombie' }));
    snapshot.add(new ProcessInfo({ pid: 300, state: 'sleeping' }));
    expect(snapshot.zombies()).toHaveLength(2);
  });

  it('TestProcessSnapshotOrphans', () => {
    const snapshot = new ProcessSnapshot();
    snapshot.add(new ProcessInfo({ pid: 1, ppid: 0, state: 'running' }));
    snapshot.add(new ProcessInfo({ pid: 100, ppid: 1, state: 'running' }));
    snapshot.add(new ProcessInfo({ pid: 200, ppid: 1, state: 'running' }));
    snapshot.add(new ProcessInfo({ pid: 300, ppid: 999, state: 'running' }));
    expect(snapshot.orphans()).toHaveLength(2);
  });
});
