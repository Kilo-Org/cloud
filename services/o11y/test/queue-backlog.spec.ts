import { describe, expect, it } from 'vitest';
import { QUEUE_BACKLOG_THRESHOLDS } from '../src/alerting/queue-backlog';
import {
  type QueueBacklogState,
  transitionQueueBacklogState,
} from '../src/alerting/queue-backlog-state';

function inactiveState(): QueueBacklogState {
  return {
    ticket: { active: false, consecutiveBelowCount: 0 },
    page: { active: false, consecutiveBelowCount: 0 },
  };
}

describe('transitionQueueBacklogState', () => {
  it('alerts once when the backlog first crosses the ticket threshold', () => {
    const ticket = transitionQueueBacklogState(inactiveState(), QUEUE_BACKLOG_THRESHOLDS.ticket);
    expect(ticket.alert).toEqual({
      severity: 'ticket',
      thresholdCount: QUEUE_BACKLOG_THRESHOLDS.ticket,
    });

    const repeatedTicket = transitionQueueBacklogState(
      ticket.state,
      QUEUE_BACKLOG_THRESHOLDS.ticket
    );
    expect(repeatedTicket.alert).toBeNull();
    expect(repeatedTicket.stateChanged).toBe(false);
  });

  it('pages once at the threshold and stays silent as the backlog grows', () => {
    let transition = transitionQueueBacklogState(inactiveState(), QUEUE_BACKLOG_THRESHOLDS.page);
    expect(transition.alert).toEqual({
      severity: 'page',
      thresholdCount: QUEUE_BACKLOG_THRESHOLDS.page,
    });

    for (const backlogCount of [
      QUEUE_BACKLOG_THRESHOLDS.page - 1,
      QUEUE_BACKLOG_THRESHOLDS.page * 2,
      QUEUE_BACKLOG_THRESHOLDS.page * 5,
    ]) {
      transition = transitionQueueBacklogState(transition.state, backlogCount);
      expect(transition.alert).toBeNull();
    }
  });

  it('sends one page for a direct jump past the threshold', () => {
    const backlogCount = QUEUE_BACKLOG_THRESHOLDS.page * 5 + 10_000;
    const transition = transitionQueueBacklogState(inactiveState(), backlogCount);

    expect(transition.alert).toEqual({
      severity: 'page',
      thresholdCount: QUEUE_BACKLOG_THRESHOLDS.page,
    });
    expect(transition.state).toEqual({
      ticket: { active: true, consecutiveBelowCount: 0 },
      page: {
        active: true,
        consecutiveBelowCount: 0,
        nextThresholdCount: 350_000,
      },
    });
    expect(transitionQueueBacklogState(transition.state, backlogCount).alert).toBeNull();
  });

  it('writes the rollback-only band field from the backlog that opened the page', () => {
    const transition = transitionQueueBacklogState(inactiveState(), QUEUE_BACKLOG_THRESHOLDS.page);

    expect(transition.state.page).toEqual({
      active: true,
      consecutiveBelowCount: 0,
      nextThresholdCount: 150_000,
    });

    const later = transitionQueueBacklogState(transition.state, 900_000);
    expect(later.alert).toBeNull();
    expect(later.state.page).toEqual(transition.state.page);
  });

  it('does not page again when the backlog rises after a partial recovery', () => {
    let transition = transitionQueueBacklogState(inactiveState(), QUEUE_BACKLOG_THRESHOLDS.page);
    transition = transitionQueueBacklogState(transition.state, QUEUE_BACKLOG_THRESHOLDS.page - 1);
    expect(transition.state.page.active).toBe(true);

    transition = transitionQueueBacklogState(transition.state, QUEUE_BACKLOG_THRESHOLDS.page * 4);
    expect(transition.alert).toBeNull();
  });

  it('preserves the rollback band field through recovery and drops it on resolution', () => {
    let transition = transitionQueueBacklogState(inactiveState(), QUEUE_BACKLOG_THRESHOLDS.page);
    const openedPage = {
      active: true,
      consecutiveBelowCount: 0,
      nextThresholdCount: 150_000,
    };
    expect(transition.state.page).toEqual(openedPage);

    transition = transitionQueueBacklogState(transition.state, QUEUE_BACKLOG_THRESHOLDS.page - 1);
    expect(transition.state.page).toEqual({
      active: true,
      consecutiveBelowCount: 1,
      nextThresholdCount: 150_000,
    });

    transition = transitionQueueBacklogState(transition.state, QUEUE_BACKLOG_THRESHOLDS.page * 4);
    expect(transition.alert).toBeNull();
    expect(transition.state.page).toEqual(openedPage);

    for (let check = 0; check < 3; check += 1) {
      transition = transitionQueueBacklogState(transition.state, QUEUE_BACKLOG_THRESHOLDS.page - 1);
    }
    expect(transition.state.page).toEqual(inactiveState().page);
  });

  it('re-arms the initial page only after three consecutive checks below 50k', () => {
    let transition = transitionQueueBacklogState(inactiveState(), QUEUE_BACKLOG_THRESHOLDS.page);

    for (let check = 0; check < 2; check += 1) {
      transition = transitionQueueBacklogState(transition.state, QUEUE_BACKLOG_THRESHOLDS.page - 1);
    }

    transition = transitionQueueBacklogState(transition.state, QUEUE_BACKLOG_THRESHOLDS.page);
    expect(transition.alert).toBeNull();

    for (let check = 0; check < 3; check += 1) {
      transition = transitionQueueBacklogState(transition.state, QUEUE_BACKLOG_THRESHOLDS.page - 1);
    }

    transition = transitionQueueBacklogState(transition.state, QUEUE_BACKLOG_THRESHOLDS.page);
    expect(transition.alert).toEqual({
      severity: 'page',
      thresholdCount: QUEUE_BACKLOG_THRESHOLDS.page,
    });
  });

  it('resolves ticket and page independently after three below-threshold checks', () => {
    let transition = transitionQueueBacklogState(inactiveState(), QUEUE_BACKLOG_THRESHOLDS.page);

    for (let check = 0; check < 3; check += 1) {
      transition = transitionQueueBacklogState(transition.state, QUEUE_BACKLOG_THRESHOLDS.page - 1);
    }

    expect(transition.state.page.active).toBe(false);
    expect(transition.state.ticket.active).toBe(true);

    for (let check = 0; check < 3; check += 1) {
      transition = transitionQueueBacklogState(
        transition.state,
        QUEUE_BACKLOG_THRESHOLDS.ticket - 1
      );
    }

    expect(transition.state).toEqual(inactiveState());
  });

  it('re-arms ticket only after three consecutive checks below 25k', () => {
    let transition = transitionQueueBacklogState(inactiveState(), QUEUE_BACKLOG_THRESHOLDS.ticket);

    transition = transitionQueueBacklogState(transition.state, QUEUE_BACKLOG_THRESHOLDS.ticket - 1);
    transition = transitionQueueBacklogState(transition.state, QUEUE_BACKLOG_THRESHOLDS.ticket - 1);
    transition = transitionQueueBacklogState(transition.state, QUEUE_BACKLOG_THRESHOLDS.ticket);
    expect(transition.alert).toBeNull();

    for (let check = 0; check < 3; check += 1) {
      transition = transitionQueueBacklogState(
        transition.state,
        QUEUE_BACKLOG_THRESHOLDS.ticket - 1
      );
    }

    transition = transitionQueueBacklogState(transition.state, QUEUE_BACKLOG_THRESHOLDS.ticket);
    expect(transition.alert).toEqual({
      severity: 'ticket',
      thresholdCount: QUEUE_BACKLOG_THRESHOLDS.ticket,
    });
  });
});
