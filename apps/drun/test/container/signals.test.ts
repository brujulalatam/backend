import { describe, expect, it } from 'vitest';
import { MILLISECOND, SECOND } from '@/common/duration';
import {
  DefaultForwardSignals,
  Signal,
  SignalForwarder,
  signalNameToNumber,
  signalNumberToName,
  type SignalClient,
  type SignalOptions,
} from '@/container/signals';

describe('SignalForwarder', () => {
  it('TestSignalForwarderNew', () => {
    expect(new SignalForwarder(null)).toBeDefined();
  });

  it('TestSignalOptionsStruct', () => {
    const opts: SignalOptions = { gracePeriod: 10 * SECOND, signals: DefaultForwardSignals };
    expect(opts.gracePeriod).toBe(10 * SECOND);
    expect(opts.signals).toBeDefined();
  });

  it('TestSignalOptionsCustom', () => {
    const opts: SignalOptions = { gracePeriod: 30 * SECOND, signals: ['SIGINT', 'SIGTERM'] };
    expect(opts.gracePeriod).toBe(30 * SECOND);
    expect(opts.signals).toContain('SIGINT');
    expect(opts.signals).toContain('SIGTERM');
  });

  it('TestDefaultForwardSignals', () => {
    expect(DefaultForwardSignals).toContain('SIGINT');
    expect(DefaultForwardSignals).toContain('SIGTERM');
    expect(DefaultForwardSignals).toContain('SIGHUP');
  });

  it('stopWithGrace sends SIGKILL when the container outlives the grace period', async () => {
    const kills: string[] = [];
    const client: SignalClient = {
      containerKill: (_id, name) => {
        kills.push(name);
        return Promise.resolve();
      },
      containerWait: () => new Promise(() => undefined),
    };
    await new SignalForwarder(client).stopWithGrace('abc', 20 * MILLISECOND);
    expect(kills).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('stopWithGrace stops after SIGTERM when the container exits', async () => {
    const kills: string[] = [];
    const client: SignalClient = {
      containerKill: (_id, name) => {
        kills.push(name);
        return Promise.resolve();
      },
      containerWait: () => Promise.resolve({ statusCode: 0 }),
    };
    await new SignalForwarder(client).stopWithGrace('abc', SECOND);
    expect(kills).toEqual(['SIGTERM']);
  });

  it('forward resolves when the signal aborts', async () => {
    const controller = new AbortController();
    const client: SignalClient = {
      containerKill: () => Promise.resolve(),
      containerWait: () => Promise.resolve({ statusCode: 0 }),
    };
    const forwarding = new SignalForwarder(client).forward(
      'abc',
      { gracePeriod: SECOND, signals: [] },
      controller.signal,
    );
    controller.abort();
    await expect(forwarding).resolves.toBeUndefined();
  });
});

describe('signal names', () => {
  it.each([
    ['SIGINT', Signal.SIGINT],
    ['SIGTERM', Signal.SIGTERM],
    ['SIGHUP', Signal.SIGHUP],
    ['SIGKILL', Signal.SIGKILL],
    ['SIGUSR1', Signal.SIGUSR1],
    ['SIGUSR2', Signal.SIGUSR2],
  ] as const)('TestSignalNameToNumber %s', (name, expected) => {
    expect(signalNameToNumber(name)).toBe(expected);
  });

  it('uses Linux signal numbers', () => {
    expect([Signal.SIGINT, Signal.SIGTERM, Signal.SIGKILL, Signal.SIGUSR1]).toEqual([2, 15, 9, 10]);
  });

  it('TestSignalNameToNumberInvalid', () => {
    expect(() => signalNameToNumber('INVALID')).toThrow('unknown signal: SIGINVALID');
  });

  it('TestSignalNameToNumberWithoutPrefix', () => {
    expect(signalNameToNumber('INT')).toBe(Signal.SIGINT);
    expect(signalNameToNumber('term')).toBe(Signal.SIGTERM);
  });

  it('TestSignalNumberToName', () => {
    expect(signalNumberToName(Signal.SIGINT)).toBe('SIGINT');
    expect(signalNumberToName(Signal.SIGTERM)).toBe('SIGTERM');
    expect(signalNumberToName(64)).toBe('signal 64');
  });
});
