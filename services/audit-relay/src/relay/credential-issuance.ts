import {
  CREDENTIAL_ISSUANCE_SOURCE,
  CREDENTIAL_ISSUANCE_STREAM,
  CREDENTIAL_ISSUANCE_TYPE,
  isCredentialIssuanceReceipt as isCanonicalCredentialIssuanceReceipt,
  webCredentialIssuanceReceipt,
} from '@kilocode/sts-contracts';
import { utsScopeEntry } from '@kilocode/uts-contracts';

export {
  CREDENTIAL_ISSUANCE_SOURCE,
  CREDENTIAL_ISSUANCE_STREAM,
  CREDENTIAL_ISSUANCE_TYPE,
  webCredentialIssuanceReceipt,
};

export function isCredentialIssuanceReceipt(event: unknown, producer: 'web' | 'uts'): boolean {
  return isCanonicalCredentialIssuanceReceipt(
    event,
    producer,
    scope => utsScopeEntry(scope) !== null
  );
}
