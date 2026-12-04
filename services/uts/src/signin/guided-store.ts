import {
  GuidedClaimAnswerSchema,
  UtsGuidedProviderSchema,
  type GuidedClaimAnswer,
  type GuidedResumePrepareRequest,
  type GuidedImportBinding,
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
    authority?: GuidedSsoAuthority,
    flowId?: string,
    importBinding?: GuidedImportBinding
  ): Promise<{ workos_connection_id: string | null } | null>;
  launch(
    launchHash: Uint8Array,
    stateHash: Uint8Array,
    binderHash: Uint8Array,
    flowId?: string,
    flowBinderHash?: Uint8Array
  ): Promise<GuidedLaunch | null>;
  takeCallback(
    provider: UtsGuidedProvider,
    registration: string,
    stateHash: Uint8Array,
    binderHash: Uint8Array
  ): Promise<{ intent_id: string; flow_id: string | null } | null>;
  settle(
    intentId: string,
    observation: GuidedCallbackObservation | null,
    completionHash: Uint8Array
  ): Promise<boolean>;
  claim(intentId: string, completionHash: Uint8Array): Promise<GuidedClaimAnswer>;
  saveContinuation(flowId: string, binderHash: Uint8Array, returnTo: string): Promise<void>;
  prepareResume(
    input: Omit<GuidedResumePrepareRequest, 'resume_token'>,
    resumeHash: Uint8Array
  ): Promise<boolean>;
  takeContinuation(
    flowId: string,
    intentId: string,
    binderHash: Uint8Array,
    resumeHash: Uint8Array
  ): Promise<string | null>;
  /** The live continuation's return path, read only after the Web app prepared its resume. */
  readContinuationReturn(flowId: string): Promise<string | null>;
};

export function identityStoreGuidedSignIn(
  store: IdentityStore,
  environment: UtsEnvironment
): GuidedSignInStore {
  return {
    async begin(
      intentId,
      provider,
      registration,
      launchHash,
      expiresAt,
      authority,
      flowId,
      binding
    ) {
      const result = await store.maybeOne(
        {
          text: binding
            ? 'SELECT * FROM uts.begin_bound_guided_provider_attempt($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)'
            : 'SELECT * FROM uts.begin_guided_provider_attempt($1, $2, $3, $4, $5, $6, $7, $8, $9)',
          values: [
            environment,
            intentId,
            provider,
            registration,
            launchHash,
            expiresAt,
            authority?.app_organization_id ?? null,
            authority?.workos_organization_id ?? null,
            flowId ?? null,
            ...(binding
              ? [binding.app_user_id, binding.web_flow_id, binding.legacy_provider_subject]
              : []),
          ],
        },
        z.object({ created: z.boolean(), workos_connection_id: z.string().nullable() })
      );
      return result?.created === true
        ? { workos_connection_id: result.workos_connection_id }
        : null;
    },
    async launch(launchHash, stateHash, binderHash, flowId, flowBinderHash) {
      return await store.maybeOne(
        {
          text: 'SELECT * FROM uts.launch_guided_provider_attempt($1, $2, $3, $4, $5, $6)',
          values: [
            environment,
            launchHash,
            stateHash,
            binderHash,
            flowId ?? null,
            flowBinderHash ?? null,
          ],
        },
        z.object({
          provider: UtsGuidedProviderSchema,
          registration: z.string(),
          workos_connection_id: z.string().nullable(),
        })
      );
    },
    async takeCallback(provider, registration, stateHash, binderHash) {
      return await store.maybeOne(
        {
          text: 'SELECT * FROM uts.take_guided_provider_callback($1, $2, $3, $4, $5)',
          values: [environment, provider, registration, stateHash, binderHash],
        },
        z.object({ intent_id: z.uuid(), flow_id: z.uuid().nullable() })
      );
    },
    async settle(intentId, observation, completionHash) {
      const result = await store.maybeOne(
        {
          text: 'SELECT * FROM uts.settle_guided_provider_callback($1, $2, $3, $4, $5, $6, $7, $8)',
          values: [
            environment,
            intentId,
            observation?.subject ?? null,
            observation?.issuer ?? null,
            observation?.email ?? null,
            observation?.workosOrganizationId ?? null,
            observation?.workosConnectionId ?? null,
            completionHash,
          ],
        },
        z.object({ settled: z.boolean() })
      );
      return result?.settled === true;
    },
    async claim(intentId, completionHash) {
      const row = await store.maybeOne(
        {
          text: 'SELECT * FROM uts.claim_guided_provider_attempt($1, $2, $3)',
          values: [environment, intentId, completionHash],
        },
        z
          .object({
            status: z.enum(['verified', 'pending', 'denied', 'invalid_receipt']),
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
    async saveContinuation(flowId, binderHash, returnTo) {
      await store.maybeOne(
        {
          text: 'SELECT uts.save_guided_signin_continuation($1, $2, $3, $4)',
          values: [environment, flowId, binderHash, returnTo],
        },
        z.object({})
      );
    },
    async prepareResume(input, resumeHash) {
      const result = await store.maybeOne(
        {
          text: 'SELECT * FROM uts.prepare_guided_signin_resume($1, $2, $3, $4, $5, $6)',
          values: [
            environment,
            input.flow_id,
            input.intent_id,
            input.app_user_id,
            resumeHash,
            input.kind,
          ],
        },
        z.object({ prepared: z.boolean() })
      );
      return result?.prepared === true;
    },
    async takeContinuation(flowId, intentId, binderHash, resumeHash) {
      const row = await store.maybeOne(
        {
          text: 'SELECT * FROM uts.take_guided_signin_continuation($1, $2, $3, $4, $5)',
          values: [environment, flowId, intentId, binderHash, resumeHash],
        },
        z.object({ return_to: z.string() })
      );
      return row?.return_to ?? null;
    },
    async readContinuationReturn(flowId) {
      const row = await store.maybeOne(
        {
          text: 'SELECT * FROM uts.read_guided_signin_return($1, $2)',
          values: [environment, flowId],
        },
        z.object({ return_to: z.string() })
      );
      return row?.return_to ?? null;
    },
  };
}

export type GuidedSignInAccess = <T>(work: (store: GuidedSignInStore) => Promise<T>) => Promise<T>;
