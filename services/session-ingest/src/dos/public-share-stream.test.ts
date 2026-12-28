import {
  createPublicShareTextProjector,
  hasPotentialPrivateWorkspaceMarker,
  isWorkspaceRootDirectory,
  scanRawWorkspaceRootStarts,
} from '@kilocode/session-ingest-contracts';
import { describe, expect, it } from 'vitest';
import { pipeProjectedJsonByteStream } from './public-share-stream';

function chunkedStream(bytes: Uint8Array, chunkSize: number): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        controller.enqueue(bytes.subarray(offset, offset + chunkSize));
      }
      controller.close();
    },
  });
}

async function runStreamProjection(
  rawJson: string,
  replace: (text: string) => string,
  options: {
    chunkSize: number;
    flushThresholdChars?: number;
    carryChars?: number;
    collectedDirectories?: readonly string[];
  }
): Promise<string> {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  await pipeProjectedJsonByteStream(
    chunkedStream(encoder.encode(rawJson), options.chunkSize),
    chunk => chunks.push(chunk),
    encoder,
    replace,
    {
      flushThresholdChars: options.flushThresholdChars,
      carryChars: options.carryChars,
      collectedDirectories: options.collectedDirectories,
    }
  );
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

describe('public-share workspace root guards', () => {
  it('scans plain, JSON-escaped, unicode-escaped, and percent-encoded workspace root starts', () => {
    const spellings = [
      '/workspace/',
      '\\/workspace\\/',
      '\\u002fworkspace\\u002f',
      '%2fworkspace%2f',
    ];
    for (const separatorSpelling of spellings) {
      const starts: number[] = [];
      scanRawWorkspaceRootStarts(`prefix${separatorSpelling}org/user`, start => starts.push(start));
      expect(starts).toEqual([6]);
    }
  });

  it('recognizes potential private workspace markers conservatively', () => {
    expect(hasPotentialPrivateWorkspaceMarker('plain text')).toBe(false);
    expect(hasPotentialPrivateWorkspaceMarker('/WORKSPACE/')).toBe(true);
    expect(hasPotentialPrivateWorkspaceMarker('worktree_abc')).toBe(true);
    expect(hasPotentialPrivateWorkspaceMarker('sessions')).toBe(true);
    expect(hasPotentialPrivateWorkspaceMarker('%2f')).toBe(true);
  });

  it('detects workspace root directory prefixes case-insensitively', () => {
    expect(isWorkspaceRootDirectory('/workspace/org/user')).toBe(true);
    expect(isWorkspaceRootDirectory('/Workspace/app')).toBe(true);
    expect(isWorkspaceRootDirectory('/Users/alice/workspace/project')).toBe(false);
  });
});

describe('pipeProjectedJsonByteStream', () => {
  const orgId = '33c8c114-791f-463c-9f7f-fe74b284cfcf';
  const userId = `bot-code-review-${orgId}`;
  const sessionId = 'agent_420ae020-e3c4-4e67-878b-66672c3d997e';
  const privateDir = `/workspace/${orgId}/${userId}/sessions/${sessionId}`;
  const worktreeDir = `/workspace/${orgId}/oauth-google-1234/worktrees/worktree_420ae020-e3c4-4e67-878b-66672c3d997e`;

  it('produces identical output regardless of chunk boundary offset across private IDs', async () => {
    const replace = createPublicShareTextProjector([privateDir, worktreeDir]);
    const padding = 'word '.repeat(200);
    const payload = JSON.stringify({
      id: 'part_big',
      text: `${padding}Edited ${privateDir}/src/a.ts and ${worktreeDir}/src/b.ts ${padding}`,
    });

    for (const chunkSize of [64, 127, 256, 513]) {
      const output = await runStreamProjection(payload, replace, {
        chunkSize,
        flushThresholdChars: 600,
        carryChars: 256,
      });
      expect(output).not.toContain(orgId);
      expect(output).not.toContain(sessionId);
      expect(output).not.toContain('worktree_420ae020');
      const parsed = JSON.parse(output) as { text: string };
      expect(parsed.text).toContain(
        'Edited /cloud-agent/workspace/src/a.ts and /cloud-agent/workspace/src/b.ts'
      );
    }
  });

  it('keeps JSON valid when mixed-encoded paths decode quotes, newlines, or backslashes', async () => {
    const replace = createPublicShareTextProjector([privateDir]);
    const cases = [
      `/workspace/${orgId}%2F${userId}/sessions/${sessionId}%22quoted`,
      `/workspace/${orgId}%2F${userId}/sessions/${sessionId}%0Anewline`,
      `/workspace/${orgId}%2F${userId}/sessions/${sessionId}%5Cslash`,
    ];
    for (const mixed of cases) {
      const payload = JSON.stringify({
        id: 'part_encoded',
        text: `${'prefix '.repeat(40)}See ${mixed} end`,
      });
      const output = await runStreamProjection(payload, replace, {
        chunkSize: 32,
        flushThresholdChars: 384,
        carryChars: 256,
      });
      expect(output).not.toContain(orgId);
      expect(() => JSON.parse(output)).not.toThrow();
      const parsed = JSON.parse(output) as { text: string };
      expect(parsed.text).toContain('/cloud-agent/workspace');
    }
  });

  it('never splits UTF-16 surrogate pairs (emoji) across flush or chunk boundaries', async () => {
    const replace = createPublicShareTextProjector([]);
    const emojiText = '😀😀x '.repeat(300);
    const payload = JSON.stringify({ id: 'part_emoji', text: emojiText });

    for (const chunkSize of [64, 128, 255]) {
      const output = await runStreamProjection(payload, replace, {
        chunkSize,
        flushThresholdChars: 256,
        carryChars: 64,
      });
      expect(output).not.toContain('\uFFFD');
      const parsed = JSON.parse(output) as { text: string };
      expect(parsed.text).toBe(emojiText);
    }
  });

  it.each([
    ['escaped slash', privateDir.replaceAll('/', '\\/') + '\\/src\\/index.ts'],
    ['unicode-escaped slash', privateDir.replaceAll('/', '\\u002f') + '\\u002fsrc\\u002findex.ts'],
  ])(
    'redacts JSON %s workspace paths across delimiter-free flush boundaries',
    async (_label, escapedPath) => {
      const replace = createPublicShareTextProjector([privateDir]);
      const repeated = `xx${escapedPath}`.repeat(15);
      const payload = `{"text":"${repeated}"}`;
      const encoder = new TextEncoder();
      const chunks: Uint8Array[] = [];
      await pipeProjectedJsonByteStream(
        chunkedStream(encoder.encode(payload), 113),
        chunk => chunks.push(chunk),
        encoder,
        replace,
        { flushThresholdChars: 600, carryChars: 256 }
      );
      expect(chunks.length).toBeGreaterThan(3);
      const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const output = new TextDecoder().decode(merged);
      expect(output).not.toContain(orgId);
      expect(JSON.parse(output)).toEqual({
        text: 'xx/cloud-agent/workspace/src/index.ts'.repeat(15),
      });
    }
  );

  it('flushes incrementally on long runs of escaped unpaired high surrogates and protects non-/workspace worktrees', async () => {
    const nonWorkspaceWorktrees = [
      '/Users/alice/My Project/worktrees/worktree_420ae020-e3c4-4e67-878b-66672c3d997e',
      '/home/İgor/workspace/worktrees/worktree_420ae020-e3c4-4e67-878b-66672c3d997e',
    ];
    const replace = createPublicShareTextProjector(nonWorkspaceWorktrees);
    const encoder = new TextEncoder();

    // 1. Repeated escaped unpaired high surrogates must not rewind cut to 0.
    const surrogatePayload = `{"text":"${'\\uD800'.repeat(400)}"}`;
    const surrogateChunks: Uint8Array[] = [];
    await pipeProjectedJsonByteStream(
      chunkedStream(encoder.encode(surrogatePayload), 128),
      chunk => surrogateChunks.push(chunk),
      encoder,
      replace,
      { flushThresholdChars: 400, carryChars: 128 }
    );
    expect(surrogateChunks.length).toBeGreaterThan(3);

    // 2. Non-/workspace collected worktrees (with spaces, Unicode prefix, and inner `/workspace/`)
    // stay intact across incremental flushes even in delimiter-free runs.
    for (const nonWorkspaceWorktree of nonWorkspaceWorktrees) {
      const wtRepeated = `xx${nonWorkspaceWorktree}/a.ts`.repeat(15);
      const wtPayload = JSON.stringify({ text: wtRepeated });
      const wtChunks: Uint8Array[] = [];
      await pipeProjectedJsonByteStream(
        chunkedStream(encoder.encode(wtPayload), 113),
        chunk => wtChunks.push(chunk),
        encoder,
        replace,
        {
          flushThresholdChars: 600,
          carryChars: 256,
          collectedDirectories: nonWorkspaceWorktrees,
        }
      );
      expect(wtChunks.length).toBeGreaterThan(3);
      const total = wtChunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of wtChunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const wtOutput = new TextDecoder().decode(merged);
      expect(wtOutput).not.toContain('worktree_420ae020');
      expect(JSON.parse(wtOutput)).toEqual({ text: replace(wtRepeated) });
    }

    // 3. A collected root with whitespace starting at string index 0 followed by a long
    // delimiter-free tail must not be split at its inner space, and lone surrogates in
    // collected directory metadata must not throw URIError.
    const indexZeroRoot =
      '/Users/alice/My Project/worktrees/worktree_420ae020-e3c4-4e67-878b-66672c3d997e';
    const loneSurrogateDir =
      '/Users/\uD800/worktrees/worktree_420ae020-e3c4-4e67-878b-66672c3d997e';
    const indexZeroText = `${indexZeroRoot}/a.ts${'x'.repeat(1500)}`;
    const indexZeroOut = await runStreamProjection(
      JSON.stringify({ text: indexZeroText }),
      createPublicShareTextProjector([indexZeroRoot, loneSurrogateDir]),
      {
        chunkSize: 113,
        flushThresholdChars: 600,
        carryChars: 256,
        collectedDirectories: [indexZeroRoot, loneSurrogateDir],
      }
    );
    expect(indexZeroOut).not.toContain('worktree_420ae020');
    expect(JSON.parse(indexZeroOut)).toEqual({
      text: `/cloud-agent/workspace/a.ts${'x'.repeat(1500)}`,
    });
  });

  it.each([
    ['colon-separated PATH list', `${privateDir}/bin:${worktreeDir}/bin:`],
    ['encoded query list', `&f=${encodeURIComponent(`${privateDir}/a.ts`)}`],
    ['quote-separated list', `"${privateDir}/a.ts"`],
    ['delimiter-free concatenation', `xx${privateDir}/a.ts`],
    ['pipe-joined worktree list', `${worktreeDir}/a.ts|`],
    ['percent-newline-joined worktree list', `${worktreeDir}/a.ts%0A`],
    [
      'pipe-bearing Auth0 userId',
      `/workspace/${orgId}/google-oauth2|1234567890/sessions/${sessionId}/a.ts `,
    ],
  ])('never leaks ID fragments across flush boundaries in %s', async (_label, unit) => {
    const replace = createPublicShareTextProjector([privateDir, worktreeDir]);
    const repeated = unit.repeat(20);
    const payload = JSON.stringify({ id: 'part_delim', text: repeated });
    const expected = replace(repeated);

    for (const chunkSize of [113, 257, 509]) {
      const encoder = new TextEncoder();
      const chunks: Uint8Array[] = [];
      await pipeProjectedJsonByteStream(
        chunkedStream(encoder.encode(payload), chunkSize),
        chunk => chunks.push(chunk),
        encoder,
        replace,
        { flushThresholdChars: 600, carryChars: 256 }
      );
      // Confirm incremental emission before the closing quote (bounded memory).
      expect(chunks.length).toBeGreaterThan(3);
      const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const output = new TextDecoder().decode(merged);
      expect(output).not.toContain(orgId);
      expect(output).not.toContain(sessionId);
      expect(output).not.toContain('worktree_420ae020');
      const parsed = JSON.parse(output) as { text: string };
      expect(parsed.text).toBe(expected);
    }
  });

  it('preserves local paths with a workspace subdirectory across stream flush boundaries', async () => {
    const replace = createPublicShareTextProjector([]);
    const line =
      '/Users/alice/workspace/proj/sessions/420ae020-e3c4-4e67-878b-66672c3d997e.json:42 ';
    const repeated = line.repeat(20);
    const payload = JSON.stringify({ id: 'part_local', text: repeated });

    for (const chunkSize of [64, 113, 257]) {
      const output = await runStreamProjection(payload, replace, {
        chunkSize,
        flushThresholdChars: 400,
        carryChars: 128,
      });
      const parsed = JSON.parse(output) as { text: string };
      expect(parsed.text).toBe(repeated);
    }
  });
});
