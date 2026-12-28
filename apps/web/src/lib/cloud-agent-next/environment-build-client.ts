import 'server-only';
import { TRPCClientError } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import type * as z from 'zod';
import type { PersonalEnvironmentBuildRead } from '@cloud-agent-shared/personal-environment-build-read';
import {
  environmentBuildLogsSchema,
  environmentBuildStatusSchema,
  type EnvironmentBuildCancelResult,
  type EnvironmentBuildLogs,
  type EnvironmentBuildRequestResult,
  type EnvironmentBuildStatus,
  type EnvironmentNetworkSecretPins,
} from '@cloud-agent-shared/environment-build-status';
import type { User } from '@kilocode/db/schema';
import { readCloudAgentErrorFields } from '@kilocode/app-shared/cloud-agent-error';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { createControlTokenForRequest } from '@/lib/auth/resource-delegation';
import {
  createCloudAgentNextClient,
  rethrowCloudAgentError,
  type CloudAgentNextClient,
  type EnvironmentBuildCancelInput,
  type EnvironmentBuildLogsInput,
  type EnvironmentBuildRequestInput,
  type EnvironmentBuildScope,
} from './cloud-agent-client';
import { queryScopedEnvironmentBuild } from './scoped-browser-read';

/**
 * Environment build calls to the cloud-agent-next Worker. The Worker
 * authorizes each one again (owner, organization role, repository); the web
 * router's role check only shapes the UI's errors.
 */

type EnvironmentBuildReadContext = Pick<
  TRPCContext,
  'scopedUtsBrowserSession' | 'utsBrowserSession' | 'webSessionId' | 'webSessionPepper'
>;

export type EnvironmentBuildClient = {
  build(input: EnvironmentBuildRequestInput): Promise<EnvironmentBuildRequestResult>;
  status(input: EnvironmentBuildScope): Promise<EnvironmentBuildStatus>;
  logs(input: EnvironmentBuildLogsInput): Promise<EnvironmentBuildLogs>;
  cancel(input: EnvironmentBuildCancelInput): Promise<EnvironmentBuildCancelResult>;
  environmentDeleted(environmentId: string): Promise<void>;
  networkSecretPins(input: EnvironmentBuildScope): Promise<EnvironmentNetworkSecretPins>;
};

function personalReadContext(
  read: EnvironmentBuildReadContext | undefined,
  organizationId: string | undefined
): EnvironmentBuildReadContext | undefined {
  if (organizationId === undefined && read?.scopedUtsBrowserSession === true) return read;
  return undefined;
}

function unavailable(): TRPCError {
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: 'Cloud Agent environment build read is unavailable',
  });
}

async function readPersonalEnvironmentBuild<T>(
  user: User,
  read: EnvironmentBuildReadContext,
  headersList: Headers | undefined,
  procedure: PersonalEnvironmentBuildRead,
  input: object,
  output: z.ZodType<T>
): Promise<T> {
  const { scopedUtsBrowserSession, utsBrowserSession, webSessionId, webSessionPepper } = read;
  const ctx = {
    user,
    headersList,
    scopedUtsBrowserSession,
    utsBrowserSession,
    webSessionId,
    webSessionPepper,
  };
  try {
    return output.parse(await queryScopedEnvironmentBuild(ctx, procedure, input, unavailable));
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    if (error instanceof TRPCClientError) {
      switch (readCloudAgentErrorFields(error).code) {
        case 'NOT_FOUND':
          throw new TRPCError({ code: 'NOT_FOUND', message: error.message });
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
    networkSecretPins: input => call(() => client.getEnvironmentNetworkSecretPins(input)),
  };
}

/**
 * A Worker client acting as the caller, scoped to the organization when one is given. The two reads
 * of a personal environment come from the request's own scoped browser session; every other call,
 * and every other request, keeps the customer control token it has today.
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
    networkSecretPins: input =>
      call(async () => (await customer()).getEnvironmentNetworkSecretPins(input)),
  };
}
