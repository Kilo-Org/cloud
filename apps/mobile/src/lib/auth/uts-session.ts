import { audienceOfScope, resourceOriginOf, UTS_GRANT_TYPES } from '@kilocode/uts-contracts';
import * as SecureStore from 'expo-secure-store';
import { type infer as Infer } from 'zod';

import { isCurrentAuthEpoch } from './auth-epoch';
import { isSignOutTeardownActive } from './auth-transition-state';
import { readStoredValueWithRetry } from './secure-store-read';
import { deleteStoredValue, writeStoredValue } from './secure-store-value';
import { MOBILE_SCOPES, mobileUtsConfig, mobileUtsRecordKey, PROFILE_SCOPE } from './uts-config';
import { MobileUtsError } from './uts-error';
import {
  exchangeHomeWidgetGrant,
  readScopedTokens,
  requestUtsTokens,
  revokeMobileGrant,
  tokenSelection,
} from './uts-protocol';
import { mobileGrantRecordSchema, nativeWidgetKeySchema } from './uts-record-schema';

const storageOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
type StoredRecord = Infer<typeof mobileGrantRecordSchema>;
type StoredGrant = Exclude<StoredRecord, { kind: 'retired' }>;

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
  return mobileUtsRecordKey(mobileUtsConfig().environment);
}

async function readRecord() {
  const raw = await readStoredValueWithRetry(storeKey(), storageOptions);
  if (raw === null) {
    return null;
  }
  try {
    const value: unknown = JSON.parse(raw);
    const parsed = mobileGrantRecordSchema.safeParse(value);
    if (parsed.success) {
      return parsed.data;
    }
  } catch {
    throw new MobileUtsError('stored_grant_invalid');
  }
  throw new MobileUtsError('stored_grant_invalid');
}

async function writeRecord(record: StoredRecord): Promise<void> {
  await writeStoredValue(storeKey(), JSON.stringify(record), storageOptions);
}

async function retireWidgetSigner(key: string): Promise<void> {
  // Software grants do not load the platform widget bindings during restore or retirement.
  const { deleteUtsWidgetKey } = await import('./uts-widget-key');
  await deleteUtsWidgetKey(key);
}

async function clearRevokedRecord(record: StoredGrant): Promise<void> {
  const nativeKey = nativeWidgetKeySchema.safeParse(record.key).data;
  const [widget, grant] = await Promise.allSettled([
    nativeKey === undefined ? undefined : retireWidgetSigner(nativeKey),
    revokeMobileGrant(record.refreshToken),
  ]);
  if (widget.status === 'rejected' || grant.status === 'rejected') {
    throw new MobileUtsError('revoke_failed');
  }
  if (record.kind === 'revoking' && record.legacyAllowed === true) {
    await deleteStoredValue(storeKey(), storageOptions);
    return;
  }
  await writeRecord({ kind: 'retired' });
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

export type GrantRestore =
  | { kind: 'grant'; session: MobileUtsSession }
  | { kind: 'absent' }
  | { kind: 'retired' };

export async function restoreMobileGrant(
  epoch: number,
  isRestoreCurrent: () => boolean
): Promise<GrantRestore> {
  const owner = active;
  const record = await readRecord();
  if (record === null) {
    return { kind: 'absent' };
  }
  if (record.kind === 'revoking' && record.key !== undefined && isRestoreCurrent()) {
    // A crash or keychain lock can interrupt the native detach after the durable marker lands.
    await retireWidgetSigner(record.key).catch(() => undefined);
  }
  if (record.kind === 'revoking' && record.legacyAllowed === true) {
    return { kind: 'absent' };
  }
  if (record.kind !== 'grant') {
    return { kind: 'retired' };
  }
  const { key, refreshToken } = record;
  try {
    const { subject, tokens } = await refresh(key, refreshToken, PROFILE_SCOPE);
    if (record.boundUserId !== undefined && subject.userId !== record.boundUserId) {
      throw new MobileUtsError('invalid_grant');
    }
    return { kind: 'grant', session: { key, refreshToken, subject, tokens } };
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

// One durable write is the cutover: until it succeeds there is no managed owner
// or local record that can hide the detected legacy credential on restart.
export async function persistReconnectedMobileGrant(
  session: MobileUtsSession,
  boundUserId: string,
  assertIncumbent: () => void
): Promise<void> {
  const previous = await readRecord();
  if (active || session.subject.userId !== boundUserId) {
    throw new MobileUtsError('superseded');
  }
  assertIncumbent();
  if (previous !== null) {
    if (previous.kind !== 'revoking' || previous.legacyAllowed !== true) {
      throw new MobileUtsError('superseded');
    }
    await clearRevokedRecord(previous);
    assertIncumbent();
  }
  const { key, refreshToken } = session;
  await writeRecord({ kind: 'grant', key, refreshToken, boundUserId, legacyRetired: true });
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
  const retirement = { legacyRetired: true as const };
  if (previous !== null && previous.kind !== 'retired') {
    await clearRevokedRecord(previous);
  }
  const { key, refreshToken } = session;
  // An abandoned staged record only carries a revocation obligation.
  await writeRecord({
    kind: 'revoking',
    refreshToken,
    key: nativeWidgetKeySchema.safeParse(key).data,
    ...retirement,
  });
  assertSignInNotCancelled(signal);
  // The final native write cannot be interrupted. Once it starts, the auth
  // transition owns completion even if the form unmounts. A remount waits
  // for that transition before restoring the account.
  await writeRecord({ kind: 'grant', key, refreshToken, ...retirement });
}

export function publishMobileGrant(session: MobileUtsSession, epoch: number): void {
  active = { session, epoch, renewals: new Map() };
}

export async function retireMobileGrant(allowLegacy = false): Promise<void> {
  let record: StoredRecord | null = null;
  try {
    record = await readRecord();
  } catch (error) {
    if (!(error instanceof MobileUtsError) || error.code !== 'stored_grant_invalid') {
      throw error;
    }
    await (!allowLegacy
      ? writeRecord({ kind: 'retired' })
      : deleteStoredValue(storeKey(), storageOptions));
    active = undefined;
    return;
  }
  if (record === null || record.kind === 'retired') {
    if (allowLegacy && record?.kind === 'retired') {
      await deleteStoredValue(storeKey(), storageOptions);
    } else if (record === null && !allowLegacy) {
      await writeRecord({ kind: 'retired' });
    }
    return;
  }
  const marker = { legacyRetired: true as const };
  const retiring: StoredGrant = {
    kind: 'revoking',
    refreshToken: record.refreshToken,
    key: nativeWidgetKeySchema.safeParse(record.key).data,
    ...(allowLegacy ? { legacyAllowed: true } : marker),
  };
  await writeRecord(retiring);
  active = undefined;
  // If the network is down, the durable retirement cannot restore the account.
  // The next sign-in retries revocation before it can replace this record.
  await clearRevokedRecord(retiring).catch(() => undefined);
}

export function widgetGrantOwner(userId: string, epoch: number): string | undefined {
  const owner = active;
  if (
    !owner ||
    owner.epoch !== epoch ||
    owner.session.subject.userId !== userId ||
    !isCurrentAuthEpoch(epoch) ||
    isSignOutTeardownActive()
  ) {
    throw new MobileUtsError('superseded');
  }
  return nativeWidgetKeySchema.safeParse(owner.session.key).data;
}

export function issueMobileWidgetGrant(
  context: { userId: string; organizationId: string | null },
  epoch: number,
  key: string
) {
  const owner = active;
  if (!owner || widgetGrantOwner(context.userId, epoch) !== key) {
    throw new MobileUtsError('superseded');
  }
  return exchangeHomeWidgetGrant({
    ...context,
    key,
    parentRefresh: owner.session.refreshToken,
    parentGrantId: owner.session.subject.grantId,
  });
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
