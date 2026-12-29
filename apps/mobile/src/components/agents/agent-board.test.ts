import { type AgentBoard, type AgentBoardMessage } from '@kilocode/session-ingest-contracts';
import { describe, expect, it } from 'vitest';

import {
  AGENT_AVATAR_GRID,
  AGENT_AVATAR_GRID_SIZE,
  agentAvatarIdentity,
  isAgentBoardUnread,
  projectAgentBoard,
} from './agent-board';

function board(overrides: Partial<AgentBoard> = {}): AgentBoard {
  return {
    ownerSessionID: 'ses_root',
    revision: 3,
    messages: [],
    hasMore: false,
    ...overrides,
  };
}

// eslint-disable-next-line max-params -- compact test fixture builder for board messages
function message(
  id: string,
  from: string,
  to: string,
  extra: Pick<AgentBoardMessage, 'fromLabel' | 'toLabel'> = {}
): AgentBoardMessage {
  return {
    id,
    timestamp: 1,
    from,
    to,
    type: 'message',
    body: `body-${id}`,
    ...extra,
  };
}

describe('agentAvatarIdentity', () => {
  it('is deterministic and mirrors across the grid without corners', () => {
    const first = agentAvatarIdentity('ses_child_one');
    const second = agentAvatarIdentity('ses_child_one');
    expect(second).toEqual(first);

    const corners = [0, AGENT_AVATAR_GRID_SIZE - 1, 20, 24];
    for (const cell of first.cells) {
      expect(AGENT_AVATAR_GRID).toContain(cell);
      expect(corners).not.toContain(cell);
      const x = cell % AGENT_AVATAR_GRID_SIZE;
      const y = Math.floor(cell / AGENT_AVATAR_GRID_SIZE);
      const mirrored = y * AGENT_AVATAR_GRID_SIZE + (AGENT_AVATAR_GRID_SIZE - 1 - x);
      expect(first.cells).toContain(mirrored);
    }
  });
});

describe('projectAgentBoard', () => {
  it('preserves oldest-first ordering and translates participant labels', () => {
    const rows = projectAgentBoard(
      board({
        messages: [
          message('m1', 'main', 'ses_child', { toLabel: 'Researcher' }),
          message('m2', 'ses_child', 'main', { fromLabel: 'Researcher' }),
        ],
      }),
      { main: 'Primary', all: 'Everyone', agent: 'Helper' }
    );
    expect(rows.map(row => row.id)).toEqual(['m1', 'm2']);
    expect(rows[0]?.from).toEqual({ kind: 'main', label: 'Primary' });
    expect(rows[0]?.to.label).toBe('Researcher');
    expect(rows[1]?.from).toMatchObject({
      kind: 'agent',
      sessionId: 'ses_child',
      label: 'Researcher',
    });
    expect(rows[1]?.to.participants[0]).toEqual({ kind: 'main', label: 'Primary' });
  });

  it('gives the first eight sibling agents unique colors', () => {
    const messages = Array.from({ length: 8 }, (_, index) =>
      message(`m${index}`, 'main', `ses_agent_${index}`, { toLabel: `Agent ${index}` })
    );
    const rows = projectAgentBoard(board({ messages }));
    const colors = rows.map(row => {
      const participant = row.to.participants[0];
      return participant?.kind === 'agent' ? participant.color : -1;
    });
    expect(new Set(colors).size).toBe(8);
  });

  it('scopes broadcast recipients to agents seen by that message', () => {
    const rows = projectAgentBoard(
      board({
        messages: [
          message('m1', 'ses_first', 'ALL', { fromLabel: 'First' }),
          message('m2', 'main', 'ses_later', { toLabel: 'Later' }),
          message('m3', 'main', 'ALL'),
        ],
      })
    );
    expect(rows[0]?.to.participants.map(participant => participant.label)).toEqual([
      'Primary agent',
    ]);
    expect(rows[2]?.to.participants.map(participant => participant.label)).toEqual([
      'First',
      'Later',
    ]);
  });
});

describe('isAgentBoardUnread', () => {
  it('is true only while closed and the newest revision is unseen', () => {
    const current = board({ revision: 5 });
    expect(isAgentBoardUnread(null, null, false)).toBe(false);
    expect(isAgentBoardUnread(current, null, false)).toBe(true);
    expect(isAgentBoardUnread(current, 4, false)).toBe(true);
    expect(isAgentBoardUnread(current, 5, false)).toBe(false);
    expect(isAgentBoardUnread(current, 6, false)).toBe(false);
    expect(isAgentBoardUnread(current, 4, true)).toBe(false);
  });
});
