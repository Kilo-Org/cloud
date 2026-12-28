import { describe, expect, it } from 'vitest';

import {
  organizationSetupProgress,
  shouldShowOrganizationSetupRow,
} from './organization-onboarding';

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const HOUR_MS = 60 * 60 * 1000;
const STEP_KEYS = ['source-control', 'code-reviewer', 'invite-team'] as const;

describe('organizationSetupProgress', () => {
  it('maps each checklist step onto the canonical order and status', () => {
    const progress = organizationSetupProgress({
      steps: [
        { key: 'invite-team', done: true },
        { key: 'source-control', done: false },
        { key: 'code-reviewer', done: true },
      ],
    });

    expect(progress.steps).toEqual([
      { key: 'source-control', done: false },
      { key: 'code-reviewer', done: true },
      { key: 'invite-team', done: true },
    ]);
    expect(progress.completedCount).toBe(2);
    expect(progress.totalCount).toBe(3);
    expect(progress.isComplete).toBe(false);
  });

  it('treats missing steps as incomplete and reports completion only when all three are done', () => {
    const partial = organizationSetupProgress({
      steps: [{ key: 'source-control', done: true }],
    });
    expect(partial.steps.map(step => [step.key, step.done])).toEqual([
      ['source-control', true],
      ['code-reviewer', false],
      ['invite-team', false],
    ]);
    expect(partial.isComplete).toBe(false);

    const complete = organizationSetupProgress({
      steps: STEP_KEYS.map(key => ({ key, done: true })),
    });
    expect(complete.completedCount).toBe(3);
    expect(complete.isComplete).toBe(true);
  });
});

describe('shouldShowOrganizationSetupRow', () => {
  it('shows for billing-role members of a recently created organization', () => {
    const createdAt = new Date(NOW - HOUR_MS).toISOString();
    for (const role of ['owner', 'admin', 'billing_manager'] as const) {
      expect(shouldShowOrganizationSetupRow({ role, createdAt, nowMs: NOW })).toBe(true);
    }
  });

  it('hides for non-billing members, invalid dates, and organizations older than six hours', () => {
    const recent = new Date(NOW - HOUR_MS).toISOString();
    expect(shouldShowOrganizationSetupRow({ role: 'member', createdAt: recent, nowMs: NOW })).toBe(
      false
    );
    expect(shouldShowOrganizationSetupRow({ role: undefined, createdAt: recent, nowMs: NOW })).toBe(
      false
    );
    expect(
      shouldShowOrganizationSetupRow({
        role: 'owner',
        createdAt: new Date(NOW - 6 * HOUR_MS).toISOString(),
        nowMs: NOW,
      })
    ).toBe(true);
    expect(
      shouldShowOrganizationSetupRow({
        role: 'owner',
        createdAt: new Date(NOW - 6 * HOUR_MS - 1).toISOString(),
        nowMs: NOW,
      })
    ).toBe(false);
    expect(
      shouldShowOrganizationSetupRow({
        role: 'owner',
        createdAt: 'not-a-timestamp',
        nowMs: NOW,
      })
    ).toBe(false);
    expect(shouldShowOrganizationSetupRow({ role: 'owner', createdAt: null, nowMs: NOW })).toBe(
      false
    );
  });
});
