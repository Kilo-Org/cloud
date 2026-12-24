import { z } from 'zod';
import { CURRENT_CAPABILITY_PREFIX } from '@kilocode/worker-utils/scm-capability-contract';
import type { AgentSandboxProvider, Env } from '../types.js';
import { parseControlPlaneCredential } from './managed-credential.js';
import { grantScmEntries, selectScmEntry } from './session-credential-members.js';
import { refreshScmCapability, repositorySchema, scmSchema } from './session-credentials.js';

/**
 * A grant that reaches its repositories only through contained capabilities and needs no chat.
 * The workspace grant and the environment build grant share these fields and rules.
 */
export const containedScmGrantFields = {
  containmentEnabled: z.literal(true),
  outboundContainerId: z.string().min(1),
  preparedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().positive(),
  repository: repositorySchema,
  scm: scmSchema,
};

/** An additional repository always has a contained capability, so it is never plain git. */
export const containedScmAdditionalRepositorySchema = z
  .object({
    repository: repositorySchema.refine(repository => repository.type !== 'git'),
    scm: scmSchema,
  })
  .strict();

type ContainedScmGrant = {
  sandboxId: string;
  userId: string;
  orgId?: string;
  provider: AgentSandboxProvider;
  outboundContainerId: string;
  preparedAt: number;
  expiresAt: number;
  repository: z.infer<typeof repositorySchema>;
  scm: z.infer<typeof scmSchema>;
  additionalRepositories?: z.infer<typeof containedScmAdditionalRepositorySchema>[];
};

/**
 * Adds `message` once per repository entry that is not a current contained capability behind an
 * alias of this sandbox and purpose.
 */
export function addContainedScmEntryIssues(
  grant: ContainedScmGrant,
  ctx: z.RefinementCtx,
  message: string
): void {
  for (const entry of grantScmEntries(grant)) {
    const alias = entry.scm.alias ? parseControlPlaneCredential(entry.scm.alias) : null;
    if (
      entry.repository.type !== entry.scm.purpose ||
      entry.scm.nativeToken !== undefined ||
      !entry.scm.capability ||
      !entry.scm.capability.credential.startsWith(CURRENT_CAPABILITY_PREFIX[entry.scm.purpose]) ||
      entry.scm.capability.outboundContainerId !== grant.outboundContainerId ||
      alias?.sandboxId !== grant.sandboxId ||
      alias.purpose !== entry.scm.purpose ||
      (entry.repository.type === 'github' &&
        (entry.repository.authentication !== 'managed' ||
          entry.repository.accessPurpose !== 'workflow' ||
          entry.repository.allowUserAuthorization))
    )
      ctx.addIssue({ code: 'custom', message });
  }
}

/**
 * Selects and renews the capability behind an alias of a contained grant, with the session routing
 * rules. Returns null when the grant does not cover the alias, URL or outbound identity.
 */
export async function resolveContainedScmCredential<G extends ContainedScmGrant>(input: {
  schema: z.ZodType<G>;
  env: Partial<Pick<Env, 'GIT_TOKEN_SERVICE'>>;
  grant: G;
  credential: string;
  url: string;
  outboundContainerId: string;
  now?: number;
  /** Bounds the broker refresh. Without it the refresh is awaited as it is. */
  bound?: <T>(work: Promise<T>) => Promise<T>;
  /** The caller already validated the grant with `schema`. */
  grantValidated?: boolean;
}): Promise<{ grant: G; credential: string } | null> {
  const now = input.now ?? Date.now();
  let current = input.grant;
  if (!input.grantValidated) {
    const parsed = input.schema.safeParse(input.grant);
    if (!parsed.success) return null;
    current = parsed.data;
  }
  const alias = parseControlPlaneCredential(input.credential);
  if (
    alias?.sandboxId !== current.sandboxId ||
    input.outboundContainerId !== current.outboundContainerId ||
    now < current.preparedAt ||
    now >= current.expiresAt
  )
    return null;
  try {
    const url = new URL(input.url);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) return null;
    const entry = selectScmEntry(current, input.credential, url);
    if (!entry || entry.scm.purpose !== alias.purpose || entry.repository.type === 'git')
      return null;
    const refresh = refreshScmCapability(
      input.env,
      current,
      entry.repository,
      input.outboundContainerId,
      now,
      entry.scm
    );
    const scm = await (input.bound ? input.bound(refresh) : refresh);
    if (scm === entry.scm)
      return scm.capability ? { grant: current, credential: scm.capability.credential } : null;
    const grant = input.schema.parse({
      ...current,
      ...(entry.additionalIndex === undefined
        ? { scm }
        : {
            additionalRepositories: current.additionalRepositories?.map((value, index) =>
              index === entry.additionalIndex ? { ...value, scm } : value
            ),
          }),
    });
    return scm.capability ? { grant, credential: scm.capability.credential } : null;
  } catch {
    return null;
  }
}
