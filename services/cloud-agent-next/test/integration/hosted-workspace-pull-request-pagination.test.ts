import { SELF } from 'cloudflare:test';
import { afterEach, describe, expect, it } from 'vitest';

const headSha = 'b'.repeat(40);

type ScanState = {
  calls: number[];
  active: number;
  released: boolean;
};

function pageFile(filename: string, patch = '@@ -1 +1 @@\n-a\n+b\n') {
  return {
    filename,
    status: 'modified',
    additions: 1,
    deletions: 1,
    ...(patch === '' ? {} : { patch }),
  };
}

function linkHeader(pages: { next?: number; last?: number }): string {
  const entries: string[] = [];
  for (const rel of ['next', 'last'] as const) {
    const page = pages[rel];
    if (page === undefined) continue;
    entries.push(
      `<https://api.github.com/repos/kilo-org/cloud/pulls/145/files?per_page=50&page=${page}>; rel="${rel}"`
    );
  }
  return entries.join(', ');
}

function scanUrl(query: Record<string, string>): string {
  const params = new URLSearchParams({
    token: 'installation-token',
    routeKey: 'user:usr_owner:direct',
    headSha,
    ...query,
  });
  return `http://worker.test/test/hosted-pr-scan?${params.toString()}`;
}

async function post(path: string, body?: unknown): Promise<Response> {
  return SELF.fetch(`http://worker.test${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function readState(): Promise<ScanState> {
  const response = await SELF.fetch('http://worker.test/test/hosted-pr-scan/state');
  return (await response.json()) as ScanState;
}

async function waitForState(predicate: (state: ScanState) => boolean): Promise<ScanState> {
  const startedAt = Date.now();
  for (;;) {
    const state = await readState();
    if (predicate(state)) return state;
    if (Date.now() - startedAt > 5_000) {
      throw new Error(`scan state did not settle: ${JSON.stringify(state)}`);
    }
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

afterEach(async () => {
  await post('/test/hosted-pr-scan/reset');
});

describe('hosted workspace pull request pagination across Worker request contexts', () => {
  it('coalesces concurrent list scans from separate requests without duplicating upstream pages', async () => {
    const config = await post('/test/hosted-pr-scan/config', {
      gate: true,
      pages: {
        '1': { files: [pageFile('src/p1.ts')], link: linkHeader({ next: 2, last: 3 }) },
        '2': { files: [pageFile('src/p2.ts')], link: linkHeader({ next: 3, last: 3 }) },
        '3': { files: [pageFile('src/p3.ts')] },
      },
    });
    expect(config.status).toBe(200);

    const first = SELF.fetch(scanUrl({ mode: 'list' }));
    await waitForState(state => state.calls.includes(1));
    const second = SELF.fetch(scanUrl({ mode: 'list' }));
    await waitForState(state => state.active >= 2);
    await post('/test/hosted-pr-scan/release');

    const [firstResponse, secondResponse] = await Promise.all([first, second]);
    expect(firstResponse.status).toBe(200);
    expect(secondResponse.status).toBe(200);
    const firstBody = (await firstResponse.json()) as {
      files: Array<{ filename: string }>;
      truncated: boolean;
    };
    const secondBody = (await secondResponse.json()) as {
      files: Array<{ filename: string }>;
      truncated: boolean;
    };
    expect(firstBody.truncated).toBe(false);
    expect(firstBody.files.map(file => file.filename)).toEqual([
      'src/p1.ts',
      'src/p2.ts',
      'src/p3.ts',
    ]);
    expect(secondBody).toEqual(firstBody);

    const state = await readState();
    expect([...state.calls].sort((left, right) => left - right)).toEqual([1, 2, 3]);
  });

  it('lets concurrent file lookups return on their matching page without caching a partial scan', async () => {
    const config = await post('/test/hosted-pr-scan/config', {
      gate: true,
      pages: {
        '1': { files: [pageFile('src/p1.ts')], link: linkHeader({ next: 2, last: 3 }) },
        '2': { files: [pageFile('src/p2.ts')], link: linkHeader({ next: 3, last: 3 }) },
        '3': { files: [pageFile('src/p3.ts')] },
      },
    });
    expect(config.status).toBe(200);

    const first = SELF.fetch(scanUrl({ mode: 'file', path: 'src/p1.ts' }));
    await waitForState(state => state.calls.includes(1));
    const second = SELF.fetch(scanUrl({ mode: 'file', path: 'src/p1.ts' }));
    await waitForState(state => state.active >= 2);
    await post('/test/hosted-pr-scan/release');

    const [firstResponse, secondResponse] = await Promise.all([first, second]);
    expect(firstResponse.status).toBe(200);
    expect(secondResponse.status).toBe(200);
    await expect(firstResponse.json()).resolves.toMatchObject({
      match: { filename: 'src/p1.ts' },
    });
    await expect(secondResponse.json()).resolves.toMatchObject({
      match: { filename: 'src/p1.ts' },
    });
    expect((await readState()).calls).toEqual([1]);

    const listResponse = await SELF.fetch(scanUrl({ mode: 'list' }));
    expect(listResponse.status).toBe(200);
    const listed = (await listResponse.json()) as { files: Array<{ filename: string }> };
    expect(listed.files.map(file => file.filename)).toEqual([
      'src/p1.ts',
      'src/p2.ts',
      'src/p3.ts',
    ]);
    const state = await readState();
    expect(state.calls).toHaveLength(4);
    expect(state.calls.slice(1).sort((left, right) => left - right)).toEqual([1, 2, 3]);
  });
});
