export type InvoiceStatusTone = 'success' | 'warning' | 'danger' | 'neutral';

export const INVOICE_STATUS_TONES: Readonly<Record<string, InvoiceStatusTone>> = {
  paid: 'success',
  open: 'warning',
  void: 'danger',
  uncollectible: 'danger',
  draft: 'neutral',
};

export function getInvoiceStatusTone(status: string | null | undefined): InvoiceStatusTone {
  if (!status) {
    return 'neutral';
  }
  const key = status.toLowerCase();
  return Object.hasOwn(INVOICE_STATUS_TONES, key)
    ? (INVOICE_STATUS_TONES[key] ?? 'neutral')
    : 'neutral';
}
