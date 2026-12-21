import type Stripe from 'stripe';

import {
  SERVICE_FEE_METADATA_TYPE,
  SERVICE_FEE_VERSION,
} from '@kilocode/web-shared/lib/service-fees/constants';

export function isServiceFeeMetadata(
  metadata: Stripe.Metadata | Stripe.MetadataParam | null | undefined
): boolean {
  return (
    metadata?.type === SERVICE_FEE_METADATA_TYPE &&
    metadata.serviceFeeVersion === SERVICE_FEE_VERSION
  );
}

export function isServiceFeeInvoiceLine(line: Stripe.InvoiceLineItem): boolean {
  return isServiceFeeMetadata(line.metadata);
}
