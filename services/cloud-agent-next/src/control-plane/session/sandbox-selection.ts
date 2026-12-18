import { byocOwnerSchema } from '../../byoc/owner.js';
import { z } from 'zod';
import { egressPolicySchema } from '@kilocode/worker-utils/egress-allowlist';
import { egressRequestSupported } from '@kilocode/worker-utils/sandbox-provider-capabilities';
import { PROVIDER_DESCRIPTORS } from '../../shared/sandbox-provider.js';
import { agentSandboxProviderSchema } from '../../types.js';
import { sandboxProviderConfigurationSchema } from '../../sandbox-control/provider.js';
import { sandboxBillingInputEnvelopeSchema } from '../../container-usage-context.js';
import { credentialContainmentSchema } from '../../sandbox-control/credential-containment.js';
import { sandboxKindSchema } from '../../sandbox-placement.js';
import { environmentReferenceSchema } from '../../environment-build/reference.js';
import {
  controlPlaneCredentialSourceSchema,
  controlPlaneRouteSpecSchema,
} from '../../shared/control-plane-protocol.js';

/**
 * DO-only sandbox selection (H1). The Worker owns selection (H2) and carries the
 * chosen provider/allocation/billing/containment into `prepare`; the Sandbox DO
 * applies it to its provider pin while the allocation is `stopped`. Same private
 * boundary as the credential source: it never reaches the wrapper.
 */
export const controlPlaneSandboxSelectionSchema = egressPolicySchema
  .safeExtend({
    // The replay flag is the server-side marker that standard forge hosts are
    // omitted; it is valid only with audited allowlist mode and no caller hosts.
    provider: agentSandboxProviderSchema,
    allocationName: z.string().min(1).max(256).optional(),
    configuration: sandboxProviderConfigurationSchema.optional(),
    billing: sandboxBillingInputEnvelopeSchema.optional(),
    containment: credentialContainmentSchema.optional(),
    /** The stored kind of a placed (`sbx-`) key; absent for a legacy prefixed key. */
    sandboxKind: sandboxKindSchema.optional(),
    /**
     * Code Review Eval replay omits the standard forge hosts from the compiled
     * allowlist. Only that mode may combine a `code-review` sandbox kind with
     * an egress policy.
     */
    includeStandardGitDomains: z.boolean().optional(),
    byoc: z.object({ credentialId: z.uuid() }).and(byocOwnerSchema).optional(),
  })
  .strict()
  .refine(
    selection =>
      selection.includeStandardGitDomains !== false ||
      (selection.sandboxKind === 'code-review' &&
        selection.egressMode === 'allowlist' &&
        selection.egressAudit === true &&
        (selection.egressAllowlist ?? []).length === 0),
    'Code-review replay requires audited allowlist mode with a server-derived host set'
  )
  .refine(
    selection =>
      (selection.egressMode !== 'allowlist' && selection.egressAudit !== true) ||
      (egressRequestSupported(selection.provider, selection) &&
        (selection.sandboxKind === undefined ||
          selection.sandboxKind === 'isolated' ||
          (selection.sandboxKind === 'code-review' &&
            selection.includeStandardGitDomains === false))),
    'Egress policy requires an isolated sandbox whose provider enforces it'
  )
  .refine(
    input =>
      input.byoc === undefined || PROVIDER_DESCRIPTORS[input.provider].requiresCustomerCredential,
    'BYOC credentials require a customer-credential provider'
  )
  .refine(
    input =>
      !PROVIDER_DESCRIPTORS[input.provider].requiresCustomerCredential || input.byoc !== undefined,
    'The provider requires BYOC credentials'
  );

export type ControlPlaneSandboxSelection = z.infer<typeof controlPlaneSandboxSelectionSchema>;

/**
 * Extended `prepare` input. Kept out of `shared/control-plane-protocol.ts` so the
 * shared protocol stays free of Cloudflare-worker-only imports (the wrapper
 * typechecks `src/shared/**` without the generated worker globals).
 */
export const controlPlanePrepareInputWithSelectionSchema = z
  .object({
    spec: controlPlaneRouteSpecSchema,
    credentials: controlPlaneCredentialSourceSchema,
    sandboxSelection: controlPlaneSandboxSelectionSchema.optional(),
    /** The admitted repository environment; DO-private like `credentials`. */
    environment: environmentReferenceSchema.optional(),
    profileId: z.uuid().optional(),
    /**
     * The newest workspace stop this session observed. A prepare that names an
     * older epoch than the Sandbox's current one is stale work and must not
     * revive the workspace.
     */
    stopEpoch: z.number().int().nonnegative().optional(),
    /** When the oldest queued message was created; new intent after a Stop. */
    intentAt: z.number().int().nonnegative().optional(),
  })
  .strict();

export type ControlPlanePrepareInputWithSelection = z.infer<
  typeof controlPlanePrepareInputWithSelectionSchema
>;
