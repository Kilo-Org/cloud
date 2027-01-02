/* eslint-disable import/first -- mocks must be defined before the module under test is imported */
/* eslint-disable max-lines -- cohesive resolver suite: cache seeding, sweeper, renew-on-read, and refresh coalescing share one harness */
import { type FilePart } from '@kilocode/cloud-agent-sdk';
import { createElement, type FC } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FilePartCacheModule from './file-part-cache';

const getAttachmentDownloadUrlMutate = vi.hoisted(() =>
  vi.fn<
    (input: { messageUuid: string; filename: string }) => Promise<{
      signedUrl: string;
      key: string;
      expiresAt: string;
    }>
  >()
);
const listCacheEntriesCalls = vi.hoisted(() => ({ count: 0 }));

vi.mock('./file-part-cache', async importOriginal => {
  const actual = await importOriginal<typeof FilePartCacheModule>();
  return {
    ...actual,
    listFilePartCacheEntries: (...args: Parameters<typeof actual.listFilePartCacheEntries>) => {
      listCacheEntriesCalls.count += 1;
      return actual.listFilePartCacheEntries(...args);
    },
  };
});

vi.mock('@/lib/trpc', () => ({
  trpcClient: {
    cloudAgentNext: {
      getAttachmentDownloadUrl: { mutate: getAttachmentDownloadUrlMutate },
    },
  },
}));

vi.mock('expo-file-system', () => ({
  Directory: vi.fn(),
  File: vi.fn(),
  Paths: { cache: 'file:///cache' },
}));

vi.mock('@/lib/share-remote-file', () => ({
  getSafeCacheFilename: ({ id, filename }: { id: string; filename: string }) => `${id}-${filename}`,
}));

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';

import {
  __resetFilePartCacheForTests,
  cacheFilePart,
  clearFilePartCache,
  getFilePartCacheEntry,
  overwriteFilePartCacheEntry,
} from './file-part-cache';
import {
  __resetFilePartUrlResolverForTests,
  refreshFilePartUrl,
  useResolvedFilePartUrl,
} from './file-part-url-resolver';
import { UntrustedTranscriptContext } from './untrusted-transcript-context';

const R2_URL = `https://${['e115', 'e769', 'bcdd', '4c3d', '66af', '59d3', '332c', 'b394'].join(
  ''
)}.r2.cloudflarestorage.com`;

function stringLikeDataUrl(prefix: string, length: number): string {
  const fake = {
    length,
    startsWith(search: string) {
      return prefix.startsWith(search);
    },
    endsWith() {
      return false;
    },
    slice(start: number, end?: number) {
      if (start === 0 && end !== undefined) {
        return prefix.slice(start, end);
      }
      return 'QUJD';
    },
    toString() {
      return prefix;
    },
  };
  return fake as unknown as string;
}

function attachmentUrl(uuid: string, filename: string): string {
  return `file:///tmp/attachments/agent-1/user-1/${uuid}/${filename}`;
}

function makeFilePart(id: string, uuid: string, filename: string): FilePart {
  return {
    id,
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'file',
    mime: 'image/png',
    url: attachmentUrl(uuid, filename),
    filename,
  };
}

/** Seed an attachment entry that already carries a presigned URL. */
function cacheRenewableEntry(
  partId: string,
  attachment: { uuid: string; filename: string },
  configure: { urlExpiresAt?: number; url?: string }
): void {
  cacheFilePart(partId, {
    url: attachmentUrl(attachment.uuid, attachment.filename),
    mime: 'image/png',
    filename: attachment.filename,
  });
  overwriteFilePartCacheEntry(partId, {
    url: configure.url ?? `${R2_URL}/signed`,
    mime: 'image/png',
    filename: attachment.filename,
    ...(configure.urlExpiresAt !== undefined ? { urlExpiresAt: configure.urlExpiresAt } : {}),
  });
}

const ResolverProbe: FC<{ part: FilePart }> = ({ part }) => {
  const resolved = useResolvedFilePartUrl(part);
  return createElement(
    'Text',
    null,
    `${resolved.status}|${resolved.url ?? ''}|${resolved.renewing ?? false}`
  );
};

const UntrustedResolverProbe: FC<{ part: FilePart }> = ({ part }) => {
  const resolved = useResolvedFilePartUrl(part);
  return createElement(
    'Text',
    null,
    `${resolved.status}|${resolved.attachmentRef ? 'ref' : 'no-ref'}`
  );
};

const mounted: TestRenderer.ReactTestRenderer[] = [];

async function mountUntrustedProbe(part: FilePart): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    await Promise.resolve();
    ref.current = TestRenderer.create(
      createElement(
        UntrustedTranscriptContext.Provider,
        { value: true },
        createElement(UntrustedResolverProbe, { part })
      )
    );
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  mounted.push(renderer);
  return renderer;
}

async function mountProbe(part: FilePart): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    await Promise.resolve();
    ref.current = TestRenderer.create(createElement(ResolverProbe, { part }));
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  mounted.push(renderer);
  return renderer;
}

function textOf(renderer: TestRenderer.ReactTestRenderer): string {
  const node = renderer.root.find(n => typeof n.type === 'string' && (n.type as string) === 'Text');
  return node.props.children as string;
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function advance(ms: number): void {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

type PresignPath = 'initial' | 'renew-on-read' | 'sweep' | 'refresh';
type PresignResult = { signedUrl: string; key: string; expiresAt: string };

async function startPendingPresign(path: PresignPath) {
  const uuid = '11111111-1111-4111-8111-111111111111';
  const part = makeFilePart('part-1', uuid, 'a.png');
  cacheFilePart(part.id, part);
  if (path !== 'initial') {
    cacheRenewableEntry(
      part.id,
      { uuid, filename: 'a.png' },
      { urlExpiresAt: Date.now() + (path === 'sweep' ? 130_000 : -1000) }
    );
  }
  if (path === 'refresh') {
    return { refresh: refreshFilePartUrl(part.id) };
  }
  const renderer = await mountProbe(part);
  if (path === 'sweep') {
    advance(30_000);
  }
  act(() => {
    renderer.unmount();
  });
  return { refresh: undefined };
}

function settlePresign(
  request: PromiseWithResolvers<PresignResult>,
  outcome: 'success' | 'failure',
  signedUrl: string
): void {
  if (outcome === 'failure') {
    request.reject(new Error('presign failed'));
    return;
  }
  request.resolve({ signedUrl, key: 'k', expiresAt: '2099-01-01T00:00:00Z' });
}

beforeEach(() => {
  vi.useFakeTimers();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  __resetFilePartCacheForTests();
  __resetFilePartUrlResolverForTests();
  listCacheEntriesCalls.count = 0;
  getAttachmentDownloadUrlMutate.mockReset();
  getAttachmentDownloadUrlMutate.mockResolvedValue({
    signedUrl: `${R2_URL}/signed`,
    key: 'k',
    expiresAt: '2099-01-01T00:00:00Z',
  });
});

afterEach(() => {
  act(() => {
    for (const renderer of mounted) {
      renderer.unmount();
    }
  });
  mounted.length = 0;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('useResolvedFilePartUrl inline data budget', () => {
  it('leaves an oversized inline data URL unavailable instead of returning it raw', async () => {
    const part: FilePart = {
      ...makeFilePart('part-oversized', '11111111-1111-4111-8111-111111111111', 'big.pdf'),
      mime: 'application/pdf',
      url: stringLikeDataUrl('data:application/pdf;base64,', 300 * 1024 * 1024),
    };

    const renderer = await mountProbe(part);
    await flushMicrotasks();

    expect(textOf(renderer)).toBe('unavailable||false');
    expect(getFilePartCacheEntry('part-oversized')).toBeUndefined();
    expect(getAttachmentDownloadUrlMutate).not.toHaveBeenCalled();
  });

  it('leaves an inline data URL over the raw inline cap unavailable when decoded size fits', async () => {
    const part: FilePart = {
      ...makeFilePart('part-oversized-raw', '11111111-1111-4111-8111-111111111111', 'big.pdf'),
      mime: 'application/pdf',
      url: stringLikeDataUrl('data:application/pdf;base64,', 220 * 1024 * 1024),
    };

    const renderer = await mountProbe(part);
    await flushMicrotasks();

    expect(textOf(renderer)).toBe('unavailable||false');
    expect(getFilePartCacheEntry('part-oversized-raw')).toBeUndefined();
    expect(getAttachmentDownloadUrlMutate).not.toHaveBeenCalled();
  });

  it('still renders an inline data URL within the budget', async () => {
    const part: FilePart = {
      ...makeFilePart('part-small-data', '11111111-1111-4111-8111-111111111111', 'small.pdf'),
      mime: 'application/pdf',
      url: 'data:application/pdf;base64,QUJD',
    };

    const renderer = await mountProbe(part);
    await flushMicrotasks();

    expect(textOf(renderer)).toBe('ready|data:application/pdf;base64,QUJD|false');
  });
});

describe('useResolvedFilePartUrl untrusted transcript', () => {
  it('never presigns, renews, or reads the viewer cache by an untrusted part id', async () => {
    const uuid = '11111111-1111-4111-8111-111111111111';
    const part = makeFilePart('part-1', uuid, 'a.png');
    cacheRenewableEntry(
      part.id,
      { uuid, filename: 'a.png' },
      { url: `${R2_URL}/cached`, urlExpiresAt: Date.now() - 1000 }
    );

    const renderer = await mountUntrustedProbe(part);
    await flushMicrotasks();
    advance(30_000);
    await flushMicrotasks();

    expect(textOf(renderer)).toBe('unavailable|no-ref');
    expect(getAttachmentDownloadUrlMutate).not.toHaveBeenCalled();
    expect(getFilePartCacheEntry('part-1')?.url).toBe(`${R2_URL}/cached`);
  });

  it('never starts the initial on-demand presign from an untrusted part id', async () => {
    const uuid = '11111111-1111-4111-8111-111111111111';
    const part = makeFilePart('part-1', uuid, 'a.png');
    cacheFilePart(part.id, part);
    expect(getFilePartCacheEntry('part-1')?.url).toBeUndefined();

    const renderer = await mountUntrustedProbe(part);
    await flushMicrotasks();
    advance(30_000);
    await flushMicrotasks();

    expect(textOf(renderer)).toBe('unavailable|no-ref');
    expect(getAttachmentDownloadUrlMutate).not.toHaveBeenCalled();
    const entry = getFilePartCacheEntry('part-1');
    expect(entry?.url).toBeUndefined();
    expect(entry?.attachmentRef).toBeDefined();
  });
});

describe('useResolvedFilePartUrl sweeper', () => {
  it('arms one shared timer for every subscriber', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const due = Date.now() + 900_000;
    const parts = [
      { id: 'part-1', uuid: '11111111-1111-4111-8111-111111111111', filename: 'a.png' },
      { id: 'part-2', uuid: '22222222-2222-4222-8222-222222222222', filename: 'b.png' },
      { id: 'part-3', uuid: '33333333-3333-4333-8333-333333333333', filename: 'c.png' },
    ];
    for (const { id, uuid, filename } of parts) {
      cacheRenewableEntry(id, { uuid, filename }, { urlExpiresAt: due });
      // eslint-disable-next-line no-await-in-loop -- each mount must commit sequentially under act
      await mountProbe(makeFilePart(id, uuid, filename));
    }

    // One timeout armed at the earliest due renew, and no fixed 30 s interval.
    expect(setIntervalSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    expect(setTimeoutSpy).toHaveBeenLastCalledWith(expect.any(Function), 900_000 - 120_000);
  });

  it('tracks earliest deadlines incrementally without copying or scanning the cache', async () => {
    const base = Date.now();
    const parts = Array.from({ length: 12 }, (_, index) => ({
      id: `part-${index + 1}`,
      uuid: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      filename: `file-${index + 1}.png`,
    }));
    for (const [index, { id, uuid, filename }] of parts.entries()) {
      cacheRenewableEntry(
        id,
        { uuid, filename },
        { urlExpiresAt: base + 900_000 + index * 60_000 }
      );
    }
    for (const { id, uuid, filename } of parts) {
      // eslint-disable-next-line no-await-in-loop -- each mount must commit sequentially under act
      await mountProbe(makeFilePart(id, uuid, filename));
    }
    expect(listCacheEntriesCalls.count).toBe(0);

    advance(900_000 - 120_000);
    await flushMicrotasks();

    // Only the earliest deadline is due; other entries are neither scanned nor renewed.
    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(1);
    expect(listCacheEntriesCalls.count).toBe(0);
  });

  it('re-arms the shared timer only when the earliest deadline, generation, or timer changes', async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const sharedTimerDelays = (): number[] =>
      setTimeoutSpy.mock.calls
        .map(call => call[1])
        .filter((delay): delay is number => typeof delay === 'number' && delay >= 30_000);
    const uuidA = '00000000-0000-4000-8000-000000000001';
    const uuidB = '00000000-0000-4000-8000-000000000002';
    const uuidC = '00000000-0000-4000-8000-000000000003';
    const uuidD = '00000000-0000-4000-8000-000000000004';
    const farExpiry = Date.parse('2099-01-01T00:00:00Z');

    cacheRenewableEntry(
      'part-a',
      { uuid: uuidA, filename: 'a.png' },
      { url: `${R2_URL}/a`, urlExpiresAt: farExpiry }
    );
    await mountProbe(makeFilePart('part-a', uuidA, 'a.png'));
    expect(sharedTimerDelays()).toEqual([2_147_483_647]);

    // A later mount sharing the earliest deadline performs no timer work.
    cacheRenewableEntry(
      'part-b',
      { uuid: uuidB, filename: 'b.png' },
      { url: `${R2_URL}/b`, urlExpiresAt: farExpiry }
    );
    await mountProbe(makeFilePart('part-b', uuidB, 'b.png'));
    expect(sharedTimerDelays()).toEqual([2_147_483_647]);

    // A presign whose fresh expiry keeps the same earliest deadline is also a no-op.
    await refreshFilePartUrl('part-a');
    expect(sharedTimerDelays()).toEqual([2_147_483_647]);

    // An earlier deadline re-arms the one shared timer.
    const earlierExpiry = Date.now() + 900_000;
    cacheRenewableEntry(
      'part-c',
      { uuid: uuidC, filename: 'c.png' },
      { url: `${R2_URL}/c`, urlExpiresAt: earlierExpiry }
    );
    await mountProbe(makeFilePart('part-c', uuidC, 'c.png'));
    expect(sharedTimerDelays()).toEqual([2_147_483_647, 900_000 - 120_000]);

    // A cache clear invalidates the armed generation even with the same deadline.
    // Unmount earlier probes first so they cannot re-resolve their own entries.
    act(() => {
      for (const renderer of mounted) {
        renderer.unmount();
      }
    });
    mounted.length = 0;
    clearFilePartCache();
    cacheRenewableEntry(
      'part-d',
      { uuid: uuidD, filename: 'd.png' },
      { url: `${R2_URL}/d`, urlExpiresAt: earlierExpiry }
    );
    await mountProbe(makeFilePart('part-d', uuidD, 'd.png'));
    expect(sharedTimerDelays()).toEqual([2_147_483_647, 900_000 - 120_000, 900_000 - 120_000]);

    // Timer expiry renews the due entry and re-arms for its advanced deadline.
    advance(900_000 - 120_000);
    await flushMicrotasks();
    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledWith({
      messageUuid: uuidD,
      filename: 'd.png',
    });
    expect(sharedTimerDelays()).toEqual([
      2_147_483_647,
      900_000 - 120_000,
      900_000 - 120_000,
      2_147_483_647,
    ]);
  });

  it('waits for the trusted far-future expiry instead of sweeping every 30s', async () => {
    vi.spyOn(globalThis, 'setInterval');
    const uuid = '11111111-1111-4111-8111-111111111111';
    const expiresAt = Date.now() + 900_000;
    cacheRenewableEntry(
      'part-1',
      { uuid, filename: 'a.png' },
      { url: `${R2_URL}/old`, urlExpiresAt: expiresAt }
    );
    getAttachmentDownloadUrlMutate.mockResolvedValue({
      signedUrl: `${R2_URL}/fresh`,
      key: 'k',
      expiresAt: '2040-01-01T00:00:00Z',
    });

    await mountProbe(makeFilePart('part-1', uuid, 'a.png'));

    advance(30_000);

    // A 900 s URL is nowhere near its 120 s renew window, so nothing sweeps.
    expect(getAttachmentDownloadUrlMutate).not.toHaveBeenCalled();

    advance(expiresAt - Date.now() - 120_000);

    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(1);
    await flushMicrotasks();

    expect(getFilePartCacheEntry('part-1')?.url).toBe(`${R2_URL}/fresh`);
    expect(getFilePartCacheEntry('part-1')?.urlExpiresAt).toBe(Date.parse('2040-01-01T00:00:00Z'));
  });

  it('caps a far-future expiry at the largest timeout the runtime accepts', async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const uuid = '11111111-1111-4111-8111-111111111111';
    // A delay above 2^31 - 1 ms overflows and would fire immediately; the
    // sweep must re-check at the ceiling instead of busy-looping.
    cacheRenewableEntry(
      'part-1',
      { uuid, filename: 'a.png' },
      { url: `${R2_URL}/old`, urlExpiresAt: Date.parse('2099-01-01T00:00:00Z') }
    );

    await mountProbe(makeFilePart('part-1', uuid, 'a.png'));

    expect(setTimeoutSpy).toHaveBeenLastCalledWith(expect.any(Function), 2_147_483_647);
  });

  it('renews a cached entry whose expiry is not finite instead of spinning at the floor', async () => {
    const uuid = '11111111-1111-4111-8111-111111111111';
    // An unparseable server `expiresAt` lands as NaN: parseTimestamp(...).getTime().
    cacheRenewableEntry('part-1', { uuid, filename: 'a.png' }, { urlExpiresAt: Number.NaN });

    await mountProbe(makeFilePart('part-1', uuid, 'a.png'));
    await flushMicrotasks();

    // A NaN delay would make setTimeout fire after ~1 ms and the sweep re-arm
    // forever, and a NaN expiry never compares as due, so the malformed entry is
    // renewed at once and its finite replacement expiry governs the sweep again.
    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(1);
    expect(getFilePartCacheEntry('part-1')?.urlExpiresAt).toBe(Date.parse('2099-01-01T00:00:00Z'));
  });

  it('lets a finite sibling deadline govern after renewing a malformed entry', async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const badUuid = '11111111-1111-4111-8111-111111111111';
    const farUuid = '22222222-2222-4222-8222-222222222222';
    // The malformed entry is stored first so it is visited before any finite
    // one: its NaN used to be the last word on `soonest`, pinning the whole
    // shared sweep to the 30 s floor and never renewing itself.
    cacheRenewableEntry(
      'part-1',
      { uuid: badUuid, filename: 'a.png' },
      { url: `${R2_URL}/bad`, urlExpiresAt: Number.NaN }
    );
    const farDue = Date.now() + 900_000;
    cacheRenewableEntry(
      'part-2',
      { uuid: farUuid, filename: 'b.png' },
      { url: `${R2_URL}/far`, urlExpiresAt: farDue }
    );
    await mountProbe(makeFilePart('part-1', badUuid, 'a.png'));
    await mountProbe(makeFilePart('part-2', farUuid, 'b.png'));
    await flushMicrotasks();

    // Only the malformed entry is renewed; the far sibling is untouched.
    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(1);
    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledWith({
      messageUuid: badUuid,
      filename: 'a.png',
    });
    // The sweep waits for the sibling's real deadline, not the 30 s floor.
    expect(setTimeoutSpy.mock.calls.map(call => call[1])).toContain(farDue - Date.now() - 120_000);
  });

  it('renews each due entry exactly once per sweep', async () => {
    vi.spyOn(globalThis, 'setInterval');
    const uuid1 = '11111111-1111-4111-8111-111111111111';
    const uuid2 = '22222222-2222-4222-8222-222222222222';
    // Not due on read (> 120s), but due after the first 30s tick.
    const nearlyDue = Date.now() + 130_000;
    cacheRenewableEntry('part-1', { uuid: uuid1, filename: 'a.png' }, { urlExpiresAt: nearlyDue });
    cacheRenewableEntry('part-2', { uuid: uuid2, filename: 'b.png' }, { urlExpiresAt: nearlyDue });
    await mountProbe(makeFilePart('part-1', uuid1, 'a.png'));
    await mountProbe(makeFilePart('part-2', uuid2, 'b.png'));

    expect(getAttachmentDownloadUrlMutate).not.toHaveBeenCalled();

    advance(30_000);

    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(2);
    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledWith({
      messageUuid: uuid1,
      filename: 'a.png',
    });
    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledWith({
      messageUuid: uuid2,
      filename: 'b.png',
    });
  });

  it('keeps ready status and the last URL while a renew is in flight', async () => {
    const uuid = '11111111-1111-4111-8111-111111111111';
    cacheRenewableEntry(
      'part-1',
      { uuid, filename: 'a.png' },
      {
        url: `${R2_URL}/old`,
        urlExpiresAt: Date.now() + 130_000,
      }
    );
    // An unresolved mutate keeps the renew in flight past the tick.
    getAttachmentDownloadUrlMutate.mockReturnValue(new Promise<never>(() => undefined));

    const renderer = await mountProbe(makeFilePart('part-1', uuid, 'a.png'));
    expect(textOf(renderer)).toBe(`ready|${R2_URL}/old|false`);

    advance(30_000);

    expect(textOf(renderer)).toBe(`ready|${R2_URL}/old|true`);
  });

  it('clears renewing after a failed renew and keeps the last URL ready', async () => {
    const uuid = '11111111-1111-4111-8111-111111111111';
    cacheRenewableEntry(
      'part-1',
      { uuid, filename: 'a.png' },
      {
        url: `${R2_URL}/old`,
        urlExpiresAt: Date.now() + 130_000,
      }
    );
    getAttachmentDownloadUrlMutate.mockRejectedValueOnce(new Error('presign failed'));

    const renderer = await mountProbe(makeFilePart('part-1', uuid, 'a.png'));
    expect(textOf(renderer)).toBe(`ready|${R2_URL}/old|false`);

    advance(30_000);
    expect(textOf(renderer)).toBe(`ready|${R2_URL}/old|true`);

    await flushMicrotasks();

    expect(textOf(renderer)).toBe(`ready|${R2_URL}/old|false`);
  });

  it('never sweeps off-screen cached entries and renews them on remount', async () => {
    const offscreenUuid = '11111111-1111-4111-8111-111111111111';
    const mountedUuid = '22222222-2222-4222-8222-222222222222';
    const now = Date.now();
    // Off-screen entry is due on the next 30 s tick, but never mounted.
    cacheRenewableEntry(
      'part-offscreen',
      { uuid: offscreenUuid, filename: 'a.png' },
      { url: `${R2_URL}/offscreen-old`, urlExpiresAt: now + 130_000 }
    );
    cacheRenewableEntry(
      'part-mounted',
      { uuid: mountedUuid, filename: 'b.png' },
      { url: `${R2_URL}/mounted-old`, urlExpiresAt: now + 900_000 }
    );
    await mountProbe(makeFilePart('part-mounted', mountedUuid, 'b.png'));

    advance(30_000);
    await flushMicrotasks();
    expect(getAttachmentDownloadUrlMutate).not.toHaveBeenCalled();

    // Mounting the off-screen part resumes renewing via the read path.
    const renderer = await mountProbe(makeFilePart('part-offscreen', offscreenUuid, 'a.png'));
    await flushMicrotasks();
    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(1);
    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledWith({
      messageUuid: offscreenUuid,
      filename: 'a.png',
    });
    expect(textOf(renderer)).toBe(`ready|${R2_URL}/signed|false`);
  });

  it('re-arms to the remaining subscriber deadline after a part unmounts', async () => {
    const unmountedUuid = '11111111-1111-4111-8111-111111111111';
    const mountedUuid = '22222222-2222-4222-8222-222222222222';
    const now = Date.now();
    cacheRenewableEntry(
      'part-unmounted',
      { uuid: unmountedUuid, filename: 'a.png' },
      { url: `${R2_URL}/first-old`, urlExpiresAt: now + 130_000 }
    );
    cacheRenewableEntry(
      'part-mounted',
      { uuid: mountedUuid, filename: 'b.png' },
      { url: `${R2_URL}/second-old`, urlExpiresAt: now + 900_000 }
    );
    const first = await mountProbe(makeFilePart('part-unmounted', unmountedUuid, 'a.png'));
    await mountProbe(makeFilePart('part-mounted', mountedUuid, 'b.png'));

    act(() => {
      first.unmount();
    });
    advance(30_000);
    await flushMicrotasks();

    expect(getAttachmentDownloadUrlMutate).not.toHaveBeenCalled();
  });
});

describe('useResolvedFilePartUrl renew-on-read', () => {
  it('renews on read when urlExpiresAt is missing, keeping the last URL', async () => {
    const uuid = '11111111-1111-4111-8111-111111111111';
    cacheRenewableEntry('part-1', { uuid, filename: 'a.png' }, { url: `${R2_URL}/old` });

    const renderer = await mountProbe(makeFilePart('part-1', uuid, 'a.png'));

    // The renew completes on read; the probe never dropped to resolving.
    expect(textOf(renderer)).toBe(`ready|${R2_URL}/signed|false`);
    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(1);
    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledWith({
      messageUuid: uuid,
      filename: 'a.png',
    });
    expect(getFilePartCacheEntry('part-1')?.urlExpiresAt).toBe(Date.parse('2099-01-01T00:00:00Z'));
  });

  it('keeps ready status and the last URL while a read-path renew is in flight', async () => {
    const uuid = '11111111-1111-4111-8111-111111111111';
    cacheRenewableEntry('part-1', { uuid, filename: 'a.png' }, { url: `${R2_URL}/old` });
    getAttachmentDownloadUrlMutate.mockReturnValue(new Promise<never>(() => undefined));

    const renderer = await mountProbe(makeFilePart('part-1', uuid, 'a.png'));

    expect(textOf(renderer)).toBe(`ready|${R2_URL}/old|true`);
  });

  it('parses the server expiresAt ISO into the cached urlExpiresAt', async () => {
    getAttachmentDownloadUrlMutate.mockResolvedValue({
      signedUrl: `${R2_URL}/fresh`,
      key: 'k',
      expiresAt: '2040-01-01T12:34:56Z',
    });
    const uuid = '22222222-2222-4222-8222-222222222222';
    cacheFilePart('part-1', {
      url: attachmentUrl(uuid, 'a.png'),
      mime: 'image/png',
      filename: 'a.png',
    });

    await mountProbe(makeFilePart('part-1', uuid, 'a.png'));
    await flushMicrotasks();

    expect(getFilePartCacheEntry('part-1')?.urlExpiresAt).toBe(Date.parse('2040-01-01T12:34:56Z'));
  });
});

describe('presign URL validation', () => {
  const uuid = '11111111-1111-4111-8111-111111111111';

  it('marks the entry failed when the presigned URL is not an allowed R2 URL', async () => {
    getAttachmentDownloadUrlMutate.mockResolvedValue({
      signedUrl: 'https://evil.example/signed',
      key: 'k',
      expiresAt: '2099-01-01T00:00:00Z',
    });
    const part = makeFilePart('part-1', uuid, 'a.png');
    cacheFilePart(part.id, part);

    const renderer = await mountProbe(part);
    await flushMicrotasks();

    expect(textOf(renderer)).toBe('error||false');
    expect(getFilePartCacheEntry('part-1')?.resolveFailed).toBe(true);
    expect(getFilePartCacheEntry('part-1')?.url).toBeUndefined();
  });

  it('records a failed initial resolve before any cache entry exists', async () => {
    getAttachmentDownloadUrlMutate.mockRejectedValueOnce(new Error('presign failed'));
    const part = makeFilePart('part-1', uuid, 'a.png');

    const renderer = await mountProbe(part);
    await flushMicrotasks();

    expect(textOf(renderer)).toBe('error||false');
    expect(getFilePartCacheEntry('part-1')).toEqual({
      mime: 'image/png',
      filename: 'a.png',
      attachmentRef: { messageUuid: uuid, filename: 'a.png' },
      resolveFailed: true,
    });
  });

  it('clears renewing and keeps the last good URL when a renew returns an untrusted URL', async () => {
    const r2Url = `${R2_URL}/old`;
    cacheRenewableEntry('part-1', { uuid, filename: 'a.png' }, { url: r2Url });
    getAttachmentDownloadUrlMutate.mockResolvedValue({
      signedUrl: 'http://127.0.0.1/signed',
      key: 'k',
      expiresAt: '2099-01-01T00:00:00Z',
    });

    await expect(refreshFilePartUrl('part-1')).resolves.toBe(false);

    expect(getFilePartCacheEntry('part-1')?.url).toBe(r2Url);
    expect(getFilePartCacheEntry('part-1')).not.toHaveProperty('renewing');
    expect(getFilePartCacheEntry('part-1')).not.toHaveProperty('resolveFailed');
  });

  it('marks the entry failed when the presigned URL is a data URL', async () => {
    getAttachmentDownloadUrlMutate.mockResolvedValue({
      signedUrl: 'data:image/png;base64,QUJD',
      key: 'k',
      expiresAt: '2099-01-01T00:00:00Z',
    });
    const part = makeFilePart('part-1', uuid, 'a.png');
    cacheFilePart(part.id, part);

    const renderer = await mountProbe(part);
    await flushMicrotasks();

    expect(textOf(renderer)).toBe('error||false');
    expect(getFilePartCacheEntry('part-1')?.resolveFailed).toBe(true);
    expect(getFilePartCacheEntry('part-1')?.url).toBeUndefined();
  });
});

describe('refreshFilePartUrl', () => {
  it('marks renewing, stores a parsed expiry on success, and clears on failure', async () => {
    const uuid = '11111111-1111-4111-8111-111111111111';
    cacheRenewableEntry('part-1', { uuid, filename: 'a.png' }, { url: `${R2_URL}/old` });

    getAttachmentDownloadUrlMutate.mockResolvedValue({
      signedUrl: `${R2_URL}/new`,
      key: 'k',
      expiresAt: '2041-02-03T04:05:06Z',
    });
    await expect(refreshFilePartUrl('part-1')).resolves.toBe(true);
    expect(getFilePartCacheEntry('part-1')?.url).toBe(`${R2_URL}/new`);
    expect(getFilePartCacheEntry('part-1')?.urlExpiresAt).toBe(Date.parse('2041-02-03T04:05:06Z'));
    expect(getFilePartCacheEntry('part-1')).not.toHaveProperty('renewing');

    getAttachmentDownloadUrlMutate.mockRejectedValueOnce(new Error('presign failed'));
    await expect(refreshFilePartUrl('part-1')).resolves.toBe(false);
    expect(getFilePartCacheEntry('part-1')).not.toHaveProperty('renewing');
    expect(getFilePartCacheEntry('part-1')?.url).toBe(`${R2_URL}/new`);
  });

  it('shares one in-flight set with the sweep so a retry presign is not duplicated', async () => {
    const uuid = '11111111-1111-4111-8111-111111111111';
    const uuid2 = '22222222-2222-4222-8222-222222222222';
    // Neither part is due on mount (expiry > 120s), but both come due on the
    // first 30s sweep tick.
    cacheRenewableEntry(
      'part-1',
      { uuid, filename: 'a.png' },
      { url: `${R2_URL}/old`, urlExpiresAt: Date.now() + 130_000 }
    );
    cacheRenewableEntry(
      'part-2',
      { uuid: uuid2, filename: 'b.png' },
      { url: `${R2_URL}/old2`, urlExpiresAt: Date.now() + 130_000 }
    );
    await mountProbe(makeFilePart('part-1', uuid, 'a.png'));
    await mountProbe(makeFilePart('part-2', uuid2, 'b.png'));

    // A retry presign that stays in flight across the sweep tick, and a
    // successful renewal for part-2 so the sweep provably executes.
    getAttachmentDownloadUrlMutate
      .mockReturnValueOnce(new Promise<never>(() => undefined))
      .mockResolvedValueOnce({
        signedUrl: `${R2_URL}/new2`,
        key: 'k',
        expiresAt: '2099-01-01T00:00:00Z',
      });

    act(() => {
      void refreshFilePartUrl('part-1');
    });

    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(1);
    expect(getFilePartCacheEntry('part-1')?.renewing).toBe(true);

    advance(30_000);
    await flushMicrotasks();

    // part-2's renewal proves the sweep ran; part-1 was not presigned a second
    // time by the sweep while its refresh was already in flight.
    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(2);
    expect(getAttachmentDownloadUrlMutate).toHaveBeenNthCalledWith(1, {
      messageUuid: uuid,
      filename: 'a.png',
    });
    expect(getAttachmentDownloadUrlMutate).toHaveBeenNthCalledWith(2, {
      messageUuid: uuid2,
      filename: 'b.png',
    });
    expect(getFilePartCacheEntry('part-1')?.renewing).toBe(true);
    expect(getFilePartCacheEntry('part-2')?.url).toBe(`${R2_URL}/new2`);
    expect(getFilePartCacheEntry('part-2')).not.toHaveProperty('renewing');
  });

  it('no-ops a retry during an in-flight sweep presign without clearing renewing early', async () => {
    const uuid1 = '11111111-1111-4111-8111-111111111111';
    // Not due on read (> 120s), but due after the first 30s tick.
    cacheRenewableEntry(
      'part-1',
      { uuid: uuid1, filename: 'a.png' },
      { url: `${R2_URL}/old`, urlExpiresAt: Date.now() + 130_000 }
    );
    cacheRenewableEntry(
      'part-2',
      { uuid: '22222222-2222-4222-8222-222222222222', filename: 'b.png' },
      { url: `${R2_URL}/old2`, urlExpiresAt: Date.now() + 900_000 }
    );
    await mountProbe(makeFilePart('part-1', uuid1, 'a.png'));
    await mountProbe(makeFilePart('part-2', '22222222-2222-4222-8222-222222222222', 'b.png'));

    // The sweep presign stays in flight.
    const sweepHolder: { reject?: (error: Error) => void } = {};
    getAttachmentDownloadUrlMutate.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        sweepHolder.reject = reject;
      })
    );

    advance(30_000);

    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(1);
    expect(getFilePartCacheEntry('part-1')?.renewing).toBe(true);

    // A retry during the in-flight sweep presign must be a no-op: no second
    // mutate and no early clearFilePartRenewing.
    await expect(refreshFilePartUrl('part-1')).resolves.toBe(false);

    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(1);
    expect(getFilePartCacheEntry('part-1')?.renewing).toBe(true);

    // The renewing mark clears only when the in-flight presign settles.
    await act(async () => {
      sweepHolder.reject?.(new Error('presign failed'));
      await Promise.resolve();
    });

    expect(getFilePartCacheEntry('part-1')).not.toHaveProperty('renewing');
    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(1);
  });
});

describe.each(['initial', 'renew-on-read', 'sweep', 'refresh'] as const)(
  '%s presign across a cache clear',
  path => {
    it.each(['success', 'failure'] as const)(
      'discards stale %s and allows a subsequent request for the same file',
      async outcome => {
        const stale = Promise.withResolvers<PresignResult>();
        getAttachmentDownloadUrlMutate.mockReturnValueOnce(stale.promise);
        const previous = await startPendingPresign(path);
        expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(1);

        clearFilePartCache();
        settlePresign(stale, outcome, `${R2_URL}/stale`);
        await flushMicrotasks();

        expect(getFilePartCacheEntry('part-1')).toBeUndefined();
        if (previous.refresh) {
          await expect(previous.refresh).resolves.toBe(false);
        }
        const next = await startPendingPresign(path);
        await flushMicrotasks();

        expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(2);
        expect(getFilePartCacheEntry('part-1')?.url).toBe(`${R2_URL}/signed`);
        expect(getFilePartCacheEntry('part-1')).not.toHaveProperty('resolveFailed');
        expect(getFilePartCacheEntry('part-1')).not.toHaveProperty('renewing');
        if (next.refresh) {
          await expect(next.refresh).resolves.toBe(true);
        }
      }
    );

    it.each(['success', 'failure'] as const)(
      'keeps a newer request pending when stale %s settles',
      async outcome => {
        const stale = Promise.withResolvers<PresignResult>();
        const fresh = Promise.withResolvers<PresignResult>();
        getAttachmentDownloadUrlMutate
          .mockReturnValueOnce(stale.promise)
          .mockReturnValueOnce(fresh.promise);
        const previous = await startPendingPresign(path);

        clearFilePartCache();
        const next = await startPendingPresign(path);
        expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(2);
        const pendingEntry = getFilePartCacheEntry('part-1');

        settlePresign(stale, outcome, `${R2_URL}/stale`);
        await flushMicrotasks();

        expect(getFilePartCacheEntry('part-1')).toBe(pendingEntry);
        if (previous.refresh) {
          await expect(previous.refresh).resolves.toBe(false);
        }
        await expect(refreshFilePartUrl('part-1')).resolves.toBe(false);
        expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(2);

        settlePresign(fresh, 'success', `${R2_URL}/fresh`);
        await flushMicrotasks();

        expect(getFilePartCacheEntry('part-1')?.url).toBe(`${R2_URL}/fresh`);
        expect(getFilePartCacheEntry('part-1')).not.toHaveProperty('resolveFailed');
        expect(getFilePartCacheEntry('part-1')).not.toHaveProperty('renewing');
        if (next.refresh) {
          await expect(next.refresh).resolves.toBe(true);
        }
      }
    );

    it.each(['success', 'failure'] as const)(
      'preserves a newer result when stale %s settles last',
      async outcome => {
        const stale = Promise.withResolvers<PresignResult>();
        const fresh = Promise.withResolvers<PresignResult>();
        getAttachmentDownloadUrlMutate
          .mockReturnValueOnce(stale.promise)
          .mockReturnValueOnce(fresh.promise);
        const previous = await startPendingPresign(path);

        clearFilePartCache();
        const next = await startPendingPresign(path);
        expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(2);
        settlePresign(fresh, 'success', `${R2_URL}/fresh`);
        await flushMicrotasks();
        const currentEntry = getFilePartCacheEntry('part-1');
        expect(currentEntry?.url).toBe(`${R2_URL}/fresh`);

        settlePresign(stale, outcome, `${R2_URL}/stale`);
        await flushMicrotasks();

        expect(getFilePartCacheEntry('part-1')).toBe(currentEntry);
        if (previous.refresh) {
          await expect(previous.refresh).resolves.toBe(false);
        }
        if (next.refresh) {
          await expect(next.refresh).resolves.toBe(true);
        }
        await expect(refreshFilePartUrl('part-1')).resolves.toBe(true);
        expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(3);
      }
    );
  }
);

describe('refreshFilePartUrl across an authentication epoch change', () => {
  it.each(['success', 'failure'] as const)(
    'ignores stale %s without modifying or releasing a newer request',
    async outcome => {
      const stale = Promise.withResolvers<PresignResult>();
      const fresh = Promise.withResolvers<PresignResult>();
      getAttachmentDownloadUrlMutate
        .mockReturnValueOnce(stale.promise)
        .mockReturnValueOnce(fresh.promise);
      const previous = await startPendingPresign('refresh');

      bumpAuthEpoch();
      const next = refreshFilePartUrl('part-1');
      expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(2);
      const pendingEntry = getFilePartCacheEntry('part-1');
      settlePresign(stale, outcome, `${R2_URL}/stale`);
      await flushMicrotasks();

      expect(getFilePartCacheEntry('part-1')).toBe(pendingEntry);
      await expect(previous.refresh).resolves.toBe(false);
      await expect(refreshFilePartUrl('part-1')).resolves.toBe(false);
      expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(2);

      settlePresign(fresh, 'success', `${R2_URL}/fresh`);
      await expect(next).resolves.toBe(true);
      expect(getFilePartCacheEntry('part-1')?.url).toBe(`${R2_URL}/fresh`);
    }
  );
});

describe('presign concurrency limit', () => {
  const parts = Array.from({ length: 6 }, (_, index) => ({
    id: `part-${index + 1}`,
    uuid: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
    filename: `file-${index + 1}.png`,
  }));

  it('caps simultaneous mutations and drains queued attachments in order', async () => {
    const requestsByUuid = new Map<string, PromiseWithResolvers<PresignResult>>();
    getAttachmentDownloadUrlMutate.mockImplementation(
      (input: { messageUuid: string; filename: string }) => {
        const request = Promise.withResolvers<PresignResult>();
        requestsByUuid.set(input.messageUuid, request);
        return request.promise;
      }
    );
    for (const { id, uuid, filename } of parts) {
      cacheRenewableEntry(
        id,
        { uuid, filename },
        { url: `${R2_URL}/${id}-old`, urlExpiresAt: Date.now() + 130_000 }
      );
    }
    for (const { id, uuid, filename } of parts) {
      // eslint-disable-next-line no-await-in-loop -- each mount must commit sequentially under act
      await mountProbe(makeFilePart(id, uuid, filename));
    }

    advance(30_000);

    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(4);
    const initialUuids = getAttachmentDownloadUrlMutate.mock.calls.map(call => call[0].messageUuid);
    expect(new Set(initialUuids).size).toBe(4);
    const firstUuid = initialUuids[0] ?? '';

    // Sweep heap order for equal deadlines: part-1, part-3, part-6, part-2 are
    // active; part-5 then part-4 are queued.
    expect(initialUuids).toEqual([parts[0]?.uuid, parts[2]?.uuid, parts[5]?.uuid, parts[1]?.uuid]);

    // A duplicate request for a queued part does not issue another mutation.
    await expect(refreshFilePartUrl('part-5')).resolves.toBe(false);
    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(4);

    const firstRequest = requestsByUuid.get(initialUuids[0] ?? '');
    expect(firstRequest).toBeDefined();
    if (!firstRequest) {
      throw new Error('missing first presign request');
    }
    settlePresign(firstRequest, 'success', `${R2_URL}/fresh-0`);
    await flushMicrotasks();

    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(5);
    const fifthUuid = getAttachmentDownloadUrlMutate.mock.calls[4]?.[0]?.messageUuid;
    expect(fifthUuid).toBe(parts[4]?.uuid);

    const fifthRequest = requestsByUuid.get(fifthUuid ?? '');
    expect(fifthRequest).toBeDefined();
    if (!fifthRequest) {
      throw new Error('missing fifth presign request');
    }
    settlePresign(fifthRequest, 'success', `${R2_URL}/fresh-1`);
    await flushMicrotasks();

    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(6);
    const sixthUuid = getAttachmentDownloadUrlMutate.mock.calls[5]?.[0]?.messageUuid;
    expect(sixthUuid).toBe(parts[3]?.uuid);

    for (const [uuid, request] of requestsByUuid) {
      if (uuid !== firstUuid && uuid !== fifthUuid) {
        settlePresign(request, 'success', `${R2_URL}/fresh`);
      }
    }
    await flushMicrotasks();
  });

  it('replaces a queued task whose cache entry was evicted', async () => {
    const requestsByUuid = new Map<string, PromiseWithResolvers<PresignResult>>();
    getAttachmentDownloadUrlMutate.mockImplementation(
      (input: { messageUuid: string; filename: string }) => {
        const request = Promise.withResolvers<PresignResult>();
        requestsByUuid.set(input.messageUuid, request);
        return request.promise;
      }
    );
    for (const { id, uuid, filename } of parts) {
      cacheRenewableEntry(
        id,
        { uuid, filename },
        { url: `${R2_URL}/${id}-old`, urlExpiresAt: Date.now() + 900_000 }
      );
    }
    const active = parts.slice(0, 4).map(({ id }) => refreshFilePartUrl(id));
    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(4);
    const stale = refreshFilePartUrl('part-5');
    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(4);

    const queuedPart = parts[4];
    if (!queuedPart) {
      throw new Error('missing queued part');
    }
    advance(30 * 60 * 1000 + 1);
    const renderer = await mountProbe(
      makeFilePart(queuedPart.id, queuedPart.uuid, queuedPart.filename)
    );
    await expect(stale).resolves.toBe(false);
    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(4);

    const firstUuid = getAttachmentDownloadUrlMutate.mock.calls[0]?.[0]?.messageUuid ?? '';
    for (const [uuid, request] of requestsByUuid) {
      if (uuid !== firstUuid) {
        settlePresign(request, 'success', `${R2_URL}/fresh`);
      }
    }
    const firstRequest = requestsByUuid.get(firstUuid);
    expect(firstRequest).toBeDefined();
    if (!firstRequest) {
      throw new Error('missing first presign request');
    }
    settlePresign(firstRequest, 'success', `${R2_URL}/fresh`);
    await flushMicrotasks();

    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(5);
    expect(getAttachmentDownloadUrlMutate).toHaveBeenLastCalledWith({
      messageUuid: queuedPart.uuid,
      filename: queuedPart.filename,
    });
    const initialRequest = requestsByUuid.get(queuedPart.uuid);
    expect(initialRequest).toBeDefined();
    if (!initialRequest) {
      throw new Error('missing initial presign request');
    }
    settlePresign(initialRequest, 'success', `${R2_URL}/initial-5`);
    await flushMicrotasks();
    for (const promise of active) {
      // eslint-disable-next-line no-await-in-loop -- drain each pending refresh
      await expect(promise).resolves.toBe(true);
    }
    expect(getFilePartCacheEntry(queuedPart.id)?.url).toBe(`${R2_URL}/initial-5`);
    expect(textOf(renderer)).toBe(`ready|${R2_URL}/initial-5|false`);
  });

  it('caps initial resolutions and drains them before a cache entry exists', async () => {
    const requestsByUuid = new Map<string, PromiseWithResolvers<PresignResult>>();
    getAttachmentDownloadUrlMutate.mockImplementation(
      (input: { messageUuid: string; filename: string }) => {
        const request = Promise.withResolvers<PresignResult>();
        requestsByUuid.set(input.messageUuid, request);
        return request.promise;
      }
    );
    for (const { id, uuid, filename } of parts) {
      // eslint-disable-next-line no-await-in-loop -- each mount must commit sequentially under act
      await mountProbe(makeFilePart(id, uuid, filename));
    }

    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(4);
    const issued = getAttachmentDownloadUrlMutate.mock.calls.map(call => call[0].messageUuid);
    expect(new Set(issued).size).toBe(4);

    let settled = 0;
    while (settled < parts.length) {
      const nextUuid = getAttachmentDownloadUrlMutate.mock.calls[settled]?.[0]?.messageUuid ?? '';
      const request = requestsByUuid.get(nextUuid);
      if (!request) {
        throw new Error('missing presign request');
      }
      settled += 1;
      settlePresign(request, 'success', `${R2_URL}/initial-${settled}`);
      // eslint-disable-next-line no-await-in-loop -- each settlement drains the next queued slot
      await flushMicrotasks();
      expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(
        Math.min(4 + settled, parts.length)
      );
    }
    for (const [index, { id, uuid, filename }] of parts.entries()) {
      const entry = getFilePartCacheEntry(id);
      expect(entry?.url).toBe(`${R2_URL}/initial-${index + 1}`);
      expect(entry?.urlExpiresAt).toBe(Date.parse('2099-01-01T00:00:00Z'));
      expect(entry?.attachmentRef).toEqual({ messageUuid: uuid, filename });
    }
  });

  it('shares the concurrency limit with explicit refresh requests', async () => {
    const requestsByUuid = new Map<string, PromiseWithResolvers<PresignResult>>();
    getAttachmentDownloadUrlMutate.mockImplementation(
      (input: { messageUuid: string; filename: string }) => {
        const request = Promise.withResolvers<PresignResult>();
        requestsByUuid.set(input.messageUuid, request);
        return request.promise;
      }
    );
    for (const { id, uuid, filename } of parts.slice(0, 4)) {
      cacheRenewableEntry(
        id,
        { uuid, filename },
        { url: `${R2_URL}/${id}-old`, urlExpiresAt: Date.now() + 130_000 }
      );
    }
    for (const { id, uuid, filename } of parts.slice(0, 4)) {
      // eslint-disable-next-line no-await-in-loop -- each mount must commit sequentially under act
      await mountProbe(makeFilePart(id, uuid, filename));
    }
    const extraUuid = '00000000-0000-4000-8000-000000000099';
    cacheRenewableEntry(
      'part-extra',
      { uuid: extraUuid, filename: 'extra.png' },
      { url: `${R2_URL}/extra-old`, urlExpiresAt: Date.now() + 900_000 }
    );

    advance(30_000);
    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(4);

    const extra = refreshFilePartUrl('part-extra');
    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(4);

    const firstUuid = getAttachmentDownloadUrlMutate.mock.calls[0]?.[0]?.messageUuid ?? '';
    const firstRequest = requestsByUuid.get(firstUuid);
    expect(firstRequest).toBeDefined();
    if (!firstRequest) {
      throw new Error('missing first presign request');
    }
    settlePresign(firstRequest, 'success', `${R2_URL}/fresh-1`);
    await flushMicrotasks();

    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(5);
    expect(getAttachmentDownloadUrlMutate).toHaveBeenLastCalledWith({
      messageUuid: extraUuid,
      filename: 'extra.png',
    });
    const extraRequest = requestsByUuid.get(extraUuid);
    expect(extraRequest).toBeDefined();
    if (!extraRequest) {
      throw new Error('missing extra presign request');
    }
    settlePresign(extraRequest, 'success', `${R2_URL}/fresh-extra`);
    await flushMicrotasks();
    await expect(extra).resolves.toBe(true);
    for (const [uuid, request] of requestsByUuid) {
      if (uuid !== extraUuid && uuid !== firstUuid) {
        settlePresign(request, 'success', `${R2_URL}/fresh`);
      }
    }
    await flushMicrotasks();
  });
});

describe('automatic renewal backoff', () => {
  it('backs off failed renewals across sweeps and remounts, then clears on success', async () => {
    const uuid = '11111111-1111-4111-8111-111111111111';
    const part = makeFilePart('part-1', uuid, 'a.png');
    cacheRenewableEntry(
      'part-1',
      { uuid, filename: 'a.png' },
      { url: `${R2_URL}/old`, urlExpiresAt: Date.now() + 130_000 }
    );
    getAttachmentDownloadUrlMutate.mockRejectedValueOnce(new Error('presign failed'));

    const renderer = await mountProbe(part);
    advance(30_000);
    await flushMicrotasks();

    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(1);
    expect(getFilePartCacheEntry('part-1')?.url).toBe(`${R2_URL}/old`);
    expect(getFilePartCacheEntry('part-1')).not.toHaveProperty('renewing');
    expect(getFilePartCacheEntry('part-1')?.renewFailureCount).toBe(1);
    expect(getFilePartCacheEntry('part-1')?.renewRetryAt).toBe(Date.now() + 30_000);

    act(() => {
      renderer.unmount();
    });
    const remounted = await mountProbe(part);
    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(1);

    advance(29_999);
    await flushMicrotasks();
    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(1);

    advance(1);
    await flushMicrotasks();
    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(2);
    expect(getFilePartCacheEntry('part-1')?.url).toBe(`${R2_URL}/signed`);
    expect(getFilePartCacheEntry('part-1')).not.toHaveProperty('renewFailureCount');
    expect(getFilePartCacheEntry('part-1')).not.toHaveProperty('renewRetryAt');
    expect(textOf(remounted)).toBe(`ready|${R2_URL}/signed|false`);
  });

  it('doubles the backoff for consecutive failures including invalid signed URLs', async () => {
    const uuid = '11111111-1111-4111-8111-111111111111';
    const part = makeFilePart('part-1', uuid, 'a.png');
    cacheRenewableEntry(
      'part-1',
      { uuid, filename: 'a.png' },
      { url: `${R2_URL}/old`, urlExpiresAt: Date.now() + 130_000 }
    );
    getAttachmentDownloadUrlMutate
      .mockRejectedValueOnce(new Error('presign failed'))
      .mockResolvedValueOnce({
        signedUrl: 'https://evil.example/signed',
        key: 'k',
        expiresAt: '2099-01-01T00:00:00Z',
      });

    await mountProbe(part);
    advance(30_000);
    await flushMicrotasks();
    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(1);
    expect(getFilePartCacheEntry('part-1')?.renewFailureCount).toBe(1);

    advance(30_000);
    await flushMicrotasks();
    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(2);
    expect(getFilePartCacheEntry('part-1')?.url).toBe(`${R2_URL}/old`);
    expect(getFilePartCacheEntry('part-1')?.renewFailureCount).toBe(2);
    expect(getFilePartCacheEntry('part-1')?.renewRetryAt).toBe(Date.now() + 60_000);

    advance(59_999);
    await flushMicrotasks();
    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(2);

    advance(1);
    await flushMicrotasks();
    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(3);
    expect(getFilePartCacheEntry('part-1')?.url).toBe(`${R2_URL}/signed`);
    expect(getFilePartCacheEntry('part-1')).not.toHaveProperty('renewFailureCount');
  });

  it('caps consecutive renewal backoff at five minutes', async () => {
    const uuid = '11111111-1111-4111-8111-111111111111';
    const part = makeFilePart('part-1', uuid, 'a.png');
    cacheRenewableEntry(
      'part-1',
      { uuid, filename: 'a.png' },
      { url: `${R2_URL}/old`, urlExpiresAt: Date.now() + 130_000 }
    );
    getAttachmentDownloadUrlMutate.mockRejectedValue(new Error('presign failed'));

    await mountProbe(part);
    const delays = [30_000, 60_000, 120_000, 240_000, 300_000];
    for (let index = 0; index < delays.length; index += 1) {
      const delay = delays[index] ?? 0;
      advance(delay);
      // eslint-disable-next-line no-await-in-loop -- each failure arms the next backoff window
      await flushMicrotasks();
      expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(index + 1);
      expect(getFilePartCacheEntry('part-1')?.renewFailureCount).toBe(index + 1);
      expect(getFilePartCacheEntry('part-1')?.renewRetryAt).toBe(Date.now() + delay);
    }

    advance(299_999);
    await flushMicrotasks();
    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(delays.length);
    advance(1);
    await flushMicrotasks();
    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(delays.length + 1);
  });

  it('lets explicit refresh bypass the backoff delay', async () => {
    const uuid = '11111111-1111-4111-8111-111111111111';
    const part = makeFilePart('part-1', uuid, 'a.png');
    cacheRenewableEntry(
      'part-1',
      { uuid, filename: 'a.png' },
      { url: `${R2_URL}/old`, urlExpiresAt: Date.now() + 130_000 }
    );
    getAttachmentDownloadUrlMutate.mockRejectedValueOnce(new Error('presign failed'));

    await mountProbe(part);
    advance(30_000);
    await flushMicrotasks();
    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(1);
    expect(getFilePartCacheEntry('part-1')?.renewRetryAt).toBe(Date.now() + 30_000);

    getAttachmentDownloadUrlMutate.mockResolvedValueOnce({
      signedUrl: `${R2_URL}/explicit`,
      key: 'k',
      expiresAt: '2099-01-01T00:00:00Z',
    });
    await expect(refreshFilePartUrl('part-1')).resolves.toBe(true);
    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(2);
    expect(getFilePartCacheEntry('part-1')?.url).toBe(`${R2_URL}/explicit`);
    expect(getFilePartCacheEntry('part-1')).not.toHaveProperty('renewRetryAt');
  });
});
