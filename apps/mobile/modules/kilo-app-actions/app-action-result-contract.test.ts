import { describe, expect, it } from 'vitest';

import {
  APP_ACTION_OUTCOMES,
  APP_ACTION_RESULT_FIELDS,
  appActionOutcome,
} from '../../src/lib/app-actions/app-action-contract';
import { readSource, sorted, swiftBlock } from './action-contract.test-helpers';

const bridge = readSource('ios/KiloAppActionBridge.swift');

describe('the app-action result contract', () => {
  it('maps results onto the canonical native outcomes', () => {
    expect(
      appActionOutcome({
        ok: true,
        action: 'StartAgent',
        sessionId: 'ses_1',
        message: '',
      })
    ).toBe('started');
    expect(appActionOutcome({ ok: true, action: 'OpenNeedsInput', message: '' })).toBe('completed');
    expect(
      appActionOutcome({
        ok: true,
        action: 'OpenSession',
        sessionId: 'ses_1',
        href: '/agents/ses_1',
        message: '',
      })
    ).toBe('completed');
    expect(
      appActionOutcome({
        ok: false,
        action: 'StartAgent',
        retryable: false,
        code: 'start-cancelled',
        message: '',
      })
    ).toBe('cancelled');
    expect(
      appActionOutcome({
        ok: false,
        action: 'OpenSession',
        retryable: false,
        code: 'cancelled',
        message: '',
      })
    ).toBe('cancelled');
    expect(
      appActionOutcome({
        ok: false,
        action: 'StartAgent',
        retryable: true,
        code: 'start-failed',
        message: '',
      })
    ).toBe('refused');
  });

  it('pins the Swift outcome cases to the exported native outcomes', () => {
    const body = swiftBlock(bridge, 'private enum Outcome:');
    const cases = [...body.matchAll(/\bcase\s+([A-Za-z]+)/g)].map(match => match[1] ?? '');
    expect(sorted(cases)).toEqual(sorted(APP_ACTION_OUTCOMES));
  });

  it('pins the Swift answer fields to the exported native result fields', () => {
    const body = swiftBlock(bridge, 'private struct Answer:');
    const fields = [...body.matchAll(/\blet\s+([A-Za-z]+)/g)].map(match => match[1] ?? '');
    const expected = Object.values(APP_ACTION_RESULT_FIELDS);
    expect(sorted(fields)).toEqual(sorted(expected));

    const decoded = [...bridge.matchAll(/object\.getProperty\("([^"]+)"\)/g)].map(
      match => match[1] ?? ''
    );
    expect(sorted(decoded)).toEqual(sorted(expected));
  });

  it('does not infer cancellation from legacy result fields', () => {
    expect(bridge).not.toContain('start-cancelled');
    expect(bridge).not.toMatch(/\bdecoded\.(ok|code)\b/);
  });
});
