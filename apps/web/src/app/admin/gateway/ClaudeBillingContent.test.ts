import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseHTML } from 'linkedom';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import {
  ScopeSummary,
  adminUserPath,
  classifyUnlinkError,
  unlinkActionLabel,
} from './ClaudeBillingContent';

const originalReact = Object.getOwnPropertyDescriptor(globalThis, 'React');
beforeAll(() => {
  Object.defineProperty(globalThis, 'React', { configurable: true, writable: true, value: React });
});
afterAll(() => {
  if (originalReact) Object.defineProperty(globalThis, 'React', originalReact);
  else Reflect.deleteProperty(globalThis, 'React');
});

describe('ClaudeBillingContent helpers', () => {
  it('shows the idle action label when there is no error and Retry unlink only on retryable errors', () => {
    const idle = classifyUnlinkError(null);
    expect(idle).toEqual({ kind: 'none' });
    expect(unlinkActionLabel(false, idle, 'Unlink from Anthropic & Kilo')).toBe(
      'Unlink from Anthropic & Kilo'
    );
    expect(unlinkActionLabel(false, idle, 'Unlink at Anthropic')).toBe('Unlink at Anthropic');
    expect(unlinkActionLabel(true, idle, 'Unlink at Anthropic')).toBe('Unlinking…');

    const serviceUnavailable = classifyUnlinkError({
      message: 'Anthropic did not confirm the unlink. Try again.',
      data: { code: 'SERVICE_UNAVAILABLE' },
    });
    expect(serviceUnavailable.kind).toBe('retryable_unchanged');
    if (serviceUnavailable.kind === 'retryable_unchanged') {
      expect(serviceUnavailable.message).toContain('Local data was not changed');
    }
    expect(unlinkActionLabel(false, serviceUnavailable, 'Unlink from Anthropic & Kilo')).toBe(
      'Retry unlink'
    );

    const droppedConnection = classifyUnlinkError({ message: 'Failed to fetch' });
    expect(droppedConnection.kind).toBe('retryable_unknown');
    if (droppedConnection.kind === 'retryable_unknown') {
      expect(droppedConnection.message).toContain('outcome is unknown');
      expect(droppedConnection.message).not.toContain('Local data was not changed');
    }
    expect(unlinkActionLabel(false, droppedConnection, 'Unlink from Anthropic & Kilo')).toBe(
      'Retry unlink'
    );

    const internalError = classifyUnlinkError({
      message: 'Internal error',
      data: { code: 'INTERNAL_SERVER_ERROR' },
    });
    expect(internalError.kind).toBe('retryable_unknown');
    expect(unlinkActionLabel(false, internalError, 'Unlink from Anthropic & Kilo')).toBe(
      'Retry unlink'
    );

    const nonRetryable = classifyUnlinkError({
      message: 'Anthropic refused the unlink request.',
      data: { code: 'PRECONDITION_FAILED' },
    });
    expect(nonRetryable).toEqual({
      kind: 'non_retryable',
      message: 'Anthropic refused the unlink request.',
    });
    expect(unlinkActionLabel(false, nonRetryable, 'Unlink from Anthropic & Kilo')).toBe(
      'Unlink from Anthropic & Kilo'
    );
  });

  it('percent-encodes legacy slash-containing user IDs in admin user links', () => {
    const legacyUserId = 'oauth/google:100000000000000000004';
    expect(adminUserPath(legacyUserId)).toBe('/admin/users/oauth%2Fgoogle%3A100000000000000000004');

    const html = renderToStaticMarkup(
      React.createElement(ScopeSummary, {
        scope: { kind: 'personal', kiloUserId: legacyUserId, email: 'legacy@example.com' },
      })
    );
    const link = parseHTML(html).document.querySelector('a');
    expect(link?.getAttribute('href')).toBe('/admin/users/oauth%2Fgoogle%3A100000000000000000004');
  });
});
