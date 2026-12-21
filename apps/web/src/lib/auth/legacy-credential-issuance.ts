import { NextResponse } from 'next/server';

export function legacyCredentialIssuanceRefusal(): Response | undefined {
  if (process.env.RETIRE_LEGACY_DEVICE_ISSUANCE === 'on') {
    return retiredLegacyCredentialIssuanceResponse();
  }
  return undefined;
}

export function retiredLegacyCredentialIssuanceResponse(): Response {
  return NextResponse.json({ error: 'LEGACY_CREDENTIAL_ISSUANCE_RETIRED' }, { status: 410 });
}
