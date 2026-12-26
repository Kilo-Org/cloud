const ms = 1_000;
const AbortSignal = { timeout: (value: number) => value };
const globalThis = { AbortSignal: { timeout: (value: number) => value } };
const withTimeoutSignal = (value: number, fn: () => Promise<boolean>) => fn();
const fake = { timeout: (value: number) => value };

// AbortSignal.timeout(ms) in a comment is not a call.
export const validCalls = () => [
  withTimeoutSignal(ms, async () => true),
  AbortSignal.timeout(ms),
  globalThis.AbortSignal.timeout(ms),
  fake.timeout(ms),
  AbortSignal.any([new AbortController().signal]),
  AbortSignal.abort(),
];

export const original = () => {
  const AbortSignal = { timeout: (value: number) => value };
  return AbortSignal.timeout(ms);
};
