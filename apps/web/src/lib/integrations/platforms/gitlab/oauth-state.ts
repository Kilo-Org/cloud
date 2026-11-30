import 'server-only';

import { z } from 'zod';
import { createOAuthState, verifyOAuthState } from '@/lib/integrations/oauth-state';
import { validateReturnPath } from '@/lib/integrations/validate-return-path';

const GITLAB_OAUTH_STATE_PREFIX = 'gitlab:';

export const DEFAULT_GITLAB_OAUTH_INSTANCE_URL = 'https://gitlab.com';

function isHttpsInstanceUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

const GitLabOAuthStatePayloadSchema = z.object({
  owner: z.discriminatedUnion('type', [
    z.object({ type: z.literal('user'), id: z.string().min(1) }),
    z.object({ type: z.literal('org'), id: z.string().min(1) }),
  ]),
  instanceUrl: z.string().url().refine(isHttpsInstanceUrl).optional(),
  customCredentialsRef: z.string().min(1).optional(),
  returnTo: z
    .string()
    .refine(value => validateReturnPath(value) !== null)
    .optional(),
});

export type GitLabOAuthStatePayload = z.infer<typeof GitLabOAuthStatePayloadSchema>;

export type VerifiedGitLabOAuthState = Omit<GitLabOAuthStatePayload, 'instanceUrl'> & {
  instanceUrl: string;
  userId: string;
  /** See `VerifiedOAuthState.appShell`. */
  appShell?: boolean;
};

export async function createGitLabOAuthState(
  payload: GitLabOAuthStatePayload,
  userId: string,
  options: { appShell?: boolean } = {}
): Promise<string> {
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return await createOAuthState(
    `${GITLAB_OAUTH_STATE_PREFIX}${encodedPayload}`,
    userId,
    undefined,
    {
      provider: 'gitlab',
      appShell: options.appShell,
    }
  );
}

export async function verifyGitLabOAuthState(
  state: string | null
): Promise<VerifiedGitLabOAuthState | null> {
  const verified = await verifyOAuthState(state);
  if (!verified?.owner.startsWith(GITLAB_OAUTH_STATE_PREFIX)) return null;
  if (verified.provider !== 'gitlab') return null;

  const encodedPayload = verified.owner.slice(GITLAB_OAUTH_STATE_PREFIX.length);
  if (!encodedPayload) return null;

  try {
    const decodedJson = Buffer.from(encodedPayload, 'base64url').toString('utf8');
    const parsed = GitLabOAuthStatePayloadSchema.safeParse(JSON.parse(decodedJson));
    if (!parsed.success) return null;

    return {
      ...parsed.data,
      instanceUrl: parsed.data.instanceUrl ?? DEFAULT_GITLAB_OAUTH_INSTANCE_URL,
      userId: verified.userId,
      ...(verified.appShell ? { appShell: true } : {}),
    };
  } catch {
    return null;
  }
}
