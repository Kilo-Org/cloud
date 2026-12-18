import { describe, expect, it } from 'vitest';
import type { SandboxProcessDatabase } from './sandbox-processes.js';
import { WorkspaceProcesses } from './workspace-processes.js';

const row = (index: number) => ({
  pid: `p-${index}`,
  idempotency_key: null,
  request_sha256: null,
  argv_json: '["echo"]',
  cwd: '/workspace',
  status: 'exited',
  allocation_generation: 'alloc-1',
  started_at: index,
  ended_at: index + 1,
  exit_code: 0,
  signal: null,
  timed_out: false,
  error: null,
  last_seq: 0,
  pending_signal: null,
  pending_signal_expires_at: null,
  pending_signal_request_id: null,
  updated_at: index + 1,
});

function extractPid(condition: unknown): string | undefined {
  const chunks = (condition as { queryChunks?: unknown[] } | null)?.queryChunks ?? [];
  for (const chunk of chunks) {
    const value = (chunk as { value?: unknown } | null)?.value;
    if (typeof value === 'string' && /^p-/.test(value)) return value;
  }
  return undefined;
}

function fakeDb(rows: ReturnType<typeof row>[], counters: { rowsRead: number }) {
  const db = {
    select: () => ({
      from: () => ({
        where: (condition: unknown) => {
          const pid = extractPid(condition);
          return {
            get: () => {
              const match = rows.find(candidate => candidate.pid === pid);
              counters.rowsRead += match === undefined ? 0 : 1;
              return match;
            },
          };
        },
        all: () => {
          counters.rowsRead += rows.length;
          return rows;
        },
      }),
    }),
  };
  return db as unknown as SandboxProcessDatabase;
}

describe('WorkspaceProcesses.get', () => {
  it('reads a single process by primary key without scanning retained history', () => {
    const rows = Array.from({ length: 500 }, (_, index) => row(index));
    const counters = { rowsRead: 0 };
    const processes = new WorkspaceProcesses({} as never, fakeDb(rows, counters), {} as never);

    const record = processes.get('p-250');

    expect(record).toMatchObject({ pid: 'p-250', argv: ['echo'], status: 'exited' });
    expect(counters.rowsRead).toBe(1);
  });

  it('returns null for an unknown process id', () => {
    const rows = Array.from({ length: 500 }, (_, index) => row(index));
    const counters = { rowsRead: 0 };
    const processes = new WorkspaceProcesses({} as never, fakeDb(rows, counters), {} as never);

    expect(processes.get('p-unknown')).toBeNull();
    expect(counters.rowsRead).toBe(0);
  });
});
