import {
  GuidedClaimAnswerSchema,
  UtsGuidedProviderSchema,
  type GuidedClaimAnswer,
  type GuidedSsoAuthority,
  type UtsEnvironment,
  type UtsGuidedProvider,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import type { IdentityStore } from '../db/client';

export type GuidedCallbackObservation = {
  subject: string;
  issuer: string;
  email: string | null;
  workosOrganizationId: string | null;
  workosConnectionId: string | null;
};

type GuidedLaunch = {
  provider: UtsGuidedProvider;
  registration: string;
  workos_connection_id: string | null;
};

type GuidedSignInStore = {
  begin(
    intentId: string,
    provider: UtsGuidedProvider,
    registration: string,
    launchHash: Uint8Array,
    expiresAt: string,
    authority?: GuidedSsoAuthority
  ): Promise<{ workos_connection_id: string | null } | null>;
  launch(
    launchHash: Uint8Array,
    stateHash: Uint8Array,
    binderHash: Uint8Array
  ): Promise<GuidedLaunch | null>;
  takeCallback(
    provider: UtsGuidedProvider,
    registration: string,
    stateHash: Uint8Array,
    binderHash: Uint8Array
  ): Promise<string | null>;
  settle(intentId: string, observation: GuidedCallbackObservation | null): Promise<boolean>;
  claim(intentId: string): Promise<GuidedClaimAnswer>;
};

export function identityStoreGuidedSignIn(
  store: IdentityStore,
  environment: UtsEnvironment
): GuidedSignInStore {
  return {
    async begin(intentId, provider, registration, launchHash, expiresAt, authority) {
      const result = await store.maybeOne(
        {
          text: 'SELECT * FROM uts.begin_guided_provider_attempt($1, $2, $3, $4, $5, $6, $7, $8)',
          values: [
            environment,
            intentId,
            provider,
            registration,
            launchHash,
            expiresAt,
            authority?.app_organization_id ?? null,
            authority?.workos_organization_id ?? null,
          ],
        },
        z.object({ created: z.boolean(), workos_connection_id: z.string().nullable() })
      );
      return result?.created === true
        ? { workos_connection_id: result.workos_connection_id }
        : null;
    },
    async launch(launchHash, stateHash, binderHash) {
      return await store.maybeOne(
        {
          text: 'SELECT * FROM uts.launch_guided_provider_attempt($1, $2, $3, $4)',
          values: [environment, launchHash, stateHash, binderHash],
        },
        z.object({
          provider: UtsGuidedProviderSchema,
          registration: z.string(),
          workos_connection_id: z.string().nullable(),
        })
      );
    },
    async takeCallback(provider, registration, stateHash, binderHash) {
      const result = await store.maybeOne(
        {
          text: 'SELECT * FROM uts.take_guided_provider_callback($1, $2, $3, $4, $5)',
          values: [environment, provider, registration, stateHash, binderHash],
        },
        z.object({ intent_id: z.uuid() })
      );
      return result?.intent_id ?? null;
    },
    async settle(intentId, observation) {
      const result = await store.maybeOne(
        {
          text: 'SELECT * FROM uts.settle_guided_provider_callback($1, $2, $3, $4, $5, $6, $7)',
          values: [
            environment,
            intentId,
            observation?.subject ?? null,
            observation?.issuer ?? null,
            observation?.email ?? null,
            observation?.workosOrganizationId ?? null,
            observation?.workosConnectionId ?? null,
          ],
        },
        z.object({ settled: z.boolean() })
      );
      return result?.settled === true;
    },
    async claim(intentId) {
      const row = await store.maybeOne(
        {
          text: 'SELECT * FROM uts.claim_guided_provider_attempt($1, $2)',
          values: [environment, intentId],
        },
        z
          .object({
            status: z.enum(['verified', 'pending', 'denied']),
            observed_at: z.date().nullable(),
            workos_connection_id: z.string().nullable(),
            workos_organization_id: z.string().nullable(),
          })
          .loose()
      );
      if (row === null) throw new Error('A guided claim returned no result.');
      const { status, observed_at, workos_connection_id, workos_organization_id, ...result } = row;
      if (status !== 'verified') return { status };
      return GuidedClaimAnswerSchema.parse({
        status,
        ...result,
        observed_at: observed_at?.toISOString(),
        ...(workos_connection_id === null ? {} : { workos_connection_id }),
        ...(workos_organization_id === null ? {} : { workos_organization_id }),
      });
    },
  };
}

export type GuidedSignInAccess = <T>(work: (store: GuidedSignInStore) => Promise<T>) => Promise<T>;
