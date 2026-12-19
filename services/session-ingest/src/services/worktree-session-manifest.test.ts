import { drizzle } from 'drizzle-orm/node-postgres';
import { describe, expect, it, vi } from 'vitest';
import {
  appendWorktreeSessionManifestEntry,
  lockWorktreeManifests,
  readWorktreeSessionManifest,
  removeDeletedSessionsFromManifests,
  removeWorktreeSessionManifestSessions,
  type LockedWorktreeManifests,
} from './worktree-session-manifest';
import type { WorktreeTransaction } from './worktree-deletion';

const first = {
  sessionId: 'ses_11111111111111111111111111',
  cloudAgentSessionId: 'agent_legacy_session',
  createdAt: '2026-01-01T00:00:00.000Z',
};
const second = {
  sessionId: 'ses_22222222222222222222222222',
  cloudAgentSessionId: 'workspace_22222222-2222-4222-8222-222222222222' as const,
  createdAt: '2026-01-02T00:00:00.000Z',
};

type QueryCall = { text: string; params: unknown[] };

function createManifestTx(selectRows: Array<Array<[unknown, unknown]>> = []) {
  let selectIndex = 0;
  const queries: QueryCall[] = [];
  const client = {
    query: vi.fn(async (config: { text: string }, params: unknown[] = []) => {
      queries.push({ text: config.text, params });
      if (/^select\b/i.test(config.text)) {
        const rows = selectRows[selectIndex++] ?? [];
        return { rows, fields: [], rowCount: rows.length, command: 'SELECT' };
      }
      return { rows: [], fields: [], rowCount: 1, command: 'UPDATE' };
    }),
  };
  const tx = drizzle(client as never) as unknown as WorktreeTransaction;
  return { tx, queries };
}

describe('worktree session manifest', () => {
  it('preserves legacy IDs and reports an unreadable manifest as empty', () => {
    expect(readWorktreeSessionManifest([first, second])).toEqual({
      entries: [first, second],
      valid: true,
    });
    expect(readWorktreeSessionManifest(null)).toEqual({ entries: [], valid: false });
    expect(readWorktreeSessionManifest([{ ...first, cloudAgentSessionId: '' }])).toEqual({
      entries: [],
      valid: false,
    });
  });

  it('appends in creation order and never rewrites an existing entry', () => {
    const one = appendWorktreeSessionManifestEntry([], first);
    const two = appendWorktreeSessionManifestEntry(one, second);
    const replay = appendWorktreeSessionManifestEntry(two, {
      ...first,
      createdAt: '2026-02-01T00:00:00.000Z',
    });
    expect(two).toEqual([first, second]);
    expect(replay).toEqual([first, second]);
  });

  it('removes only the named sessions and keeps the remaining order', () => {
    const third = {
      ...second,
      sessionId: 'ses_33333333333333333333333333',
      createdAt: '2026-01-03T00:00:00.000Z',
    };
    expect(
      removeWorktreeSessionManifestSessions([first, second, third], [second.sessionId])
    ).toEqual([first, third]);
    expect(
      removeWorktreeSessionManifestSessions([first], ['ses_99999999999999999999999999'])
    ).toEqual([first]);
  });

  it('locks every workspace once in ascending order and distinguishes absent rows', async () => {
    const { tx, queries } = createManifestTx([
      [
        ['w1', [first]],
        ['w2', [second]],
        ['w3', null],
      ],
    ]);

    const locked = await lockWorktreeManifests(tx, ['w2', 'w1', 'w2', 'w3', 'w4']);

    expect(queries).toHaveLength(1);
    expect(queries[0]).toEqual({
      text: 'select "worktree_id", "session_manifest" from "cloud_agent_worktrees" where "cloud_agent_worktrees"."worktree_id" in ($1, $2, $3, $4) order by "cloud_agent_worktrees"."worktree_id" asc for update',
      params: ['w1', 'w2', 'w3', 'w4'],
    });
    expect(locked.get('w1')).toEqual({ session_manifest: [first] });
    expect(locked.get('w2')).toEqual({ session_manifest: [second] });
    expect(locked.get('w3')).toEqual({ session_manifest: null });
    expect(locked.has('w4')).toBe(true);
    expect(locked.get('w4')).toBeNull();

    const empty = createManifestTx();
    const emptyLocked = await lockWorktreeManifests(empty.tx, []);
    expect(empty.queries).toHaveLength(0);
    expect(emptyLocked.size).toBe(0);
  });

  it('reuses locked manifests and batches multi-workspace manifest rewrites', async () => {
    const locked: LockedWorktreeManifests = new Map([
      ['w1', { session_manifest: [first, second] }],
      ['w2', { session_manifest: [first, second] }],
    ]);
    const { tx, queries } = createManifestTx();

    await removeDeletedSessionsFromManifests(
      tx,
      [
        { session_id: first.sessionId, cloud_agent_worktree_id: 'w2' },
        { session_id: first.sessionId, cloud_agent_worktree_id: 'w1' },
      ],
      locked
    );

    expect(queries).toHaveLength(1);
    expect(queries[0].text).toContain(
      'update "cloud_agent_worktrees" set "updated_at" = now(), "session_manifest" = updates.session_manifest from unnest($1::text[], $2::jsonb[]) AS updates(worktree_id, session_manifest) where "cloud_agent_worktrees"."worktree_id" = updates.worktree_id'
    );
    expect(queries[0].params).toEqual([
      ['w1', 'w2'],
      [JSON.stringify([second]), JSON.stringify([second])],
    ]);
  });

  it('reads only unprovided workspaces in one ordered lock statement', async () => {
    const locked: LockedWorktreeManifests = new Map([
      ['w1', { session_manifest: [first, second] }],
    ]);
    const { tx, queries } = createManifestTx([[['w2', [first, second]]]]);

    await removeDeletedSessionsFromManifests(
      tx,
      [
        { session_id: first.sessionId, cloud_agent_worktree_id: 'w1' },
        { session_id: first.sessionId, cloud_agent_worktree_id: 'w2' },
      ],
      locked
    );

    expect(queries).toHaveLength(2);
    expect(queries[0].text).toContain(
      'where "cloud_agent_worktrees"."worktree_id" in ($1) order by "cloud_agent_worktrees"."worktree_id" asc for update'
    );
    expect(queries[0].params).toEqual(['w2']);
    expect(queries[1].params).toEqual([
      ['w1', 'w2'],
      [JSON.stringify([second]), JSON.stringify([second])],
    ]);
  });

  it('writes one changed workspace with a single update statement', async () => {
    const { tx, queries } = createManifestTx();

    await removeDeletedSessionsFromManifests(
      tx,
      [{ session_id: first.sessionId, cloud_agent_worktree_id: 'w1' }],
      new Map([['w1', { session_manifest: [first, second] }]])
    );

    expect(queries).toHaveLength(1);
    expect(queries[0].text).toContain('update "cloud_agent_worktrees" set ');
    expect(queries[0].text).not.toContain('unnest');
    expect(queries[0].params).toEqual([JSON.stringify([second]), 'w1']);
  });

  it('ignores absent and unchanged workspaces and never rewrites invalid manifests', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const locked: LockedWorktreeManifests = new Map([
        ['absent', null],
        ['unchanged', { session_manifest: [first] }],
        ['null-manifest', { session_manifest: null }],
        ['bad', { session_manifest: [{ sessionId: first.sessionId }] }],
      ]);
      const { tx, queries } = createManifestTx();

      await removeDeletedSessionsFromManifests(
        tx,
        [
          { session_id: second.sessionId, cloud_agent_worktree_id: 'absent' },
          { session_id: second.sessionId, cloud_agent_worktree_id: 'unchanged' },
          { session_id: first.sessionId, cloud_agent_worktree_id: 'null-manifest' },
          { session_id: first.sessionId, cloud_agent_worktree_id: 'bad' },
        ],
        locked
      );

      expect(queries).toHaveLength(0);
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn.mock.calls.map(([message]) => JSON.parse(String(message)))).toEqual([
        { event: 'worktree_session_manifest_invalid', worktreeId: 'bad' },
        { event: 'worktree_session_manifest_invalid', worktreeId: 'null-manifest' },
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it('ignores a workspace that disappeared before its fallback lock', async () => {
    const { tx, queries } = createManifestTx([[]]);

    await removeDeletedSessionsFromManifests(tx, [
      { session_id: first.sessionId, cloud_agent_worktree_id: 'gone' },
    ]);

    expect(queries).toHaveLength(1);
    expect(queries[0].params).toEqual(['gone']);
  });
});
