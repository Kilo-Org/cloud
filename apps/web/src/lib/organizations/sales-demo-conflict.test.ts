import {
  ALREADY_OWNS_DEMO,
  formatAlreadyOwnsDemoMessage,
  parseAlreadyOwnsDemoMessage,
} from './sales-demo-conflict';

describe('sales-demo conflict codec', () => {
  it('formats the colon-delimited wire format', () => {
    expect(
      formatAlreadyOwnsDemoMessage({
        organizationId: 'org-123',
        organizationName: 'Kilo Enterprise Demo',
      })
    ).toBe(`${ALREADY_OWNS_DEMO}:org-123:Kilo Enterprise Demo`);
    expect(
      formatAlreadyOwnsDemoMessage({
        organizationId: 'org-123',
        organizationName: 'Kilo Enterprise Demo',
      })
    ).toBe('ALREADY_OWNS_DEMO:org-123:Kilo Enterprise Demo');
  });

  it('round-trips organization names containing colons', () => {
    const payload = { organizationId: 'org-123', organizationName: 'Kilo: Demo: EU' };
    expect(parseAlreadyOwnsDemoMessage(formatAlreadyOwnsDemoMessage(payload))).toEqual(payload);
  });

  it('returns null for non-matching or malformed messages', () => {
    expect(parseAlreadyOwnsDemoMessage('Some other conflict')).toBeNull();
    expect(parseAlreadyOwnsDemoMessage('ALREADY_OWNS_DEMO')).toBeNull();
    expect(parseAlreadyOwnsDemoMessage('ALREADY_OWNS_DEMO:org-123')).toBeNull();
  });
});
