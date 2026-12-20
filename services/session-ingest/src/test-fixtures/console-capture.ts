import { expect, vi } from 'vitest';

export function loggedText(calls: unknown[][]): string {
  return calls
    .flat()
    .map(value => {
      if (value instanceof Error) return `${value.name}: ${value.message}\n${value.stack ?? ''}`;
      if (typeof value === 'string') return value;
      return JSON.stringify(value);
    })
    .join('\n');
}

export function expectNoLeak(calls: unknown[][], forbidden: readonly string[]): void {
  const logged = loggedText(calls);
  for (const value of forbidden) expect(logged).not.toContain(value);
}

/** Captures every console call so a leak check covers error, log and warn alike. */
export function captureLogs() {
  const calls: unknown[][] = [];
  const capture = (...args: unknown[]) => {
    calls.push(args);
  };
  const error = vi.spyOn(console, 'error').mockImplementation(capture);
  const log = vi.spyOn(console, 'log').mockImplementation(capture);
  const warn = vi.spyOn(console, 'warn').mockImplementation(capture);
  return {
    error,
    calls,
    restore: () => {
      error.mockRestore();
      log.mockRestore();
      warn.mockRestore();
    },
  };
}
