import { describe, expect, it, vi } from 'vitest';

import {
  ARTIFACT_MIRROR_MANIFEST_VERSION,
  type ArtifactMirrorManifest,
  type ArtifactMirrorSession,
  hasSameArtifactMirrorContent,
  parseArtifactMirrorManifest,
  safeArtifactDisplayName,
  selectSessionsWithinBudget,
  serializeArtifactMirrorManifest,
} from '@/lib/artifacts/artifact-mirror-manifest';
import { utf8ByteLength } from '@/lib/utf8-utils';

vi.mock('expo-file-system', () => ({
  Directory: vi.fn(),
  File: vi.fn(),
  Paths: {},
}));

vi.mock('expo-sharing', () => ({
  isAvailableAsync: vi.fn(),
  shareAsync: vi.fn(),
}));

const SESSION_UPDATED_AT = '2026-01-01T00:00:00.000Z';

function sessionOf(
  id: string,
  {
    updatedAt = SESSION_UPDATED_AT,
    files = [],
  }: { updatedAt?: string; files?: { id: string; size: number }[] } = {}
): ArtifactMirrorSession {
  return {
    id,
    title: `Session ${id}`,
    updatedAt,
    files: files.map(file => ({
      id: file.id,
      name: `${file.id}.txt`,
      mime: 'text/plain',
      size: file.size,
    })),
  };
}

function manifestOf(sessions: ArtifactMirrorSession[]): ArtifactMirrorManifest {
  return { version: ARTIFACT_MIRROR_MANIFEST_VERSION, updatedAt: SESSION_UPDATED_AT, sessions };
}

describe('parseArtifactMirrorManifest', () => {
  it('reads an absent manifest as absent', () => {
    expect(parseArtifactMirrorManifest(null)).toBeNull();
  });

  it('reads unparseable JSON as absent', () => {
    expect(parseArtifactMirrorManifest('{ not json')).toBeNull();
    expect(parseArtifactMirrorManifest('null')).toBeNull();
  });

  it('reads a document with the wrong shape as absent', () => {
    expect(parseArtifactMirrorManifest('[]')).toBeNull();
    expect(
      parseArtifactMirrorManifest(JSON.stringify({ version: 2, updatedAt: '', sessions: [] }))
    ).toBeNull();
    expect(parseArtifactMirrorManifest(JSON.stringify({ version: 1, sessions: [] }))).toBeNull();
    expect(
      parseArtifactMirrorManifest(
        JSON.stringify({
          version: 1,
          updatedAt: SESSION_UPDATED_AT,
          sessions: [
            {
              id: 's1',
              title: 't',
              updatedAt: SESSION_UPDATED_AT,
              files: [{ id: 'f1', name: 'a', mime: 'text/plain', size: '3' }],
            },
          ],
        })
      )
    ).toBeNull();
  });

  it('parses a valid document', () => {
    const manifest = manifestOf([sessionOf('s1', { files: [{ id: 'f1', size: 3 }] })]);

    expect(parseArtifactMirrorManifest(JSON.stringify(manifest))).toEqual(manifest);
  });
});

describe('serializeArtifactMirrorManifest', () => {
  it('emits a fixed key order so identical content is byte-identical', () => {
    const manifest = manifestOf([sessionOf('s1', { files: [{ id: 'f1', size: 3 }] })]);
    const file = manifest.sessions[0]?.files[0];
    const session = manifest.sessions[0];
    if (!file || !session) {
      throw new Error('fixture missing');
    }

    // Same values, every object built in a different key order.
    const reordered: ArtifactMirrorManifest = {
      sessions: [
        {
          files: [{ size: file.size, mime: file.mime, name: file.name, id: file.id }],
          updatedAt: session.updatedAt,
          title: session.title,
          id: session.id,
        },
      ],
      updatedAt: manifest.updatedAt,
      version: manifest.version,
    };

    expect(serializeArtifactMirrorManifest(reordered)).toBe(
      serializeArtifactMirrorManifest(manifest)
    );
    expect(serializeArtifactMirrorManifest(manifest)).toBe(
      `{"version":1,"updatedAt":"${SESSION_UPDATED_AT}","sessions":[{"id":"s1","title":"Session s1","updatedAt":"${SESSION_UPDATED_AT}","files":[{"id":"f1","name":"f1.txt","mime":"text/plain","size":3}]}]}`
    );
  });

  it('round-trips through the schema', () => {
    const manifest = manifestOf([sessionOf('s1', { files: [{ id: 'f1', size: 3 }] })]);

    expect(parseArtifactMirrorManifest(serializeArtifactMirrorManifest(manifest))).toEqual(
      manifest
    );
  });
});

describe('hasSameArtifactMirrorContent', () => {
  it('ignores the top-level timestamp and properties the serializer omits', () => {
    const first = manifestOf([sessionOf('s1', { files: [{ id: 'f1', size: 3 }] })]);
    const secondSession = {
      ...sessionOf('s1', { files: [{ id: 'f1', size: 3 }] }),
      extra: 'ignored',
    };
    const second = manifestOf([secondSession]);
    second.updatedAt = '2026-02-02T00:00:00.000Z';

    expect(hasSameArtifactMirrorContent(first, second)).toBe(true);
  });

  it('detects a change in every serialized session and file field', () => {
    const base = manifestOf([sessionOf('s1', { files: [{ id: 'f1', size: 3 }] })]);
    const session = base.sessions[0];
    const file = session?.files[0];
    if (!session || !file) {
      throw new Error('fixture missing');
    }
    const versionChanged = { ...base, version: 2 };
    const changed: ArtifactMirrorManifest[] = [
      versionChanged,
      { ...base, sessions: [] },
      {
        ...base,
        sessions: [{ ...session, id: 's2' }],
      },
      {
        ...base,
        sessions: [{ ...session, title: 'Other' }],
      },
      {
        ...base,
        sessions: [{ ...session, updatedAt: '2026-02-02T00:00:00.000Z' }],
      },
      {
        ...base,
        sessions: [
          {
            ...session,
            files: [{ ...file, id: 'f2' }],
          },
        ],
      },
      {
        ...base,
        sessions: [
          {
            ...session,
            files: [{ ...file, name: 'renamed.txt' }],
          },
        ],
      },
      {
        ...base,
        sessions: [
          {
            ...session,
            files: [{ ...file, mime: 'application/octet-stream' }],
          },
        ],
      },
      {
        ...base,
        sessions: [
          {
            ...session,
            files: [{ ...file, size: 4 }],
          },
        ],
      },
      {
        ...base,
        sessions: [{ ...session, files: [] }],
      },
    ];

    for (const other of changed) {
      expect(hasSameArtifactMirrorContent(base, other)).toBe(false);
    }
  });
});

describe('safeArtifactDisplayName', () => {
  const fallbackId = 'part-1';
  const png = 'image/png';

  it('keeps only the basename, so a name cannot carry a path', () => {
    expect(
      safeArtifactDisplayName({ id: fallbackId, name: 'reports/q1.pdf', mime: 'application/pdf' })
    ).toBe('q1.pdf');
    expect(
      safeArtifactDisplayName({ id: fallbackId, name: 'reports\\q1.pdf', mime: 'application/pdf' })
    ).toBe('q1.pdf');
    expect(
      safeArtifactDisplayName({ id: fallbackId, name: '../../etc/passwd', mime: 'text/plain' })
    ).toBe('passwd');
    expect(
      safeArtifactDisplayName({ id: fallbackId, name: 'a/b\\c.txt', mime: 'text/plain' })
    ).toBe('c.txt');
  });

  it('drops C0, DEL, and C1 control characters', () => {
    expect(
      safeArtifactDisplayName({
        id: fallbackId,
        name: 'a\u0000b\u001Fc\u007Fd\u0085e.txt',
        mime: 'text/plain',
      })
    ).toBe('abcde.txt');
  });

  // A name's own text, with the default id and plain-text MIME that a
  // surviving name makes irrelevant.
  const nameOf = (name: string) =>
    safeArtifactDisplayName({ id: fallbackId, name, mime: 'text/plain' });

  it('drops bidi formatting characters and keeps joiners', () => {
    expect(nameOf('a\u202Eb\u202Cc\u2069d\u202Ae\u2066f.txt')).toBe('abcdef.txt');
    expect(nameOf('a\u200Cb\u200Dc.txt')).toBe('a\u200Cb\u200Dc.txt');
  });

  it('drops a bidi override that would reorder the stored extension', () => {
    expect(nameOf('txt\u202Eexe.pdf')).toBe('txtexe.pdf');
  });

  it('drops directional marks and keeps the letters of an RTL name', () => {
    expect(nameOf('\u05D3\u05D5\u05D7\u061C\u200E\u200F.pdf')).toBe('\u05D3\u05D5\u05D7.pdf');
  });

  it('falls back to the id and MIME extension when only bidi formatting survives', () => {
    expect(safeArtifactDisplayName({ id: 'part-1', name: '\u202E\u2066', mime: png })).toBe(
      'part-1.png'
    );
  });

  it('drops a soft hyphen and a zero width space from a name', () => {
    expect(nameOf('in\u00ADvoice\u200B.pdf')).toBe('invoice.pdf');
  });

  it('falls back to the id and MIME extension when only invisible characters survive', () => {
    expect(safeArtifactDisplayName({ id: 'part-1', name: '\u200B\u00AD', mime: 'image/png' })).toBe(
      'part-1.png'
    );
  });

  it('collapses whitespace runs and trims the ends', () => {
    expect(
      safeArtifactDisplayName({ id: fallbackId, name: '  a   b.txt  ', mime: 'text/plain' })
    ).toBe('a b.txt');
  });

  it('bounds a long name to 200 bytes and keeps the extension', () => {
    const name = `${'ä'.repeat(300)}.pdf`;
    const displayName = safeArtifactDisplayName({ id: fallbackId, name, mime: 'application/pdf' });

    expect(utf8ByteLength(displayName)).toBe(200);
    expect(displayName.endsWith('.pdf')).toBe(true);
  });

  it('bounds a long name without an extension', () => {
    const displayName = safeArtifactDisplayName({
      id: fallbackId,
      name: 'ä'.repeat(300),
      mime: 'text/plain',
    });

    expect(utf8ByteLength(displayName)).toBe(200);
  });

  it('falls back to the id and MIME extension when no name survives', () => {
    expect(safeArtifactDisplayName({ id: fallbackId, name: '', mime: png })).toBe('part-1.png');
    expect(safeArtifactDisplayName({ id: fallbackId, name: '/', mime: png })).toBe('part-1.png');
    expect(safeArtifactDisplayName({ id: fallbackId, name: '\u0000\u0001', mime: png })).toBe(
      'part-1.png'
    );
    expect(safeArtifactDisplayName({ id: fallbackId, name: '.', mime: png })).toBe('part-1.png');
    expect(safeArtifactDisplayName({ id: fallbackId, name: '..', mime: png })).toBe('part-1.png');
  });

  it('maps the fallback extension from the MIME type', () => {
    expect(safeArtifactDisplayName({ id: fallbackId, name: '', mime: 'application/pdf' })).toBe(
      'part-1.pdf'
    );
    expect(safeArtifactDisplayName({ id: fallbackId, name: '', mime: 'image/jpeg' })).toBe(
      'part-1.jpg'
    );
    expect(safeArtifactDisplayName({ id: fallbackId, name: '', mime: 'not-a-mime' })).toBe(
      'part-1.bin'
    );
  });

  it('sanitizes the id used by the fallback', () => {
    expect(safeArtifactDisplayName({ id: 'a/b\u0000c', name: '', mime: 'text/plain' })).toBe(
      'bc.plain'
    );
  });
});

describe('selectSessionsWithinBudget', () => {
  it('keeps every session when the files fit', () => {
    const sessions = [
      sessionOf('newer', {
        updatedAt: '2026-02-01T00:00:00.000Z',
        files: [{ id: 'f1', size: 100 }],
      }),
      sessionOf('older', {
        updatedAt: '2026-01-01T00:00:00.000Z',
        files: [{ id: 'f2', size: 100 }],
      }),
    ];

    expect(selectSessionsWithinBudget(sessions, 200)).toEqual(sessions);
  });

  it('drops the oldest session files first and keeps its folder entry', () => {
    const sessions = [
      sessionOf('newer', {
        updatedAt: '2026-02-01T00:00:00.000Z',
        files: [{ id: 'f1', size: 100 }],
      }),
      sessionOf('older', {
        updatedAt: '2026-01-01T00:00:00.000Z',
        files: [{ id: 'f2', size: 100 }],
      }),
    ];

    const selected = selectSessionsWithinBudget(sessions, 150);

    expect(selected.map(session => session.id)).toEqual(['newer', 'older']);
    expect(selected[0]?.files).toHaveLength(1);
    expect(selected[1]?.files).toEqual([]);
  });

  it('empties every session but keeps the entries when the budget is zero', () => {
    const sessions = [
      sessionOf('b', { updatedAt: '2026-02-01T00:00:00.000Z', files: [{ id: 'f1', size: 1 }] }),
      sessionOf('a', { updatedAt: '2026-01-01T00:00:00.000Z', files: [{ id: 'f2', size: 1 }] }),
    ];

    const selected = selectSessionsWithinBudget(sessions, 0);

    expect(selected.map(session => session.id)).toEqual(['b', 'a']);
    expect(selected.every(session => session.files.length === 0)).toBe(true);
  });

  it('drops as many oldest sessions as the budget needs', () => {
    const sessions = [
      sessionOf('newest', {
        updatedAt: '2026-03-01T00:00:00.000Z',
        files: [{ id: 'f1', size: 100 }],
      }),
      sessionOf('middle', {
        updatedAt: '2026-02-01T00:00:00.000Z',
        files: [{ id: 'f2', size: 100 }],
      }),
      sessionOf('oldest', {
        updatedAt: '2026-01-01T00:00:00.000Z',
        files: [{ id: 'f3', size: 100 }],
      }),
    ];

    const selected = selectSessionsWithinBudget(sessions, 150);

    expect(selected[0]?.files).toHaveLength(1);
    expect(selected[1]?.files).toEqual([]);
    expect(selected[2]?.files).toEqual([]);
  });

  it('keeps the input order and does not mutate the input', () => {
    const sessions = [
      sessionOf('newer', {
        updatedAt: '2026-02-01T00:00:00.000Z',
        files: [{ id: 'f1', size: 100 }],
      }),
      sessionOf('older', {
        updatedAt: '2026-01-01T00:00:00.000Z',
        files: [{ id: 'f2', size: 100 }],
      }),
    ];

    const selected = selectSessionsWithinBudget(sessions, 0);

    expect(selected.map(session => session.id)).toEqual(['newer', 'older']);
    expect(sessions[0]?.files).toHaveLength(1);
    expect(sessions[1]?.files).toHaveLength(1);
  });

  it('breaks an updatedAt tie by the snapshot order', () => {
    const sameMoment = '2026-01-01T00:00:00.000Z';
    const sessions = [
      sessionOf('first', { updatedAt: sameMoment, files: [{ id: 'f1', size: 100 }] }),
      sessionOf('second', { updatedAt: sameMoment, files: [{ id: 'f2', size: 100 }] }),
    ];

    const selected = selectSessionsWithinBudget(sessions, 100);

    expect(selected[0]?.files).toEqual([]);
    expect(selected[1]?.files).toHaveLength(1);
  });
});
