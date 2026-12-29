import { NextResponse } from 'next/server';
import { AUTH_REFUSAL_CODES } from './refusal-codes';

export function retiredLegacyCredentialIssuanceResponse(): Response {
  return NextResponse.json(
    { error: AUTH_REFUSAL_CODES.legacyCredentialIssuanceRetired },
    { status: 410 }
  );
}
