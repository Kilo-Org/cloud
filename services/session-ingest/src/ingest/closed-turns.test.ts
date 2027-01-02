import { describe, expect, it, vi } from 'vitest';

vi.mock('@kilocode/db/client', () => ({ getWorkerDb: vi.fn() }));

import { getWorkerDb } from '@kilocode/db/client';
import { SessionItemSchema } from '../types/session-sync';
import { autoTurnClose, legacyClose, manualTurnClose } from '../test-fixtures/session-close';
import { terminationReasonForClose } from '../dos/session-metrics';
import { closedTurnFromItem, recordClosedTurns, type ClosedTurn } from './closed-turns';

const closedAt = Date.UTC(2026, 10, 27, 12, 0, 0);

describe('closedTurnFromItem', () => {
  it('maps an Auto close that names its turn', () => {
    expect(closedTurnFromItem(SessionItemSchema.parse(autoTurnClose), closedAt)).toEqual({
      turnMessageId: 'msg_start',
      closedAt,
      reason: 'completed',
      requestedModel: { providerID: 'kilo', modelID: 'kilo-auto/free' },
      auto: true,
      continuationMessageIds: ['msg_compaction', 'msg_subtask'],
    });
  });

  it('maps a manual close without continuations', () => {
    expect(closedTurnFromItem(SessionItemSchema.parse(manualTurnClose), closedAt)).toEqual({
      turnMessageId: 'msg_turn_manual_0001',
      closedAt,
      reason: 'interrupted',
      requestedModel: { providerID: 'anthropic', modelID: 'claude-sonnet-4.5', variant: 'high' },
      auto: false,
      continuationMessageIds: [],
    });
  });

  it('keeps the raw superseded reason while metrics count the turn as completed', () => {
    const item = SessionItemSchema.parse({
      ...autoTurnClose,
      data: { ...autoTurnClose.data, reason: 'superseded' },
    });
    expect(closedTurnFromItem(item, closedAt)?.reason).toBe('superseded');
    expect(terminationReasonForClose('superseded')).toBe('completed');
  });

  it('stores missing optional fields as unknown and continuation ids once', () => {
    const item = SessionItemSchema.parse({
      type: 'session_close',
      data: {
        reason: 'error',
        turnId: 'msg_a',
        continuationIds: ['msg_a', 'msg_b', 'msg_b', 'msg_c'],
      },
    });
    expect(closedTurnFromItem(item, closedAt)).toMatchObject({
      requestedModel: null,
      auto: null,
      continuationMessageIds: ['msg_b', 'msg_c'],
    });
  });

  it('records nothing for a close without a turn or for other items', () => {
    expect(closedTurnFromItem(SessionItemSchema.parse(legacyClose), closedAt)).toBeUndefined();
    expect(closedTurnFromItem({ type: 'session_open', data: {} }, closedAt)).toBeUndefined();
  });
});

describe('recordClosedTurns', () => {
  it('does not open a database connection when there is nothing to record', async () => {
    await expect(recordClosedTurns('postgres://unused', 'usr', 'ses', [])).resolves.toBe(0);
    expect(getWorkerDb).not.toHaveBeenCalled();
  });

  it('inserts deduplicated turns in ascending turnMessageId order', async () => {
    type InsertRow = { turn_message_id: string };
    const captured: InsertRow[] = [];
    const fakeTx = {
      execute: vi.fn(async () => ({
        rows: [
          {
            organizationId: null,
            cloudAgentSessionId: null,
            cloudAgentSessionScopeId: null,
            cloudAgentWorktreeId: null,
            authorized: true,
          },
        ],
      })),
      insert: vi.fn(() => ({
        values: (rows: InsertRow[]) => {
          captured.push(...rows);
          return {
            onConflictDoNothing: () => ({ returning: () => Promise.resolve(rows) }),
          };
        },
      })),
    };
    vi.mocked(getWorkerDb).mockReturnValue({
      transaction: (fn: (tx: unknown) => Promise<unknown>) => fn(fakeTx),
    } as never);

    const closedTurn = (turnMessageId: string): ClosedTurn => ({
      turnMessageId,
      closedAt,
      reason: 'completed',
      requestedModel: null,
      auto: null,
      continuationMessageIds: [],
    });

    // Report order is unsorted and repeats the first id; the first close wins and
    // the surviving turns keep ascending id order for the insert.
    await expect(
      recordClosedTurns('postgres://unused', 'usr', 'ses', [
        closedTurn('msg_z'),
        closedTurn('msg_a'),
        closedTurn('msg_m'),
        closedTurn('msg_a'),
      ])
    ).resolves.toBe(3);

    expect(captured.map(row => row.turn_message_id)).toEqual(['msg_a', 'msg_m', 'msg_z']);
  });
});
