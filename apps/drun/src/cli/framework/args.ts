import type { ArgsValidator } from '@/cli/framework/types';

/** Cobra's positional argument validators with their exact error texts. */

export function exactArgs(n: number): ArgsValidator {
  return (args) => (args.length !== n ? `accepts ${n} arg(s), received ${args.length}` : undefined);
}

export function minimumNArgs(n: number): ArgsValidator {
  return (args) => (args.length < n ? `requires at least ${n} arg(s), only received ${args.length}` : undefined);
}

export function maximumNArgs(n: number): ArgsValidator {
  return (args) => (args.length > n ? `accepts at most ${n} arg(s), received ${args.length}` : undefined);
}

export function rangeArgs(min: number, max: number): ArgsValidator {
  return (args) =>
    args.length < min || args.length > max
      ? `accepts between ${min} and ${max} arg(s), received ${args.length}`
      : undefined;
}

export const noArgs: ArgsValidator = (args) => (args.length > 0 ? `unknown command "${args[0]}"` : undefined);
