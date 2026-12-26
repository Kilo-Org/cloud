import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  buildOpaqueScopeKey,
  type GlanceableAgentsSnapshot,
} from '@kilocode/app-shared/glanceable-agents-snapshot';

import {
  _resetActionNoticeForTests,
  getActionNotice,
  getGlanceableActionFeedback,
  isActionApproving,
  pruneActionNotice,
  setGlanceableActionApproving,
  setGlanceableActionFeedback,
  setGlanceableActionNotice,
} from './action-notice';
import { getSurfaceExtras, setSurfaceExtras } from './surface-extras';
import { _resetWaitingAskForTests, recordWaitingAsk, type WaitingAsk } from './waiting-ask';

const NOW = 1_750_000_000_000;
const CTX = { userId: 'u1', organizationId: null };

function ask(overrides: Partial<WaitingAsk> = {}): WaitingAsk {
  return {
    kiloSessionId: 'session-1',
    status: 'permission',
    isCloudAgent: true,
    scopeKey: buildOpaqueScopeKey(CTX),
    organizationId: null,
    userId: 'u1',
    recordedAt: NOW,
    statusUpdatedAt: null,
    boundPermissionId: 'perm_1',
    ...overrides,
  };
}

function snapshot(needsInput: number): Pick<GlanceableAgentsSnapshot, 'needsInput'> {
  // Pruning only reads the count; keep the fixture minimal and deterministic.
  return { needsInput };
}

beforeEach(() => {
  _resetActionNoticeForTests();
  _resetWaitingAskForTests();
  recordWaitingAsk(ask());
});

afterEach(() => {
  _resetActionNoticeForTests();
  _resetWaitingAskForTests();
});

describe('glanceable action notice', () => {
  it('starts idle', () => {
    expect(isActionApproving()).toBe(false);
    expect(getActionNotice()).toBeNull();
  });

  it('clears a prior failure notice when a retry starts approving', () => {
    setGlanceableActionNotice('Approval failed');
    expect(getActionNotice()).toBe('Approval failed');

    setGlanceableActionApproving(true);

    expect(isActionApproving()).toBe(true);
    expect(getActionNotice()).toBeNull();
  });

  it('preserves an active failure notice when approving is cleared', () => {
    setGlanceableActionApproving(true);
    setGlanceableActionApproving(false);
    expect(isActionApproving()).toBe(false);

    setGlanceableActionNotice('Approval failed');
    setGlanceableActionApproving(false);

    expect(isActionApproving()).toBe(false);
    expect(getActionNotice()).toBe('Approval failed');
  });

  it('clears approving and notice state when no work needs input', () => {
    setGlanceableActionApproving(true);
    pruneActionNotice(snapshot(0));
    expect(isActionApproving()).toBe(false);

    setGlanceableActionNotice('Approval failed');
    pruneActionNotice(snapshot(0));
    expect(getActionNotice()).toBeNull();
  });

  it('keeps state while work still needs input for the same ask', () => {
    setGlanceableActionApproving(true);
    pruneActionNotice(snapshot(1));
    expect(isActionApproving()).toBe(true);

    setGlanceableActionNotice('Approval failed');
    pruneActionNotice(snapshot(1));
    expect(getActionNotice()).toBe('Approval failed');
  });

  it('drops a notice when the recorded ask changes', () => {
    setGlanceableActionNotice('Approval failed');

    recordWaitingAsk(ask({ kiloSessionId: 'session-2' }));
    pruneActionNotice(snapshot(1));

    expect(getActionNotice()).toBeNull();
  });

  it('drops a notice when the ask identity time changes', () => {
    setGlanceableActionNotice('Approval failed');

    recordWaitingAsk(ask({ statusUpdatedAt: '2026-01-01T00:01:00.000Z' }));
    pruneActionNotice(snapshot(1));

    expect(getActionNotice()).toBeNull();
  });

  it('binds a failure notice recorded before the ask is recorded, then prunes on change', () => {
    _resetWaitingAskForTests();
    setGlanceableActionNotice('Approval failed');

    recordWaitingAsk(ask());
    pruneActionNotice(snapshot(1));
    expect(getActionNotice()).toBe('Approval failed');

    recordWaitingAsk(ask({ kiloSessionId: 'session-2' }));
    pruneActionNotice(snapshot(1));
    expect(getActionNotice()).toBeNull();
  });

  it('exposes widget feedback through the canonical store and its surface API', () => {
    setGlanceableActionFeedback('approving');
    expect(getGlanceableActionFeedback()).toBe('approving');
    expect(getSurfaceExtras().actionFeedback).toBe('approving');

    setSurfaceExtras({
      newestSessionTitle: 'Fix the flaky test',
      actionFeedback: 'couldNotApprove',
    });
    expect(getGlanceableActionFeedback()).toBe('couldNotApprove');
    expect(getSurfaceExtras()).toEqual({
      newestSessionTitle: 'Fix the flaky test',
      actionFeedback: 'couldNotApprove',
    });

    setSurfaceExtras({ newestSessionTitle: 'Fix the flaky test', actionFeedback: null });
    expect(getGlanceableActionFeedback()).toBeNull();
  });

  it.each(['approving', 'couldNotApprove'] as const)(
    'treats widget %s feedback for a different ask as idle on read',
    feedback => {
      setGlanceableActionFeedback(feedback);

      recordWaitingAsk(ask({ kiloSessionId: 'session-2' }));

      expect(getGlanceableActionFeedback()).toBeNull();
      expect(isActionApproving()).toBe(false);
      expect(getActionNotice()).toBeNull();
    }
  );

  it.each(['approving', 'couldNotApprove'] as const)(
    'binds widget %s feedback recorded before the ask is recorded, then prunes on change',
    feedback => {
      _resetWaitingAskForTests();
      setGlanceableActionFeedback(feedback);

      recordWaitingAsk(ask());
      pruneActionNotice(snapshot(1));
      expect(getGlanceableActionFeedback()).toBe(feedback);

      recordWaitingAsk(ask({ kiloSessionId: 'session-2' }));
      pruneActionNotice(snapshot(1));
      expect(getGlanceableActionFeedback()).toBeNull();
    }
  );

  it.each(['approving', 'couldNotApprove'] as const)(
    'clears widget %s feedback when no work needs input',
    feedback => {
      setGlanceableActionFeedback(feedback);

      pruneActionNotice(snapshot(0));

      expect(getGlanceableActionFeedback()).toBeNull();
      expect(isActionApproving()).toBe(false);
    }
  );
});
