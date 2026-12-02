import 'server-only';
import { createTRPCUntypedClient, httpLink, TRPCClientError } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import { decodeJwt } from 'jose';
import type * as z from 'zod';
import {
  environmentBuildLogsSchema,
  environmentBuildStatusSchema,
  type EnvironmentBuildCancelResult,
  type EnvironmentBuildLogs,
  type EnvironmentBuildRequestResult,
  type EnvironmentBuildStatus,
} from '@cloud-agent-shared/environment-build-status';
import type { User } from '@kilocode/db/schema';
import {
  KILO_WEB_CLIENT_ID,
  resourceOriginOf,
  UtsAccessTokenClaimsSchema,
} from '@kilocode/uts-contracts';
import { CLOUD_AGENT_NEXT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import {
  browserSessionSetup,
  decodeBrowserSessionCookie,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { isBrowserSessionBindingCurrent } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { readBrowserAuthority } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { createControlTokenForRequest } from '@/lib/auth/resource-delegation';
import { CONTROL_PLANE_UPSTREAM_BUDGET_MS } from '@/lib/bounded-service-fetch';
import {
  createCloudAgentNextClient,
  rethrowCloudAgentError,
  type CloudAgentNextClient,
  type EnvironmentBuildCancelInput,
  type EnvironmentBuildLogsInput,
  type EnvironmentBuildRequestInput,
  type EnvironmentBuildScope,
} from './cloud-agent-client';

/**
 * Environment build calls to the cloud-agent-next Worker. The Worker
 * authorizes each one again (owner, organization role, repository); the web
 * router's role check only shapes the UI's errors.
 */

/** The one personal scope a scoped browser session mints for its own environment's builds. */
const PERSONAL_READ_SCOPE = 'cloud-agent-next:environment-build.read';

type PersonalRead = 'getEnvironmentBuildStatus' | 'getEnvironmentBuildLogs';

/**
 * The request facts a personal read needs. Only a request a scoped browser session authenticated
 * can select the personal arm, and only while it names no organization.
 */
export type EnvironmentBuildReadContext = Pick<
  TRPCContext,
  'scopedUtsBrowserSession' | 'webSessionId' | 'webSessionPepper'
>;

export type EnvironmentBuildClient = {
  build(input: EnvironmentBuildRequestInput): Promise<EnvironmentBuildRequestResult>;
  status(input: EnvironmentBuildScope): Promise<EnvironmentBuildStatus>;
  logs(input: EnvironmentBuildLogsInput): Promise<EnvironmentBuildLogs>;
  cancel(input: EnvironmentBuildCancelInput): Promise<EnvironmentBuildCancelResult>;
  environmentDeleted(environmentId: string): Promise<void>;
};

function personalReadContext(
  read: EnvironmentBuildReadContext | undefined,
  organizationId: string | undefined
): EnvironmentBuildReadContext | undefined {
  return process.env.CLOUD_AGENT_ENVIRONMENT_BUILD_READ_TOKEN_ISSUER === 'uts' &&
    organizationId === undefined &&
    read?.scopedUtsBrowserSession === true
    ? read
    : undefined;
}

function staleSession(): TRPCError {
  return new TRPCError({ code: 'UNAUTHORIZED', message: 'Browser session is no longer current' });
}

function unavailable(): TRPCError {
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: 'Cloud Agent environment build read is unavailable',
  });
}

function readClaims(token: string) {
  try {
    return UtsAccessTokenClaimsSchema.safeParse(decodeJwt(token)).data;
  } catch {
    return undefined;
  }
}

/**
 * Reads one personal build value with a scope minted from the request's own browser session. The
 * minted token is the only credential: a failed mint or a refusal never falls back to the customer
 * control token.
 */
async function readPersonalEnvironmentBuild<T>(
  user: User,
  read: EnvironmentBuildReadContext,
  headersList: Headers | undefined,
  procedure: PersonalRead,
  input: object,
  output: z.ZodType<T>
): Promise<T> {
  const { webSessionId, webSessionPepper } = read;
  if (
    !headersList ||
    headersList.has('authorization') ||
    !webSessionId ||
    webSessionPepper === undefined
  ) {
    throw staleSession();
  }

  const setup = browserSessionSetup(undefined, undefined, 'existing');
  const origin = setup && resourceOriginOf(setup.environment, CLOUD_AGENT_NEXT_AUDIENCE);
  if (setup === null || origin === null) throw unavailable();

  const authority = await readBrowserAuthority(
    headersList.get('cookie'),
    NEXTAUTH_URL.startsWith('https://')
  );
  if (authority.kind === 'unavailable') throw unavailable();
  if (
    authority.kind !== 'current' ||
    authority.authority.family !== 'uts' ||
    authority.authority.user_id !== user.id
  ) {
    throw staleSession();
  }
  const credential = decodeBrowserSessionCookie(authority.credential);
  if (!credential || !isBrowserSessionBindingCurrent(credential.binding, webSessionPepper)) {
    throw staleSession();
  }

  const minted = await setup.client.mintAccountToken(credential.handle, {
    scope: PERSONAL_READ_SCOPE,
  });
  if (minted.kind === 'invalid_session') throw staleSession();
  if (minted.kind !== 'ok') throw unavailable();

  const claims = readClaims(minted.value);
  if (
    claims?.iss !== setup.issuer ||
    claims.env !== setup.environment ||
    claims.client_id !== KILO_WEB_CLIENT_ID ||
    claims.aud !== CLOUD_AGENT_NEXT_AUDIENCE ||
    claims.scope !== PERSONAL_READ_SCOPE ||
    claims.sid !== webSessionId ||
    claims.sub !== user.id ||
    claims.org !== undefined ||
    claims.act !== undefined ||
    claims.req !== undefined ||
    claims.bot_user !== undefined
  ) {
    throw unavailable();
  }

  const client = createTRPCUntypedClient({
    links: [
      httpLink({
        url: `${origin}/trpc`,
        headers: { authorization: `Bearer ${minted.value}` },
        fetch: (url, init) => fetch(url, { ...init, redirect: 'error', cache: 'no-store' }),
      }),
    ],
  });
  try {
    return output.parse(
      await client.query(procedure, input, {
        signal: AbortSignal.timeout(CONTROL_PLANE_UPSTREAM_BUDGET_MS),
      })
    );
  } catch (error) {
    if (error instanceof TRPCClientError) {
      switch (error.data?.code) {
        case 'UNAUTHORIZED':
          throw staleSession();
        case 'NOT_FOUND':
          throw new TRPCError({ code: 'NOT_FOUND', message: error.message });
        case 'FORBIDDEN':
          throw new TRPCError({ code: 'FORBIDDEN', message: error.message });
        case 'BAD_REQUEST':
          throw new TRPCError({ code: 'BAD_REQUEST', message: error.message });
      }
    }
    throw unavailable();
  }
}

async function call<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    rethrowCloudAgentError(error);
  }
}

export function createEnvironmentBuildClient(authToken: string): EnvironmentBuildClient {
  const client = createCloudAgentNextClient(authToken);
  return {
    build: input => call(() => client.buildEnvironment(input)),
    status: input => call(() => client.getEnvironmentBuildStatus(input)),
    logs: input => call(() => client.getEnvironmentBuildLogs(input)),
    cancel: input => call(() => client.cancelEnvironmentBuild(input)),
    environmentDeleted: environmentId =>
      call(() => client.notifyEnvironmentDeleted({ environmentId })),
  };
}

/**
 * A Worker client acting as the caller, scoped to the organization when one is given. With
 * `CLOUD_AGENT_ENVIRONMENT_BUILD_READ_TOKEN_ISSUER=uts`, the two reads of a personal environment
 * come from the request's own scoped browser session; every other call, and every other request,
 * keeps the customer control token it has today.
 */
export async function environmentBuildClientFor(
  user: User,
  headersList: Headers | undefined,
  organizationId: string | undefined,
  read?: EnvironmentBuildReadContext
): Promise<EnvironmentBuildClient> {
  const personal = personalReadContext(read, organizationId);
  let control: Promise<CloudAgentNextClient> | undefined;
  const customer = () => {
    control ??= createControlTokenForRequest(user, 'cloud-agent-next', {
      headers: headersList,
      ...(organizationId ? { organizationId } : {}),
      tokenSource: 'cloud-agent',
    }).then(({ token }) => createCloudAgentNextClient(token));
    return control;
  };
  return {
    build: input => call(async () => (await customer()).buildEnvironment(input)),
    status: input =>
      personal === undefined
        ? call(async () => (await customer()).getEnvironmentBuildStatus(input))
        : readPersonalEnvironmentBuild(
            user,
            personal,
            headersList,
            'getEnvironmentBuildStatus',
            input,
            environmentBuildStatusSchema
          ),
    logs: input =>
      personal === undefined
        ? call(async () => (await customer()).getEnvironmentBuildLogs(input))
        : readPersonalEnvironmentBuild(
            user,
            personal,
            headersList,
            'getEnvironmentBuildLogs',
            input,
            environmentBuildLogsSchema
          ),
    cancel: input => call(async () => (await customer()).cancelEnvironmentBuild(input)),
    environmentDeleted: environmentId =>
      call(async () => (await customer()).notifyEnvironmentDeleted({ environmentId })),
  };
}
