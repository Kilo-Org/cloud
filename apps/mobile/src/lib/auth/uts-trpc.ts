import { type MobileRouter } from '@kilocode/trpc/mobile';
import { httpBatchLink, httpLink, splitLink, type TRPCLink } from '@trpc/client';
import { z } from 'zod';

import { isCurrentAuthEpoch } from './auth-epoch';
import { isSignOutTeardownActive } from './auth-transition-state';
import { buildAuthHeaders } from './auth-header';
import { mobileUtsProcedureScopes, MOBILE_UTS_ORGANIZATION_BOUND_PROCEDURES } from './uts-procedures';
import { MobileUtsError } from './uts-error';
import { buildClientMetadataHeaders } from '@/lib/client-metadata';
import { WEB_BASE_URL } from '@/lib/config';
import { ORGANIZATION_STORAGE_KEY } from '@/lib/storage-keys';

const operationEpoch = z.number().int();
const requestUrl = z.string();
const requestBody = z.string().optional();
const url = '/api/trpc';

/**
 * The organization the person selected, from the same secure store the organization provider
 * writes. `null` for Personal, a blank value, or a read the keychain could not answer: the batch
 * then mints a personal token and the receiver answers its own refusal.
 */
async function selectedOrganizationId(): Promise<string | null> {
  try {
    // Loaded lazily like `./uts-session` below: an ordinary personal batch must not pull the
    // native keychain graph into its module graph.
    const { getItemAsync } = await import('./secure-store');
    const value = await getItemAsync(ORGANIZATION_STORAGE_KEY);
    return value === null || value === '' ? null : value;
  } catch {
    return null;
  }
}

function scopedBatch(scope: string, fetchImpl: typeof fetch): TRPCLink<MobileRouter> {
  return httpBatchLink({
    url: WEB_BASE_URL + url,
    methodOverride: 'POST',
    headers: async ({ opList }) => {
      const epoch = operationEpoch.parse(opList[0].context.mobileAuthEpoch);
      if (opList.some(op => op.context.mobileAuthEpoch !== epoch)) {
        throw new MobileUtsError('superseded');
      }
      // Resolve the native credential store only when a UTS request is sent.
      const { mobileAccessToken } = await import('./uts-session');
      // A batch made only of organization-bound procedures mints a token bound to the selected
      // organization: the receiver refuses a personal token there and a bound token everywhere
      // else. Any other batch, a Personal selection, and an unreadable store stay personal.
      const organizationId = opList.every(
        op => MOBILE_UTS_ORGANIZATION_BOUND_PROCEDURES[op.path] === true
      )
        ? await selectedOrganizationId()
        : null;
      const token =
        organizationId === null
          ? await mobileAccessToken(scope, WEB_BASE_URL, epoch)
          : await mobileAccessToken(scope, WEB_BASE_URL, epoch, organizationId);
      if (!isCurrentAuthEpoch(epoch) || isSignOutTeardownActive()) {
        throw new MobileUtsError('superseded');
      }
      return { ...buildAuthHeaders(token), ...buildClientMetadataHeaders() };
    },
    // The shared link fetch owns the control-plane deadline, the per-request latency sample and
    // the dev forced-state answer, so a UTS call keeps the same budget as every other call.
    fetch: (input, init) =>
      fetchImpl(requestUrl.parse(input), {
        method: init?.method,
        headers: init?.headers,
        body: requestBody.parse(init?.body),
        signal: init?.signal ?? undefined,
        credentials: 'omit',
        redirect: 'error',
      }),
  });
}

export function createMobileUtsTrpcLink(fetchImpl: typeof fetch): TRPCLink<MobileRouter> {
  let rest: TRPCLink<MobileRouter> = httpLink({
    url,
    headers: () => {
      throw new MobileUtsError('route_not_available');
    },
  });
  // Innermost first, so the first table group ends up the outermost split link.
  for (const [scope, paths] of [...mobileUtsProcedureScopes()].toReversed()) {
    rest = splitLink({
      condition: op => paths.has(op.path),
      true: scopedBatch(scope, fetchImpl),
      false: rest,
    });
  }
  return rest;
}
