import {
  admitsSsoPolicy,
  type EffectiveOrganizationSsoPolicy,
  type SsoProof,
} from '@kilocode/app-shared/organizations/sso-policy';
import { resolveEffectiveOrganizationSsoPolicy } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { NextResponse } from 'next/server';

const refusal = (error: string, status: number) =>
  NextResponse.json({ error }, { status, headers: { 'cache-control': 'no-store' } });

export async function enforceOrganizationSsoPolicy(args: {
  organizationId: string;
  proof: SsoProof;
  deniedError: string;
  onPolicyError?: (error: unknown) => void;
  /** Override policy resolution; the default reads the live primary policy. */
  resolvePolicy?: (organizationId: string) => Promise<EffectiveOrganizationSsoPolicy>;
}): Promise<NextResponse<{ error: string }> | null> {
  let policy: EffectiveOrganizationSsoPolicy;
  try {
    const resolvePolicy = args.resolvePolicy ?? resolveEffectiveOrganizationSsoPolicy;
    policy = await resolvePolicy(args.organizationId.toLowerCase());
  } catch (error) {
    args.onPolicyError?.(error);
    return refusal('Organization SSO policy is unavailable', 503);
  }
  return admitsSsoPolicy(policy, args.proof) ? null : refusal(args.deniedError, 403);
}
