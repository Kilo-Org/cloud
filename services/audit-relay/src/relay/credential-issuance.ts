import {
  CREDENTIAL_ISSUANCE_SOURCE,
  CREDENTIAL_ISSUANCE_STREAM,
  CREDENTIAL_ISSUANCE_TYPE,
  credentialIssuanceReceiptSchema,
  webCredentialIssuanceReceipt,
} from '@kilocode/sts-contracts';
import { utsScopeEntry } from '@kilocode/uts-contracts';

export {
  CREDENTIAL_ISSUANCE_SOURCE,
  CREDENTIAL_ISSUANCE_STREAM,
  CREDENTIAL_ISSUANCE_TYPE,
  webCredentialIssuanceReceipt,
};

const ReceiptSchema = credentialIssuanceReceiptSchema({
  isKnownScope: scope => utsScopeEntry(scope) !== null,
});

export function isCredentialIssuanceReceipt(event: unknown, producer: 'web' | 'uts'): boolean {
  const receipt = ReceiptSchema.safeParse(event);
  return receipt.success && receipt.data.data.attributes.producer === producer;
}
