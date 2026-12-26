import { describe, expect, it } from 'vitest';

import { INVOICE_STATUS_TONES, getInvoiceStatusTone } from './invoice-status';

describe('getInvoiceStatusTone', () => {
  it.each([
    { status: 'paid', expected: 'success' },
    { status: 'open', expected: 'warning' },
    { status: 'void', expected: 'danger' },
    { status: 'uncollectible', expected: 'danger' },
    { status: 'draft', expected: 'neutral' },
  ] as const)('maps $status to $expected', ({ status, expected }) => {
    expect(getInvoiceStatusTone(status)).toBe(expected);
    expect(INVOICE_STATUS_TONES[status]).toBe(expected);
  });

  it('normalizes status casing', () => {
    expect(getInvoiceStatusTone('PAID')).toBe('success');
    expect(getInvoiceStatusTone('Open')).toBe('warning');
    expect(getInvoiceStatusTone('VOID')).toBe('danger');
    expect(getInvoiceStatusTone('Uncollectible')).toBe('danger');
  });

  it.each(['', 'unknown', null, undefined, '__proto__', 'constructor', 'toString'])(
    'maps %s to neutral',
    status => {
      expect(getInvoiceStatusTone(status)).toBe('neutral');
    }
  );
});
