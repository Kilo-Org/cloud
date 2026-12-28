import { NextResponse } from 'next/server';
import { AUTH_REFUSAL_CODES } from './refusal-codes';

export function legacyCredentialIssuanceRefusal(): Response | undefined {
  if (process.env.RETIRE_LEGACY_DEVICE_ISSUANCE === 'on') {
    return retiredLegacyCredentialIssuanceResponse();
  }
  return undefined;
}

export function retiredLegacyCredentialIssuanceResponse(): Response {
  return NextResponse.json(
    { error: AUTH_REFUSAL_CODES.legacyCredentialIssuanceRetired },
    { status: 410 }
  );
}
