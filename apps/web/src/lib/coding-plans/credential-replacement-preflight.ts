import 'server-only';

import { and, eq, inArray, ne } from 'drizzle-orm';

import type { CodingPlanCredentialStatus } from '@kilocode/db/schema-types';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { codingPlanCredentialFingerprint } from '@/lib/coding-plans/credential-fingerprint';
import {
  getCodingPlanValidationResult,
  type CodingPlanCredentialValidationInput,
  type CodingPlanCredentialValidationResult,
  validateCodingPlanCredential,
} from '@/lib/coding-plans/inventory-validation';
import { getCodingPlanPrice, isCodingPlanId } from '@/lib/coding-plans/pricing';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { coding_plan_key_inventory } from '@kilocode/db/schema';

export type InventoryCredentialValidator = (
  input: CodingPlanCredentialValidationInput
) => Promise<CodingPlanCredentialValidationResult | boolean>;

export type CredentialReplacementPreflight = {
  credential: {
    planId: string;
    providerId: string;
    upstreamPlanId: string;
    upstreamUsageId: string | null;
    credentialFingerprint: string;
  };
  normalizedApiKey: string;
  replacementFingerprint: string;
  nextUpstreamUsageId: string | null;
};

type CredentialReplacementPreflightInput = {
  inventoryKeyId: string;
  apiKey: string;
  allowedStatuses: readonly CodingPlanCredentialStatus[];
  error: (message: string) => Error;
  validateCredential?: InventoryCredentialValidator;
};

export async function prepareCredentialReplacement(
  input: CredentialReplacementPreflightInput
): Promise<CredentialReplacementPreflight> {
  const { inventoryKeyId, apiKey, allowedStatuses, error } = input;
  const fingerprintKey = await readServerSecret('BYOK_ENCRYPTION_KEY');
  if (!fingerprintKey) {
    throw error('BYOK encryption is not configured');
  }

  const [credential] = await db
    .select({
      planId: coding_plan_key_inventory.plan_id,
      providerId: coding_plan_key_inventory.provider_id,
      upstreamPlanId: coding_plan_key_inventory.upstream_plan_id,
      upstreamUsageId: coding_plan_key_inventory.upstream_usage_id,
      credentialFingerprint: coding_plan_key_inventory.credential_fingerprint,
    })
    .from(coding_plan_key_inventory)
    .where(
      and(
        eq(coding_plan_key_inventory.id, inventoryKeyId),
        inArray(coding_plan_key_inventory.status, [...allowedStatuses])
      )
    )
    .limit(1);
  if (!credential) {
    throw error('Credential is not eligible for replacement.');
  }
  if (!isCodingPlanId(credential.planId)) {
    throw error('Credential has an unsupported Coding Plan ID.');
  }
  const plan = getCodingPlanPrice(credential.planId);
  if (!plan || plan.providerId !== credential.providerId) {
    throw error('Credential has an unsupported Coding Plan provider.');
  }
  const normalizedApiKey = apiKey.trim();
  if (!normalizedApiKey) {
    throw error(`A replacement ${plan.providerName} API key is required.`);
  }
  const replacementFingerprint = codingPlanCredentialFingerprint(fingerprintKey, normalizedApiKey);
  if (replacementFingerprint === credential.credentialFingerprint) {
    throw error(
      `Replacement ${plan.providerName} credential must be different from the current credential.`
    );
  }

  const [duplicateCredential] = await db
    .select({ id: coding_plan_key_inventory.id })
    .from(coding_plan_key_inventory)
    .where(
      and(
        eq(coding_plan_key_inventory.credential_fingerprint, replacementFingerprint),
        ne(coding_plan_key_inventory.id, inventoryKeyId)
      )
    )
    .limit(1);
  if (duplicateCredential) {
    throw error(`Replacement ${plan.providerName} credential is already present in inventory.`);
  }

  const validateCredential = input.validateCredential ?? validateCodingPlanCredential;
  const validationResult = getCodingPlanValidationResult(
    await validateCredential({
      apiKey: normalizedApiKey,
      planId: credential.planId,
      providerId: credential.providerId,
      upstreamPlanId: credential.upstreamPlanId,
    })
  );
  if (
    !validationResult.valid ||
    (plan.providerId === 'byteplus-coding' && !validationResult.upstreamUsageId)
  ) {
    throw error(
      `Replacement ${plan.providerName} credential failed validation. Confirm plan access and supported model behavior, then try again.`
    );
  }

  const nextUpstreamUsageId =
    plan.providerId === 'byteplus-coding'
      ? (validationResult.upstreamUsageId ?? null)
      : credential.upstreamUsageId;

  return {
    credential,
    normalizedApiKey,
    replacementFingerprint,
    nextUpstreamUsageId,
  };
}
