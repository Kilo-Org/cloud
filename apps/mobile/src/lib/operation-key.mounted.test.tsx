// Mounted tests for `useHoistedOperationKey` (P1-A-08c): one stable key per
// unchanged intent fingerprint, rotated when the fingerprint changes or when
// `rotateKey()` ends the intent.

import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { expect, test, vi } from 'vitest';

import { MAX_HOISTED_KEYS, useHoistedOperationKey } from './operation-key';

vi.mock('expo-crypto', () => {
  let n = 0;
  return {
    randomUUID: () => {
      n += 1;
      return `uuid-${n}`;
    },
  };
});

type LedgerApi = ReturnType<typeof useHoistedOperationKey>;

function KeyHarness({ onRender }: { onRender: (api: LedgerApi) => void }) {
  onRender(useHoistedOperationKey());
  return null;
}

function mountHarness(): { renderer: TestRenderer.ReactTestRenderer; api: LedgerApi } {
  // Refs, not `let`: TypeScript cannot narrow a binding assigned inside the
  // `act` callback, so a plain local would read as always-undefined.
  const held: { renderer?: TestRenderer.ReactTestRenderer; api?: LedgerApi } = {};
  act(() => {
    held.renderer = TestRenderer.create(
      createElement(KeyHarness, {
        onRender: value => {
          held.api = value;
        },
      })
    );
  });
  const { renderer, api } = held;
  if (!renderer || !api) {
    throw new Error('key harness did not render');
  }
  return { renderer, api };
}

test('keeps one key per intent fingerprint and rotates when the fingerprint changes', () => {
  const { renderer, api } = mountHarness();

  // Retries of the same intent (same body) reuse the key.
  const original = api.getKey('fp-body-nit');
  expect(api.getKey('fp-body-nit')).toBe(original);

  // The user edits the body before retrying: a fresh intent needs a fresh key,
  // which must then stay stable for its own retries.
  const edited = api.getKey('fp-body-nit-v2');
  expect(edited).not.toBe(original);
  expect(api.getKey('fp-body-nit-v2')).toBe(edited);

  renderer.unmount();
});

test('regenerates the key on rotate so the next submit is a fresh intent', () => {
  const { renderer, api } = mountHarness();

  const first = api.getKey('fp-comment-v1');
  api.rotateKey();
  const second = api.getKey('fp-comment-v1');

  expect(second).not.toBe(first);
  expect(api.getKey('fp-comment-v1')).toBe(second);

  renderer.unmount();
});

test('keeps concurrent intent keys separate and rotates only the settled intent', () => {
  const { renderer, api } = mountHarness();

  const threadA = api.getKey('fp-thread-a');
  const threadB = api.getKey('fp-thread-b');
  expect(threadA).not.toBe(threadB);

  // Thread A succeeds while B is still ambiguous/pending: B's retry must keep
  // the key it already sent so the server ledger can dedupe it.
  api.rotateKey('fp-thread-a');
  expect(api.getKey('fp-thread-a')).not.toBe(threadA);
  expect(api.getKey('fp-thread-b')).toBe(threadB);

  renderer.unmount();
});

test('each mount holds its own key, never a module-level shared one', () => {
  const firstMount = mountHarness();
  const secondMount = mountHarness();

  expect(secondMount.api.getKey('fp-x')).not.toBe(firstMount.api.getKey('fp-x'));

  firstMount.renderer.unmount();
  secondMount.renderer.unmount();
});

test('refuses a new intent once the map is full instead of evicting an unresolved one', () => {
  const { renderer, api } = mountHarness();

  const first = api.getKey('fp-0');
  expect(first).not.toBeNull();
  for (let index = 1; index < MAX_HOISTED_KEYS; index += 1) {
    expect(api.getKey(`fp-${index}`)).not.toBeNull();
  }

  // The map holds 64 unresolved keys; a 65th intent is refused and the oldest
  // retryable intent keeps its key so a retry still dedupes on the ledger.
  expect(api.getKey('fp-overflow')).toBeNull();
  expect(api.getKey('fp-0')).toBe(first);

  // A settled intent frees its slot for the refused intent.
  api.rotateKey('fp-1');
  expect(api.getKey('fp-overflow')).not.toBeNull();
  expect(api.getKey('fp-0')).toBe(first);

  renderer.unmount();
});
