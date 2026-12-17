import { closeSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getSize, isTTY, NotTerminalError, type Size, TTY } from '@/tty/tty';
import { onCleanup, tempDir } from '@test/support/testutil';

/**
 * Go used `os.Pipe()` for the "pipe" cases; Node has no anonymous pipe API, so those cases use a
 * regular file descriptor, which is equally not a terminal.
 */
function nonTerminalFd(): number {
  const fd = openSync(join(tempDir(), 'tty-test'), 'w+');
  onCleanup(() => closeSync(fd));
  return fd;
}

describe('tty', () => {
  it('IsTTY returns a boolean', () => {
    expect(typeof new TTY().isTerminal()).toBe('boolean');
  });

  it('IsTTYWithPipe', () => {
    const fd = nonTerminalFd();
    expect(TTY.fromFiles(fd, fd).isTerminal()).toBe(false);
  });

  it('IsTTYWithFile', () => {
    const fd = nonTerminalFd();
    expect(TTY.fromFiles(fd, fd).isTerminal()).toBe(false);
  });

  it.skipIf(!new TTY().isTerminal())('GetSize', () => {
    const size = new TTY().size();
    expect(size.rows).toBeGreaterThan(0);
    expect(size.cols).toBeGreaterThan(0);
  });

  it('GetSizeNonTerminal', () => {
    const fd = nonTerminalFd();
    const size = TTY.fromFiles(fd, fd).size();
    expect(size.rows).toBe(0);
    expect(size.cols).toBe(0);
  });

  it.skipIf(!new TTY().isTerminal())('RawMode', () => {
    const tty = new TTY();
    tty.setRaw();
    tty.restore();
  });

  it('RawModeNonTerminal', () => {
    const fd = nonTerminalFd();
    expect(() => TTY.fromFiles(fd, fd).setRaw()).toThrow(NotTerminalError);
  });

  it('RestoreWithoutRaw', () => {
    expect(() => new TTY().restore()).not.toThrow();
  });

  it.skipIf(!new TTY().isTerminal())('DoubleRaw', () => {
    const tty = new TTY();
    tty.setRaw();
    tty.setRaw();
    tty.restore();
  });

  it.skipIf(!new TTY().isTerminal())('DoubleRestore', () => {
    const tty = new TTY();
    tty.setRaw();
    tty.restore();
    expect(() => tty.restore()).not.toThrow();
  });

  it('InOut', () => {
    const tty = new TTY();
    expect(tty.in).toBe(0);
    expect(tty.out).toBe(1);
  });

  it('CustomFiles', () => {
    const input = nonTerminalFd();
    const output = nonTerminalFd();
    const tty = TTY.fromFiles(input, output);
    expect(tty.in).toBe(input);
    expect(tty.out).toBe(output);
  });

  it('ConvenienceFunctions', () => {
    expect(() => isTTY()).not.toThrow();
    try {
      getSize();
    } catch {
      // May fail without a terminal, but must not crash.
    }
  });

  it('SizeStruct', () => {
    const size: Size = { rows: 24, cols: 80 };
    expect(size.rows).toBe(24);
    expect(size.cols).toBe(80);
  });
});
