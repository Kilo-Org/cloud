import { getActivePersonalInstance, getInstanceById, getWorkerDb } from '../db';
import { doKeyFromActiveInstance } from '../lib/instance-routing';
import { instanceUrl, parseInstanceHost, sandboxIdFromHostnameLabel } from './hostname-label';
import { userIdFromSandboxId } from './sandbox-id';
import {
  instanceIdFromSandboxId,
  isInstanceKeyedSandboxId,
} from '@kilocode/worker-utils/instance-id';
import { WORKER_CONTROLLER_CAPABILITIES_VERSION } from '../config';
import type { KiloClawEnv } from '../types';

export const GATEWAY_SESSION_COOKIE = '__Host-kiloclaw-gateway';
export const GATEWAY_SESSION_MAX_AGE = 15 * 60;
export const GATEWAY_SESSION_FORMAT = /^[A-Za-z0-9_-]{43}$/;

export function readGatewaySessionCookie(headers: Headers): string | undefined {
  const cookies = headers.get('cookie');
  if (!cookies?.includes(`${GATEWAY_SESSION_COOKIE}=`)) return undefined;
  let session: string | undefined;
  for (const entry of cookies.split(';')) {
    const cookie = entry.trimStart();
    if (!cookie.startsWith(`${GATEWAY_SESSION_COOKIE}=`)) continue;
    if (session !== undefined) return '';
    session = cookie.slice(GATEWAY_SESSION_COOKIE.length + 1);
  }
  return session;
}

export function gatewaySessionScope(
  host: string,
  instanceId: string,
  identity: {
    userId: string | null;
    orgId: string | null;
    sandboxId: string | null;
    provisionedAt: number | null;
  }
): string {
  return JSON.stringify([
    host,
    instanceId,
    identity.userId,
    identity.orgId,
    identity.sandboxId,
    identity.provisionedAt,
  ]);
}

export async function gatewaySessionDigest(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function resolveGatewaySessionTarget(env: KiloClawEnv, url: URL, instanceId?: string) {
  const { host } = url;
  const label = parseInstanceHost(host, env);
  if (!label || url.origin !== instanceUrl(label, env)) return null;
  const sandboxId = sandboxIdFromHostnameLabel(label);
  if (!sandboxId) return null;
  const connectionString = env.HYPERDRIVE?.connectionString;
  if (!connectionString) throw new Error('Gateway storage unavailable');
  const db = getWorkerDb(connectionString);
  const hostInstanceId = isInstanceKeyedSandboxId(sandboxId)
    ? instanceIdFromSandboxId(sandboxId)
    : (await getActivePersonalInstance(db, userIdFromSandboxId(sandboxId)))?.id;
  if (!hostInstanceId || (instanceId !== undefined && instanceId !== hostInstanceId)) return null;
  const row = await getInstanceById(db, hostInstanceId);
  if (!row || row.sandboxId !== sandboxId) return null;
  const key = doKeyFromActiveInstance(row);
  const stub = env.KILOCLAW_INSTANCE.get(env.KILOCLAW_INSTANCE.idFromName(key));
  const status = await stub.getStatus();
  if (
    status.userId !== row.userId ||
    status.orgId !== row.orgId ||
    status.sandboxId !== sandboxId ||
    status.status !== 'running' ||
    !status.runtimeId ||
    (status.controllerCapabilitiesVersion ?? 1) < WORKER_CONTROLLER_CAPABILITIES_VERSION
  )
    return null;
  return {
    db,
    row,
    stub,
    scope: gatewaySessionScope(host, row.id, status),
  };
}
