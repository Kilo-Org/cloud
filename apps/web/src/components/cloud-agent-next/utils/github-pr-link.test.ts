import { describe, test, expect } from '@jest/globals';
import { associatedPrSchema } from '@kilocode/app-shared/cloud-agent';
import { normalizePrBadgeState, prAccentColor, truncatePrTitle } from './github-pr-link';

function parseWirePrState(state: string): string {
  return associatedPrSchema.parse({
    url: 'https://github.com/Kilo-Org/cloud/pull/1',
    number: 1,
    state,
    title: null,
    headSha: null,
    observations: null,
    lastSyncedAt: '2026-10-19T21:00:00.000Z',
    reviewDecision: null,
    reviewDecisionPending: false,
    platform: 'github',
    baseRef: null,
    stackNumber: null,
    stackPosition: null,
    stackSize: null,
  }).state;
}

describe('normalizePrBadgeState', () => {
  test('merged stays merged', () => {
    expect(normalizePrBadgeState('merged')).toBe('merged');
  });
  test('open stays open', () => {
    expect(normalizePrBadgeState('open')).toBe('open');
  });
  test('closed stays closed', () => {
    expect(normalizePrBadgeState('closed')).toBe('closed');
  });
  test('draft stays draft', () => {
    expect(normalizePrBadgeState('draft')).toBe('draft');
  });
  test('unknown state collapses to open', () => {
    expect(normalizePrBadgeState('unknown')).toBe('open');
  });
  test('unrecognized state collapses to closed', () => {
    expect(normalizePrBadgeState('weird-state')).toBe('closed');
  });
  test('legacy unrecognized state collapses to closed', () => {
    expect(normalizePrBadgeState('reopened')).toBe('closed');
  });
  test('wire-normalized legacy state renders closed, not a pending open link', () => {
    expect(normalizePrBadgeState(parseWirePrState('reopened'))).toBe('closed');
  });
  test('wire-parsed pending-link unknown state renders open', () => {
    expect(normalizePrBadgeState(parseWirePrState('unknown'))).toBe('open');
  });
});

describe('prAccentColor', () => {
  test('merged returns Agent Manager violet', () => {
    expect(prAccentColor('merged', null)).toBe('var(--color-violet-400)');
  });
  test('closed returns red', () => {
    expect(prAccentColor('closed', null)).toBe('var(--color-red-400)');
  });
  test('draft returns zinc', () => {
    expect(prAccentColor('draft', null)).toBe('var(--color-zinc-400)');
  });
  test('open with no review decision returns emerald', () => {
    expect(prAccentColor('open', null)).toBe('var(--color-emerald-400)');
  });
  test('open approved returns emerald', () => {
    expect(prAccentColor('open', 'approved')).toBe('var(--color-emerald-400)');
  });
  test('open changes_requested returns amber', () => {
    expect(prAccentColor('open', 'changes_requested')).toBe('var(--color-amber-400)');
  });
  test('open review_required returns emerald without pending check data', () => {
    expect(prAccentColor('open', 'review_required')).toBe('var(--color-emerald-400)');
  });
});

describe('truncatePrTitle', () => {
  test('returns empty for null', () => {
    expect(truncatePrTitle(null)).toBe('');
  });

  test('returns untruncated when within limit', () => {
    expect(truncatePrTitle('short title')).toBe('short title');
  });

  test('truncates with ellipsis when too long', () => {
    const long = 'a'.repeat(100);
    const out = truncatePrTitle(long, 20);
    expect(out.length).toBe(20);
    expect(out.endsWith('…')).toBe(true);
  });
});
