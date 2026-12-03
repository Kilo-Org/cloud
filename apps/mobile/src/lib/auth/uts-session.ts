import {
  audienceOfScope,
  cloudAgentEntryTicketResource,
  resourceOfAudience,
  resourceOriginOf,
  UTS_GRANT_TYPES,
  ticketMappingOfScope,
} from '@kilocode/uts-contracts';
import * as SecureStore from 'expo-secure-store';
import { z } from 'zod';

import { isCurrentAuthEpoch } from './auth-epoch';
import { isSignOutTeardownActive } from './auth-transition-state';
import { readStoredValueWithRetry } from './secure-store-read';
import { deleteStoredValue, writeStoredValue } from './secure-store-value';
import { MOBILE_SCOPES, mobileUtsConfig, PROFILE_SCOPE, STREAM_TICKET_SCOPE } from './uts-config';
import { MobileUtsError } from './uts-error';
import {
  readScopedTokens,
  refreshGrantSchema,
  requestUtsTicket,
  requestUtsTokens,
  revokeMobileGrant,
  tokenSelection,
} from './uts-protocol';

const storageOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const recordSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('grant'),
    key: z.string().regex(/^[a-f0-9]{64}$/),
    refreshToken: refreshGrantSchema,
  }),
  z.strictObject({ kind: z.literal('revoking'), refreshToken: refreshGrantSchema }),
]);

export type MobileUtsSession = {
  key: string;
  refreshToken: string;
  subject: { userId: string; grantId: string };
  tokens: Map<string, { value: string; expiresAt: number }>;
};

type Active = { session: MobileUtsSession; epoch: number; renewals: Map<string, Promise<string>> };
let active: Active | undefined = undefined;
let onGrantRefused: ((epoch: number) => Promise<void>) | undefined = undefined;

export function setMobileGrantRefusedHandler(
  handler: (epoch: number) => Promise<void>
): () => void {
  onGrantRefused = handler;
  return () => {
    if (onGrantRefused === handler) {
      onGrantRefused = undefined;
    }
  };
}

function storeKey(): string {
  return `mobile.uts.credentials.v1.${mobileUtsConfig().environment}`;
}

async function readRecord() {
  const raw = await readStoredValueWithRetry(storeKey(), storageOptions);
  if (raw === null) {
    return null;
  }
  try {
    const value: unknown = JSON.parse(raw);
    const parsed = recordSchema.safeParse(value);
    if (parsed.success) {
      return parsed.data;
    }
  } catch {
    throw new MobileUtsError('stored_grant_invalid');
  }
  throw new MobileUtsError('stored_grant_invalid');
}

async function clearRevokedRecord(refreshToken: string): Promise<void> {
  await revokeMobileGrant(refreshToken);
  await deleteStoredValue(storeKey(), storageOptions);
}

async function refresh(key: string, refreshToken: string, scope: string) {
  const params = tokenSelection([scope]);
  params.set('grant_type', UTS_GRANT_TYPES.refreshToken);
  params.set('refresh_token', refreshToken);
  const response = await requestUtsTokens(key, params);
  if (response.refresh_token !== undefined) {
    throw new MobileUtsError('invalid_response');
  }
  return readScopedTokens(response, [scope]);
}

/**
 * Refusals that mean this grant can no longer mint the requested scope, so only a fresh
 * interactive sign-in can recover: the grant itself ended, or it never included this scope (a
 * profile-only restore is still a valid grant for profile, but the issuer refuses it
 * `invalid_scope` when Session Sync is first exchanged).
 */
function isScopeRefusal(error: unknown): error is MobileUtsError {
  return (
    error instanceof MobileUtsError &&
    (error.code === 'invalid_grant' || error.code === 'invalid_scope')
  );
}

export async function restoreMobileGrant(
  epoch: number,
  isRestoreCurrent: () => boolean
): Promise<MobileUtsSession | null> {
  const owner = active;
  const record = await readRecord();
  if (record === null || record.kind === 'revoking') {
    return null;
  }
  const { key, refreshToken } = record;
  try {
    const { subject, tokens } = await refresh(key, refreshToken, PROFILE_SCOPE);
    return { key, refreshToken, subject, tokens };
  } catch (error) {
    if (
      isScopeRefusal(error) &&
      owner?.epoch === epoch &&
      owner.session.refreshToken === refreshToken &&
      active === owner &&
      isCurrentAuthEpoch(epoch) &&
      isRestoreCurrent()
    ) {
      active = undefined;
    }
    throw error;
  }
}

function assertSignInNotCancelled(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new MobileUtsError('superseded');
  }
}

export async function persistMobileGrant(
  session: MobileUtsSession,
  signal: AbortSignal,
  prepareAccount?: () => Promise<void>
): Promise<void> {
  assertSignInNotCancelled(signal);
  if (active && isCurrentAuthEpoch(active.epoch)) {
    throw new MobileUtsError('superseded');
  }
  await prepareAccount?.();
  assertSignInNotCancelled(signal);
  const previous = await readRecord();
  if (previous !== null) {
    await clearRevokedRecord(previous.refreshToken);
  }
  const { key, refreshToken } = session;
  // An abandoned staged record only carries a revocation obligation.
  await writeStoredValue(
    storeKey(),
    JSON.stringify({ kind: 'revoking', refreshToken }),
    storageOptions
  );
  assertSignInNotCancelled(signal);
  // The final native write cannot be interrupted. Once it starts, the auth
  // transition owns completion even if the form unmounts. A remount waits
  // for that transition before restoring the account.
  await writeStoredValue(
    storeKey(),
    JSON.stringify({ kind: 'grant', key, refreshToken }),
    storageOptions
  );
}

export function publishMobileGrant(session: MobileUtsSession, epoch: number): void {
  active = { session, epoch, renewals: new Map() };
}

export async function retireMobileGrant(): Promise<void> {
  let record: z.infer<typeof recordSchema> | null = null;
  try {
    record = await readRecord();
  } catch (error) {
    if (!(error instanceof MobileUtsError) || error.code !== 'stored_grant_invalid') {
      throw error;
    }
    await deleteStoredValue(storeKey(), storageOptions);
    active = undefined;
    return;
  }
  const refreshToken = record?.refreshToken;
  if (!refreshToken) {
    return;
  }
  await writeStoredValue(
    storeKey(),
    JSON.stringify({ kind: 'revoking', refreshToken }),
    storageOptions
  );
  active = undefined;
  // If the network is down, the durable retirement cannot restore the account.
  // The next sign-in retries revocation before it can replace this record.
  await clearRevokedRecord(refreshToken).catch(() => undefined);
}

async function renewAccess(owner: Active, scope: string): Promise<string> {
  const { session, epoch } = owner;
  try {
    const { subject, tokens } = await refresh(session.key, session.refreshToken, scope);
    if (active !== owner || !isCurrentAuthEpoch(epoch) || isSignOutTeardownActive()) {
      throw new MobileUtsError('superseded');
    }
    const token = tokens.get(scope);
    if (
      !token ||
      subject.grantId !== session.subject.grantId ||
      subject.userId !== session.subject.userId
    ) {
      throw new MobileUtsError('invalid_response');
    }
    session.tokens.set(scope, token);
    return token.value;
  } catch (error) {
    if (
      isScopeRefusal(error) &&
      active === owner &&
      isCurrentAuthEpoch(epoch) &&
      !isSignOutTeardownActive()
    ) {
      active = undefined;
      await onGrantRefused?.(epoch);
    }
    throw error;
  } finally {
    owner.renewals.delete(scope);
  }
}

export async function mobileAccessToken(
  scope: string,
  origin: string,
  epoch: number
): Promise<string> {
  const { environment } = mobileUtsConfig();
  const owner = active;
  if (
    !owner ||
    owner.epoch !== epoch ||
    !isCurrentAuthEpoch(epoch) ||
    isSignOutTeardownActive() ||
    !MOBILE_SCOPES.includes(scope) ||
    resourceOriginOf(environment, audienceOfScope(scope)) !== origin
  ) {
    throw new MobileUtsError('resource_not_available');
  }
  const cached = owner.session.tokens.get(scope);
  if (cached && Date.now() < cached.expiresAt - 30_000) {
    return cached.value;
  }
  let promise = owner.renewals.get(scope);
  if (promise === undefined) {
    promise = renewAccess(owner, scope);
    owner.renewals.set(scope, promise);
  }
  const token = await promise;
  return token;
}

/**
 * A one-use ticket for one Cloud Agent session's event stream, minted from this grant with its
 * DPoP key. UTS mints it only while the grant holds the session read scope and, for `organizationId`,
 * while the account meets that organization's membership and SSO rule; the Cloud Agent Worker
 * redeems it once for exactly this session. A grant that ended or lacks the scope needs a fresh
 * sign-in, as a refused renewal does. `expiresAt` is in Unix seconds.
 */
export async function mobileStreamTicket(
  cloudAgentSessionId: string,
  organizationId: string | undefined,
  epoch: number,
  signal?: AbortSignal
): Promise<{ ticket: string; expiresAt: number }> {
  const owner = active;
  if (!owner || owner.epoch !== epoch || !isCurrentAuthEpoch(epoch) || isSignOutTeardownActive()) {
    throw new MobileUtsError('resource_not_available');
  }
  const purpose = 'stream';
  const audience = ticketMappingOfScope(STREAM_TICKET_SCOPE)?.audience;
  if (audience === undefined) {
    throw new MobileUtsError('resource_not_available');
  }
  const params = new URLSearchParams({
    refresh_token: owner.session.refreshToken,
    purpose,
    resource: resourceOfAudience(audience),
    resource_id: cloudAgentEntryTicketResource({ purpose, cloudAgentSessionId }),
  });
  if (organizationId) {
    params.set('org', organizationId);
  }
  try {
    const answer = await requestUtsTicket(owner.session.key, params, signal);
    if (active !== owner || !isCurrentAuthEpoch(epoch) || isSignOutTeardownActive()) {
      throw new MobileUtsError('superseded');
    }
    if (answer.purpose !== purpose || answer.audience !== audience) {
      throw new MobileUtsError('invalid_response');
    }
    return { ticket: answer.ticket, expiresAt: Math.floor(Date.now() / 1000) + answer.expires_in };
  } catch (error) {
    if (
      error instanceof MobileUtsError &&
      (error.code === 'invalid_grant' || error.code === 'invalid_target') &&
      signal?.aborted !== true &&
      active === owner &&
      isCurrentAuthEpoch(epoch) &&
      !isSignOutTeardownActive()
    ) {
      active = undefined;
      await onGrantRefused?.(epoch);
    }
    throw error;
  }
}
