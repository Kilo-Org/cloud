import {
  CREDENTIAL_ISSUANCE_SOURCE,
  CREDENTIAL_ISSUANCE_STREAM,
  CREDENTIAL_ISSUANCE_TYPE,
  credentialIssuanceReceiptSchema,
  webCredentialIssuanceReceipt,
  type CredentialIssuanceProducer,
  type CredentialIssuanceScopeLookup,
} from '@kilocode/sts-contracts';
import { utsScopeEntry } from '@kilocode/uts-contracts';

export {
  CREDENTIAL_ISSUANCE_SOURCE,
  CREDENTIAL_ISSUANCE_STREAM,
  CREDENTIAL_ISSUANCE_TYPE,
  webCredentialIssuanceReceipt,
};

const isValidUtsScope: CredentialIssuanceScopeLookup = scope => utsScopeEntry(scope) !== null;
const ReceiptSchema = credentialIssuanceReceiptSchema(isValidUtsScope);

export function isCredentialIssuanceReceipt(
  event: unknown,
  producer: CredentialIssuanceProducer
): boolean {
  const receipt = ReceiptSchema.safeParse(event);
  return receipt.success && receipt.data.data.attributes.producer === producer;
}
