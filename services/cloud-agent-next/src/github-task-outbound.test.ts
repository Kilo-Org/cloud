import { describe, expect, it, vi } from 'vitest';
import { isGitHubTaskDestination, prepareGitHubTaskRequest } from './github-task-outbound.js';

const git = 'https://github.com/example-org/example-task-repo-a.git/git-receive-pack';
const uploadPack = 'https://github.com/example-org/example-task-repo-a.git/git-upload-pack';
const api = 'https://api.github.com/repos/example-org/example-task-repo-a/pulls';
const encoder = new TextEncoder();
const packet = (line: string) =>
  `${(encoder.encode(line).length + 4).toString(16).padStart(4, '0')}${line}`;
const command = packet(`${'0'.repeat(40)} ${'1'.repeat(40)} refs/heads/kilo/task\0report-status\n`);

async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function streamedRequest(url: string, chunks: string[], cancel = vi.fn()) {
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const chunk = chunks.shift();
        if (chunk === undefined) controller.close();
        else controller.enqueue(encoder.encode(chunk));
      },
      cancel,
    },
    { highWaterMark: 0 }
  );
  return new Request(url, { method: 'POST', body, ...{ duplex: 'half' } });
}

describe('GitHub task outbound body boundary', () => {
  it('streams all push refs without interpreting branch commands', async () => {
    const chunks = [command.slice(0, 2), command.slice(2), command, '0000PACK', 'synthetic pack'];
    const prepared = await prepareGitHubTaskRequest(streamedRequest(git, [...chunks]));
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.policyBody).toBeUndefined();
    expect(await prepared.request.text()).toBe(chunks.join(''));
  });

  it('does not consume the Git push before authorization', async () => {
    const chunks = [command, '0000PACKsynthetic'];
    const cancel = vi.fn();
    const prepared = await prepareGitHubTaskRequest(streamedRequest(git, chunks, cancel));
    expect(prepared.ok).toBe(true);
    expect(chunks).toContain('0000PACKsynthetic');
    if (!prepared.ok) return;
    await prepared.request.body?.cancel();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each([
    ['git-upload-pack', uploadPack],
    ['git-receive-pack', git],
  ])('forwards a gzip %s request with the same bytes and encoding', async (_route, url) => {
    const bytes = await gzip(encoder.encode(command));
    const prepared = await prepareGitHubTaskRequest(
      new Request(url, {
        method: 'POST',
        headers: {
          'Content-Encoding': 'gzip',
          'Content-Type': 'application/x-git-upload-pack-request',
        },
        body: bytes,
      })
    );
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    // The pack body is never inspected: the compressed bytes pass through unchanged.
    expect(prepared.policyBody).toBeUndefined();
    expect(prepared.request.headers.get('content-encoding')).toBe('gzip');
    expect(new Uint8Array(await prepared.request.arrayBuffer())).toEqual(bytes);
  });

  it('rejects a content-encoded JSON API request with the encoding reason', async () => {
    const prepared = await prepareGitHubTaskRequest(
      new Request(api, {
        method: 'POST',
        headers: { 'Content-Encoding': 'gzip', 'Content-Type': 'application/json' },
        body: await gzip(encoder.encode('{"title":"Synthetic PR"}')),
      })
    );
    expect(prepared).toEqual({ ok: false, reason: 'content_encoding' });
  });

  it('canonicalizes JSON once and strips alternate authorization headers', async () => {
    const request = new Request(api, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: 'synthetic',
        'PRIVATE-TOKEN': 'synthetic',
        Authorization: 'Bearer synthetic',
      },
      body: '{"head":"main","head":"kilo/task","title":"Synthetic PR"}',
    });
    const prepared = await prepareGitHubTaskRequest(request);
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.request.headers.get('content-type')).toBe('application/json');
    expect(prepared.request.headers.has('authorization')).toBe(false);
    expect(prepared.request.headers.has('cookie')).toBe(false);
    expect(prepared.request.headers.has('private-token')).toBe(false);
    const forwarded = await prepared.request.text();
    expect(forwarded).toBe(new TextDecoder().decode(prepared.policyBody));
    expect(JSON.parse(forwarded ?? '')).toEqual({ head: 'kilo/task', title: 'Synthetic PR' });
  });

  it('prepares LFS JSON and denies unscoped upload batches', async () => {
    const url = 'https://github.com/example-org/example-task-repo-a.git/info/lfs/objects/batch';
    const body = { operation: 'download', objects: [{ oid: 'a'.repeat(64), size: 17 }] };
    const prepared = await prepareGitHubTaskRequest(
      new Request(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/vnd.git-lfs+json',
          Authorization: 'Bearer synthetic',
        },
        body: JSON.stringify(body),
      })
    );
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.request.headers.has('authorization')).toBe(false);
    expect(await prepared.request.text()).toBe(new TextDecoder().decode(prepared.policyBody));
    expect(
      await prepareGitHubTaskRequest(
        new Request(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/vnd.git-lfs+json' },
          body: JSON.stringify({ ...body, operation: 'upload' }),
        })
      )
    ).toEqual({ ok: false, reason: 'body_unsupported' });
  });

  it('does not buffer upload bytes and removes guest storage headers', async () => {
    const read = vi.fn();
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ pull: read, cancel }, { highWaterMark: 0 });
    const url = `https://github.com/example-org/example-task-repo-a.git/info/lfs/kilo-upload/${'a'.repeat(64)}?size=17&ref=refs%2Fheads%2Fkilo%2Ftask`;
    const prepared = await prepareGitHubTaskRequest(
      new Request(url, {
        method: 'PUT',
        body,
        ...{ duplex: 'half' },
        headers: {
          'Content-Type': 'application/octet-stream',
          Authorization: 'synthetic',
          'x-amz-copy-source': '/other/object',
          Cookie: 'synthetic',
        },
      })
    );
    // Request construction can prefetch once. The preparer must not drain the body.
    expect(read.mock.calls.length).toBeLessThanOrEqual(1);
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.policyBody).toBeUndefined();
    expect([...prepared.request.headers]).toEqual([['content-type', 'application/octet-stream']]);
    await prepared.request.body?.cancel();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each([
    ['{', 'body_invalid'],
    [' '.repeat(256 * 1024 + 1), 'body_too_large'],
    ['\ufeff{}', 'body_invalid'],
  ])('rejects malformed or oversized JSON with its reason', async (body, reason) => {
    expect(await prepareGitHubTaskRequest(new Request(api, { method: 'POST', body }))).toEqual({
      ok: false,
      reason,
    });
  });

  it('rejects an API body whose route the policy cannot read', async () => {
    expect(
      await prepareGitHubTaskRequest(
        new Request('https://github.com/example-org/example-task-repo-a.git/unknown', {
          method: 'POST',
          body: '{}',
        })
      )
    ).toEqual({ ok: false, reason: 'body_unsupported' });
  });

  it.each([
    ['content-encoding', new Headers({ 'Content-Encoding': 'gzip' }), 'content_encoding'],
    ['method override', new Headers({ 'X-HTTP-Method-Override': 'DELETE' }), 'method_override'],
    ['credential query', null, 'credential_query'],
  ])('rejects a JSON API request with a %s', async (_name, headers, reason) => {
    const url = `${api}?per_page=1`;
    expect(
      await prepareGitHubTaskRequest(
        new Request(headers === null ? `${url}&access_token=synthetic` : url, {
          method: 'POST',
          headers: headers ?? { 'Content-Type': 'application/json' },
          body: '{}',
        })
      )
    ).toEqual({ ok: false, reason });
  });

  it.each([
    ['x-http-method-override', new Headers({ 'X-HTTP-Method-Override': 'DELETE' })],
    ['x-method-override', new Headers({ 'X-Method-Override': 'DELETE' })],
  ])('keeps the all-route %s guardrail on a Git pack request', async (_name, headers) => {
    expect(
      await prepareGitHubTaskRequest(
        new Request(uploadPack, { method: 'POST', headers, body: command })
      )
    ).toEqual({ ok: false, reason: 'method_override' });
  });

  it('keeps the credential-query guardrail on a Git pack request', async () => {
    expect(
      await prepareGitHubTaskRequest(
        new Request(`${uploadPack}?access_token=synthetic`, { method: 'POST', body: command })
      )
    ).toEqual({ ok: false, reason: 'credential_query' });
  });

  it('cancels a JSON body that never completes within the deadline', async () => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn();
      const body = new ReadableStream<Uint8Array>({ cancel });
      const pending = prepareGitHubTaskRequest(
        new Request(api, { method: 'POST', body, ...{ duplex: 'half' } })
      );
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await pending).toEqual({ ok: false, reason: 'body_timeout' });
      expect(cancel).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('GitHub resource host boundary', () => {
  it.each([
    'https://github.com',
    'https://api.github.com',
    'https://github.com.',
    'https://raw.githubusercontent.com',
    'https://media.githubusercontent.com',
    'https://gist.githubusercontent.com',
    'https://gist.github.com',
    'https://npm.pkg.github.com',
    'https://github-cloud.s3.amazonaws.com',
  ])('requires managed task authorization at %s', value => {
    expect(isGitHubTaskDestination(new URL(value))).toBe(true);
  });
  it('preserves unrelated dependency registry access', () => {
    expect(isGitHubTaskDestination(new URL('https://registry.npmjs.org'))).toBe(false);
  });
  it('does not classify a suffix lookalike as a GitHub resource', () => {
    expect(isGitHubTaskDestination(new URL('https://api.github.com.example.org'))).toBe(false);
  });
});

describe('compressed Git negotiation', () => {
  it('preserves gzip Git bytes and the encoding header without interpreting the pack', async () => {
    const bytes = new Uint8Array([31, 139, 8, 0, 1, 2, 3]);
    const prepared = await prepareGitHubTaskRequest(
      new Request('https://github.com/acme/repo.git/git-upload-pack', {
        method: 'POST',
        headers: {
          'Content-Encoding': 'gzip',
          'Content-Type': 'application/x-git-upload-pack-request',
          Authorization: 'Bearer guest',
        },
        body: bytes,
      })
    );
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) throw new Error(`Expected prepared request, got ${prepared.reason}`);
    expect(prepared.request.headers.get('content-encoding')).toBe('gzip');
    expect(prepared.request.headers.has('authorization')).toBe(false);
    expect(new Uint8Array(await prepared.request.arrayBuffer())).toEqual(bytes);
    expect(prepared.policyBody).toBeUndefined();
  });
  it('keeps encoded JSON outside the supported operation boundary', async () => {
    expect(
      await prepareGitHubTaskRequest(
        new Request('https://api.github.com/graphql', {
          method: 'POST',
          headers: { 'Content-Encoding': 'gzip', 'Content-Type': 'application/json' },
          body: 'synthetic',
        })
      )
    ).toEqual({ ok: false, reason: 'content_encoding' });
  });
});
