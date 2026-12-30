import fs from 'node:fs/promises';
import { URL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  probePublication,
  publicationFailure,
  publicationRunTitle,
  readPublicationRuns,
  type CiRun,
  type PublicationRun,
} from './runtime-publication-runs.js';

const sha = 'a'.repeat(40);
const run = (status: string, conclusion: string | null, id = 1): PublicationRun => ({
  display_title: publicationRunTitle(sha),
  head_branch: 'main',
  status,
  conclusion,
  html_url: 'https://github.com/Kilo-Org/cloud/actions/runs/' + id,
});
const runFor = (
  shaValue: string,
  status: string,
  conclusion: string | null,
  id = 1
): PublicationRun => ({
  display_title: publicationRunTitle(shaValue),
  head_branch: 'main',
  status,
  conclusion,
  html_url: 'https://github.com/Kilo-Org/cloud/actions/runs/' + id,
});
const now = Date.parse('2026-11-04T12:00:00Z');
const ci = (status: string, conclusion: string | null, minutesAgo = 0): CiRun => ({
  status,
  conclusion,
  updated_at: new Date(now - minutesAgo * 60_000).toISOString(),
});

describe('publication failure detection', () => {
  it('keeps waiting while any publication for the SHA is queued or running', () => {
    expect(
      publicationFailure(sha, [run('completed', 'failure'), run('in_progress', null)], [], 0, now)
    ).toBeNull();
    expect(publicationFailure(sha, [run('queued', null)], [], 60 * 60_000, now)).toBeNull();
  });

  it('fails as soon as every publication for the SHA finished without a handoff', () => {
    const failure = publicationFailure(sha, [run('completed', 'failure', 7)], [], 0, now);
    expect(failure).toContain('finished without a handoff');
    expect(failure).toContain('failure https://github.com/Kilo-Org/cloud/actions/runs/7');
    expect(failure).toContain('-f source_sha=' + sha);
  });

  it('ignores runs skipped for unsuccessful CI attempts', () => {
    const skipped = [run('completed', 'skipped')];
    expect(publicationFailure(sha, skipped, [ci('completed', 'success', 1)], 0, now)).toBeNull();
    expect(
      publicationFailure(sha, skipped, [ci('completed', 'success', 10)], 10 * 60_000, now)
    ).toContain('No runtime publication run');
  });

  it('keeps waiting while CI for the SHA has not finished, however long the deploy waited', () => {
    expect(publicationFailure(sha, [], [ci('in_progress', null)], 30 * 60_000, now)).toBeNull();
    expect(publicationFailure(sha, [], [ci('queued', null)], 30 * 60_000, now)).toBeNull();
  });

  it('counts the no-run grace period from the CI success', () => {
    expect(
      publicationFailure(sha, [], [ci('completed', 'success', 9)], 30 * 60_000, now)
    ).toBeNull();
    const failure = publicationFailure(sha, [], [ci('completed', 'success', 10)], 0, now);
    expect(failure).toContain('started within 10 minutes of its CI succeeding');
    expect(failure).toContain('-f source_sha=' + sha);
  });

  it('fails at once when every CI run for the SHA completed without success', () => {
    const failure = publicationFailure(sha, [], [ci('completed', 'failure', 30)], 0, now);
    expect(failure).toContain('No successful main CI run');
    expect(failure).not.toContain('gh workflow run');
    expect(publicationFailure(sha, [], [], 10 * 60_000, now)).toContain(
      'No successful main CI run'
    );
  });
});

it('reads only the runs titled for the requested SHAs in one pass', async () => {
  const other = {
    ...run('completed', 'failure', 2),
    display_title: publicationRunTitle('b'.repeat(40)),
  };
  const runs = await readPublicationRuns(
    sha,
    'c'.repeat(40),
    'Kilo-Org/cloud',
    'token',
    (async () =>
      Response.json({
        workflow_runs: [run('in_progress', null, 1), other],
      })) as unknown as typeof fetch
  );
  expect(runs).toEqual({ sourceRuns: [run('in_progress', null, 1)], runtimeRuns: [] });
});

it('ignores runs titled for the SHA on other branches', async () => {
  const dispatch = { ...run('completed', 'failure', 2), head_branch: 'feature' };
  const runs = await readPublicationRuns(sha, sha, 'Kilo-Org/cloud', 'token', (async () =>
    Response.json({ workflow_runs: [dispatch] })) as unknown as typeof fetch);
  expect(runs).toEqual({ sourceRuns: [], runtimeRuns: [] });
});

it('reads later pages until the run list ends', async () => {
  const other = {
    ...run('completed', 'success', 2),
    display_title: publicationRunTitle('b'.repeat(40)),
  };
  const request = vi.fn(async (input: string) =>
    Response.json({
      workflow_runs: input.endsWith('page=1') ? Array(100).fill(other) : [run('queued', null, 9)],
    })
  );
  const runs = await readPublicationRuns(
    sha,
    sha,
    'Kilo-Org/cloud',
    'token',
    request as unknown as typeof fetch
  );
  expect(runs).toEqual({
    sourceRuns: [run('queued', null, 9)],
    runtimeRuns: [run('queued', null, 9)],
  });
  expect(request).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenLastCalledWith(
    'https://api.github.com/repos/Kilo-Org/cloud/actions/workflows/cloud-agent-runtime-publish.yml/runs?branch=main&status=completed&per_page=100&page=2',
    expect.anything()
  );
});

it('stops on page 1 when both SHAs are matched in one shared scan', async () => {
  const sourceSha = 'a'.repeat(40);
  const runtimeSha = 'b'.repeat(40);
  const filler = {
    display_title: publicationRunTitle('c'.repeat(40)),
    head_branch: 'main',
    status: 'completed',
    conclusion: 'success',
    html_url: 'https://example.invalid/filler',
  };
  const request = vi.fn(async () =>
    Response.json({
      workflow_runs: [
        runFor(sourceSha, 'completed', 'success', 1),
        runFor(runtimeSha, 'completed', 'success', 2),
        ...Array(98).fill(filler),
      ],
    })
  );
  const runs = await readPublicationRuns(
    sourceSha,
    runtimeSha,
    'Kilo-Org/cloud',
    'token',
    request as unknown as typeof fetch
  );
  expect(runs.sourceRuns).toHaveLength(1);
  expect(runs.runtimeRuns).toHaveLength(1);
  expect(request).toHaveBeenCalledTimes(1);
});

it('stops completed scanning on page 1 when the source SHA matched', async () => {
  const sourceSha = 'a'.repeat(40);
  const runtimeSha = 'b'.repeat(40);
  const filler = {
    display_title: publicationRunTitle('c'.repeat(40)),
    head_branch: 'main',
    status: 'completed',
    conclusion: 'success',
    html_url: 'https://example.invalid/filler',
  };
  const request = vi.fn(async () =>
    Response.json({
      workflow_runs: [runFor(sourceSha, 'completed', 'success', 1), ...Array(99).fill(filler)],
    })
  );
  const runs = await readPublicationRuns(
    sourceSha,
    runtimeSha,
    'Kilo-Org/cloud',
    'token',
    request as unknown as typeof fetch
  );
  expect(runs.sourceRuns).toHaveLength(1);
  expect(runs.runtimeRuns).toEqual([]);
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith(
    'https://api.github.com/repos/Kilo-Org/cloud/actions/workflows/cloud-agent-runtime-publish.yml/runs?branch=main&status=completed&per_page=100&page=1',
    expect.anything()
  );
});

it('stops on page 1 when a runtime-source publication is active', async () => {
  const sourceSha = 'a'.repeat(40);
  const runtimeSha = 'b'.repeat(40);
  const filler = {
    display_title: publicationRunTitle('c'.repeat(40)),
    head_branch: 'main',
    status: 'completed',
    conclusion: 'success',
    html_url: 'https://example.invalid/filler',
  };
  const request = vi.fn(async () =>
    Response.json({
      workflow_runs: [runFor(runtimeSha, 'in_progress', null, 2), ...Array(99).fill(filler)],
    })
  );
  const runs = await readPublicationRuns(
    sourceSha,
    runtimeSha,
    'Kilo-Org/cloud',
    'token',
    request as unknown as typeof fetch
  );
  expect(runs.sourceRuns).toEqual([]);
  expect(runs.runtimeRuns).toHaveLength(1);
  expect(request).toHaveBeenCalledTimes(1);
});

describe('publication probe', () => {
  const github = (routes: { active?: unknown[]; publication: unknown[]; ci: CiRun[] }) =>
    vi.fn(async (input: string) => {
      if (input.includes('/ci.yml/')) return Response.json({ workflow_runs: routes.ci });
      if (!input.includes('status=completed'))
        return Response.json({ workflow_runs: routes.active ?? [] });
      return Response.json({ workflow_runs: routes.publication });
    });

  it('reads main push CI for the SHA while no publication has started', async () => {
    const request = github({ publication: [], ci: [ci('in_progress', null)] });
    await expect(
      probePublication(
        sha,
        sha,
        'Kilo-Org/cloud',
        'token',
        30 * 60_000,
        request as unknown as typeof fetch
      )
    ).resolves.toBeNull();
    expect(request).toHaveBeenLastCalledWith(
      `https://api.github.com/repos/Kilo-Org/cloud/actions/workflows/ci.yml/runs?head_sha=${sha}&event=push&branch=main&per_page=10`,
      expect.anything()
    );
  });

  it('queries active publication statuses in lifecycle order for an old runtime-source re-run', async () => {
    const sourceSha = 'c'.repeat(40);
    const runtimeSha = 'd'.repeat(40);
    const request = vi.fn(async (input: string) => {
      if (input.includes('status=in_progress'))
        return Response.json({ workflow_runs: [runFor(runtimeSha, 'in_progress', null, 9)] });
      if (input.includes('status=completed'))
        throw new Error('unexpected completed scan: ' + input);
      return Response.json({ workflow_runs: [] });
    });
    await expect(
      probePublication(
        sourceSha,
        runtimeSha,
        'Kilo-Org/cloud',
        'token',
        0,
        request as unknown as typeof fetch
      )
    ).resolves.toBeNull();
    expect(request).toHaveBeenCalledTimes(5);
    expect(request.mock.calls.map(([url]) => String(url))).toEqual([
      'https://api.github.com/repos/Kilo-Org/cloud/actions/workflows/cloud-agent-runtime-publish.yml/runs?branch=main&status=requested&per_page=100',
      'https://api.github.com/repos/Kilo-Org/cloud/actions/workflows/cloud-agent-runtime-publish.yml/runs?branch=main&status=waiting&per_page=100',
      'https://api.github.com/repos/Kilo-Org/cloud/actions/workflows/cloud-agent-runtime-publish.yml/runs?branch=main&status=pending&per_page=100',
      'https://api.github.com/repos/Kilo-Org/cloud/actions/workflows/cloud-agent-runtime-publish.yml/runs?branch=main&status=queued&per_page=100',
      'https://api.github.com/repos/Kilo-Org/cloud/actions/workflows/cloud-agent-runtime-publish.yml/runs?branch=main&status=in_progress&per_page=100',
    ]);
  });

  it('keeps waiting for a pending run held by queue:max without scanning completed runs', async () => {
    const sourceSha = 'c'.repeat(40);
    const runtimeSha = 'd'.repeat(40);
    const request = vi.fn(async (input: string) => {
      if (input.includes('status=pending'))
        return Response.json({ workflow_runs: [runFor(runtimeSha, 'pending', null, 7)] });
      if (input.includes('status=requested') || input.includes('status=waiting'))
        return Response.json({ workflow_runs: [] });
      throw new Error('must not continue past a pending run: ' + input);
    });
    await expect(
      probePublication(
        sourceSha,
        runtimeSha,
        'Kilo-Org/cloud',
        'token',
        0,
        request as unknown as typeof fetch
      )
    ).resolves.toBeNull();
    expect(request).toHaveBeenCalledTimes(3);
    expect(request.mock.calls.map(([url]) => String(url))).toEqual([
      'https://api.github.com/repos/Kilo-Org/cloud/actions/workflows/cloud-agent-runtime-publish.yml/runs?branch=main&status=requested&per_page=100',
      'https://api.github.com/repos/Kilo-Org/cloud/actions/workflows/cloud-agent-runtime-publish.yml/runs?branch=main&status=waiting&per_page=100',
      'https://api.github.com/repos/Kilo-Org/cloud/actions/workflows/cloud-agent-runtime-publish.yml/runs?branch=main&status=pending&per_page=100',
    ]);
  });

  it('does not read CI once a publication attempt exists', async () => {
    const request = github({ publication: [run('completed', 'failure', 3)], ci: [] });
    await expect(
      probePublication(sha, sha, 'Kilo-Org/cloud', 'token', 0, request as unknown as typeof fetch)
    ).resolves.toContain('finished without a handoff');
    expect(request).toHaveBeenCalledTimes(6);
    expect(request.mock.calls.some(([url]) => String(url).includes('/ci.yml/'))).toBe(false);
  });

  it('keeps waiting while the runtime source publication is active after the deployed SHA finished', async () => {
    const sourceSha = 'c'.repeat(40);
    const runtimeSha = 'd'.repeat(40);
    const request = vi.fn(async (input: string) => {
      if (input.includes('status=in_progress'))
        return Response.json({
          workflow_runs: [runFor(runtimeSha, 'in_progress', null, 2)],
        });
      if (input.includes('status=completed'))
        return Response.json({
          workflow_runs: [runFor(sourceSha, 'completed', 'success', 1)],
        });
      return Response.json({ workflow_runs: [] });
    });
    await expect(
      probePublication(
        sourceSha,
        runtimeSha,
        'Kilo-Org/cloud',
        'token',
        0,
        request as unknown as typeof fetch
      )
    ).resolves.toBeNull();
    expect(request).toHaveBeenCalledTimes(5);
  });

  it('fails after both SHAs are terminal and the deployed SHA completed without a handoff', async () => {
    const sourceSha = 'c'.repeat(40);
    const runtimeSha = 'd'.repeat(40);
    const request = github({
      publication: [runFor(sourceSha, 'completed', 'success', 1)],
      ci: [],
    });
    const failure = await probePublication(
      sourceSha,
      runtimeSha,
      'Kilo-Org/cloud',
      'token',
      0,
      request as unknown as typeof fetch
    );
    expect(failure).toContain('finished without a handoff');
    expect(failure).toContain(sourceSha);
    expect(request).toHaveBeenCalledTimes(6);
    expect(request.mock.calls.some(([url]) => String(url).includes('/ci.yml/'))).toBe(false);
  });

  it('does not scan 10 completed pages when sourceSha matched on page 1', async () => {
    const sourceSha = 'c'.repeat(40);
    const runtimeSha = 'd'.repeat(40);
    const filler = {
      display_title: publicationRunTitle('e'.repeat(40)),
      head_branch: 'main',
      status: 'completed',
      conclusion: 'success',
      html_url: 'https://example.invalid/filler',
    };
    const request = vi.fn(async (input: string) => {
      if (!input.includes('status=completed')) return Response.json({ workflow_runs: [] });
      if (input.includes('status=completed&per_page=100&page=1'))
        return Response.json({
          workflow_runs: [runFor(sourceSha, 'completed', 'success', 1), ...Array(99).fill(filler)],
        });
      throw new Error('unexpected completed page: ' + input);
    });
    const failure = await probePublication(
      sourceSha,
      runtimeSha,
      'Kilo-Org/cloud',
      'token',
      0,
      request as unknown as typeof fetch
    );
    expect(failure).toContain('finished without a handoff');
    expect(request).toHaveBeenCalledTimes(6);
    expect(request.mock.calls.some(([url]) => String(url).includes('page=2'))).toBe(false);
  });

  it('keeps waiting while the runtime source publication is active even if the deployed SHA has no run', async () => {
    const sourceSha = 'c'.repeat(40);
    const runtimeSha = 'd'.repeat(40);
    const request = vi.fn(async (input: string) => {
      if (input.includes('status=queued'))
        return Response.json({ workflow_runs: [runFor(runtimeSha, 'queued', null, 2)] });
      return Response.json({ workflow_runs: [] });
    });
    await expect(
      probePublication(
        sourceSha,
        runtimeSha,
        'Kilo-Org/cloud',
        'token',
        0,
        request as unknown as typeof fetch
      )
    ).resolves.toBeNull();
    expect(request).toHaveBeenCalledTimes(4);
  });

  it('finds an active runtime source publication on page 2 of a full queued status', async () => {
    const sourceSha = 'c'.repeat(40);
    const runtimeSha = 'd'.repeat(40);
    const filler = runFor('e'.repeat(40), 'queued', null, 9);
    const request = vi.fn(async (input: string) => {
      if (input.includes('status=queued&per_page=100') && !input.includes('&page='))
        return Response.json({ workflow_runs: Array(100).fill(filler) });
      if (input.includes('status=queued&per_page=100&page=2'))
        return Response.json({ workflow_runs: [runFor(runtimeSha, 'queued', null, 2)] });
      if (input.includes('status=queued')) throw new Error('unexpected queued page: ' + input);
      if (input.includes('status=completed'))
        return Response.json({ workflow_runs: [runFor(sourceSha, 'completed', 'failure', 1)] });
      return Response.json({ workflow_runs: [] });
    });
    await expect(
      probePublication(
        sourceSha,
        runtimeSha,
        'Kilo-Org/cloud',
        'token',
        0,
        request as unknown as typeof fetch
      )
    ).resolves.toBeNull();
    expect(request.mock.calls.map(([url]) => String(url))).toEqual([
      'https://api.github.com/repos/Kilo-Org/cloud/actions/workflows/cloud-agent-runtime-publish.yml/runs?branch=main&status=requested&per_page=100',
      'https://api.github.com/repos/Kilo-Org/cloud/actions/workflows/cloud-agent-runtime-publish.yml/runs?branch=main&status=waiting&per_page=100',
      'https://api.github.com/repos/Kilo-Org/cloud/actions/workflows/cloud-agent-runtime-publish.yml/runs?branch=main&status=pending&per_page=100',
      'https://api.github.com/repos/Kilo-Org/cloud/actions/workflows/cloud-agent-runtime-publish.yml/runs?branch=main&status=queued&per_page=100',
      'https://api.github.com/repos/Kilo-Org/cloud/actions/workflows/cloud-agent-runtime-publish.yml/runs?branch=main&status=queued&per_page=100&page=2',
    ]);
  });

  it('falls through to completed runs after a full page followed by a short queued page', async () => {
    const sourceSha = 'c'.repeat(40);
    const runtimeSha = 'd'.repeat(40);
    const filler = runFor('e'.repeat(40), 'queued', null, 9);
    const request = vi.fn(async (input: string) => {
      if (input.includes('status=queued&per_page=100') && !input.includes('&page='))
        return Response.json({ workflow_runs: Array(100).fill(filler) });
      if (input.includes('status=queued&per_page=100&page=2'))
        return Response.json({ workflow_runs: [] });
      if (input.includes('status=queued')) throw new Error('unexpected queued page: ' + input);
      if (input.includes('status=completed'))
        return Response.json({
          workflow_runs: [runFor(sourceSha, 'completed', 'failure', 1)],
        });
      return Response.json({ workflow_runs: [] });
    });
    const failure = await probePublication(
      sourceSha,
      runtimeSha,
      'Kilo-Org/cloud',
      'token',
      0,
      request as unknown as typeof fetch
    );
    expect(failure).toContain('finished without a handoff');
    expect(
      request.mock.calls.some(([url]) => String(url).endsWith('status=queued&per_page=100&page=2'))
    ).toBe(true);
  });

  it('stops paginating an active status after 10 full pages', async () => {
    const sourceSha = 'c'.repeat(40);
    const runtimeSha = 'd'.repeat(40);
    const filler = runFor('e'.repeat(40), 'queued', null, 9);
    const request = vi.fn(async (input: string) => {
      if (input.includes('status=queued'))
        return Response.json({ workflow_runs: Array(100).fill(filler) });
      if (input.includes('status=completed'))
        return Response.json({
          workflow_runs: [runFor(sourceSha, 'completed', 'failure', 1)],
        });
      return Response.json({ workflow_runs: [] });
    });
    const failure = await probePublication(
      sourceSha,
      runtimeSha,
      'Kilo-Org/cloud',
      'token',
      0,
      request as unknown as typeof fetch
    );
    expect(failure).toContain('finished without a handoff');
    const queuedUrls = request.mock.calls
      .map(([url]) => String(url))
      .filter(url => url.includes('status=queued'));
    expect(queuedUrls).toHaveLength(10);
    expect(queuedUrls.at(-1)).toContain('status=queued&per_page=100&page=10');
    expect(queuedUrls.some(url => url.includes('page=11'))).toBe(false);
  });
});

it('matches the publication workflow run name', async () => {
  const workflow = await fs.readFile(
    new URL('../../../.github/workflows/cloud-agent-runtime-publish.yml', import.meta.url),
    'utf8'
  );
  expect(/^run-name: (.*)$/m.exec(workflow)?.[1]).toBe(
    publicationRunTitle('${{ github.event.workflow_run.head_sha || inputs.source_sha }}')
  );
});
