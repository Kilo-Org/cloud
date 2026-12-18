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
  exit_code: 0 as number | null,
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

function fakeDb(
  rows: ReturnType<typeof row>[],
  counters: { rowsRead: number; projections: Array<Record<string, unknown> | undefined> }
) {
  const db = {
    select: (columns?: Record<string, { name: string }>) => {
      counters.projections.push(columns);
      return {
        from: () => ({
          where: (condition: unknown) => {
            const pid = extractPid(condition);
            const match = rows.find(candidate => candidate.pid === pid);
            return {
              get: () => {
                counters.rowsRead += match === undefined ? 0 : 1;
                if (match === undefined || columns === undefined) return match;
                const projected: Record<string, unknown> = {};
                for (const [key, column] of Object.entries(columns)) {
                  projected[key] = match[column.name as keyof typeof match];
                }
                return projected;
              },
            };
          },
          all: () => {
            counters.rowsRead += rows.length;
            return rows;
          },
        }),
      };
    },
  };
  return db as unknown as SandboxProcessDatabase;
}

describe('WorkspaceProcesses.get', () => {
  it('reads a single process by primary key without scanning retained history', () => {
    const rows = Array.from({ length: 500 }, (_, index) => row(index));
    const counters = { rowsRead: 0, projections: [] as Array<Record<string, unknown> | undefined> };
    const processes = new WorkspaceProcesses({} as never, fakeDb(rows, counters), {} as never);

    const record = processes.get('p-250');

    expect(record).toMatchObject({ pid: 'p-250', argv: ['echo'], status: 'exited' });
    expect(counters.rowsRead).toBe(1);
  });

  it('returns null for an unknown process id', () => {
    const rows = Array.from({ length: 500 }, (_, index) => row(index));
    const counters = { rowsRead: 0, projections: [] as Array<Record<string, unknown> | undefined> };
    const processes = new WorkspaceProcesses({} as never, fakeDb(rows, counters), {} as never);

    expect(processes.get('p-unknown')).toBeNull();
    expect(counters.rowsRead).toBe(0);
  });
});

describe('WorkspaceProcesses.readOutput', () => {
  it('folds a narrow primary-key process status read into the output response', async () => {
    const rows = Array.from({ length: 500 }, (_, index) => ({
      ...row(index),
      status: index === 250 ? 'running' : 'exited',
      exit_code: null,
      last_seq: 7,
    }));
    const counters = { rowsRead: 0, projections: [] as Array<Record<string, unknown> | undefined> };
    const owners = {
      io: {
        request: async () => ({
          ok: true as const,
          result: { chunks: [{ seq: 3, stream: 'stdout', data: 'YQ==' }] },
        }),
      },
    };
    const processes = new WorkspaceProcesses({} as never, fakeDb(rows, counters), owners as never);

    const output = await processes.readOutput({ processId: 'p-250', fromSeq: 3 });

    expect(output).toEqual({
      ok: true,
      chunks: [{ seq: 3, stream: 'stdout', data: 'YQ==' }],
      process: {
        status: 'running',
        exitCode: null,
        signal: null,
        timedOut: false,
        error: null,
        lastSeq: 7,
      },
    });
    expect(counters.rowsRead).toBe(1);
    expect(counters.projections).toHaveLength(1);
    expect(Object.keys(counters.projections[0] ?? {}).sort()).toEqual([
      'error',
      'exitCode',
      'lastSeq',
      'signal',
      'status',
      'timedOut',
    ]);
  });
});
