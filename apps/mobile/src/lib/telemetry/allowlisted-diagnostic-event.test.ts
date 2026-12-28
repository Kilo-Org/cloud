import { describe, expect, it } from 'vitest';

import {
  isFixedMessageEvent,
  projectAllowlistedDiagnosticEvent,
} from '@/lib/telemetry/allowlisted-diagnostic-event';

const MESSAGE = 'Fixed diagnostic';
const OWNED_FIELDS = { extra: true } satisfies Readonly<Record<string, true>>;

describe('projectAllowlistedDiagnosticEvent', () => {
  it('keeps the shared and owned allowlists and rewrites the message and owned fields', () => {
    const event = {
      event_id: 'event-1',
      release: '1.0.16 (823)',
      message: MESSAGE,
      extra: { value: 'raw' },
      user: { id: 'user-1' },
      tags: { secret: 'tag-value' },
    };
    const rewritten = { extra: { value: 'validated' } };

    expect(
      projectAllowlistedDiagnosticEvent(event, {
        message: MESSAGE,
        additionalFields: OWNED_FIELDS,
        rewriteFields: fields => (fields.extra === undefined ? null : rewritten),
      })
    ).toEqual({
      event_id: 'event-1',
      release: '1.0.16 (823)',
      message: MESSAGE,
      extra: rewritten.extra,
    });
  });

  it('drops events with another message or a malformed owned payload', () => {
    const spec = { message: MESSAGE, additionalFields: OWNED_FIELDS, rewriteFields: () => null };

    expect(projectAllowlistedDiagnosticEvent({ message: 'Other' }, spec)).toBeNull();
    expect(projectAllowlistedDiagnosticEvent({ message: MESSAGE }, spec)).toBeNull();
  });

  it('matches only the fixed message without throwing on primitives', () => {
    expect(isFixedMessageEvent(null, MESSAGE)).toBe(false);
    expect(isFixedMessageEvent('text', MESSAGE)).toBe(false);
    expect(isFixedMessageEvent({ message: MESSAGE }, MESSAGE)).toBe(true);
  });
});
