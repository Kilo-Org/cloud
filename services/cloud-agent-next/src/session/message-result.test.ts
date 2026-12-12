import { describe, expect, it } from 'vitest';
import { selectTurnMessage } from './message-result.js';

const first = { messageId: 'msg_first', createdAt: 1 };
const queued = { messageId: 'msg_queued', createdAt: 2 };
const accepted = { messageId: 'msg_accepted', createdAt: 3 };

describe('selectTurnMessage', () => {
  it('returns an empty-session result when the session has no submitted turn', () => {
    expect(selectTurnMessage([])).toEqual({ type: 'no-turn' });
  });

  it('selects the exact message when a message ID is given', () => {
    expect(selectTurnMessage([first, queued, accepted], 'msg_queued')).toEqual({
      type: 'selected',
      message: queued,
    });
    expect(selectTurnMessage([first, queued, accepted], 'msg_missing')).toEqual({
      type: 'message-not-found',
    });
  });

  it('selects the latest durably submitted turn, including one still queued or accepted', () => {
    expect(selectTurnMessage([first])).toEqual({ type: 'selected', message: first });
    expect(selectTurnMessage([first, queued])).toEqual({ type: 'selected', message: queued });
    expect(selectTurnMessage([first, queued, accepted])).toEqual({
      type: 'selected',
      message: accepted,
    });
  });
});
