import 'server-only';
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { after } from 'next/server';
import {
  WebCredentialIssuanceLabelsSchema,
  webCredentialIssuanceReceipt,
  type AuditEvent,
  type CredentialIssuanceEnvironment,
  type WebCredentialIssuanceLabels,
} from '@kilocode/sts-contracts';

/**
 * C4.5/C4.6 completion receipts for the Web device and native issuance paths
 * (`docs/token-issuance-policy.md`, "C4 completed issuance evidence").
 *
 * A receipt counts a returned credential once the successful response has been prepared: the
 * credential is already committed and signed at every call site below, so nothing here can change
 * an auth outcome. Delivery is telemetry only: a missing or failed sink logs an explicit
 * `web.credential_issuance.gap` line and never touches the response.
 *
 * `CREDENTIAL_ISSUANCE_RECEIPTS` defaults to off and no hosted sink exists yet (the trusted relay
 * ingress is a separate change). With the switch on, a local run appends validated receipts to the
 * fixture outbox named by `CREDENTIAL_ISSUANCE_RECEIPTS_OUTBOX`; a hosted deployment reports
 * `no_hosted_sink` and emits nothing.
 */

export type WebCredentialIssuanceRoute =
  | 'device_auth_codes'
  | 'device_auth_token'
  | 'native_token'
  | 'native_exchange'
  | 'native_refresh';

/**
 * What one successful response returned. The route fixes every other label: the flow it performs
 * and whether its access credential was created or extended.
 */
export type WebCredentialIssuanceObservation = {
  route: WebCredentialIssuanceRoute;
  returnedRefresh: boolean;
};

type RouteLabels = {
  flow: WebCredentialIssuanceLabels['flow'];
  change: WebCredentialIssuanceLabels['change'];
};

const ROUTE_LABELS: Record<WebCredentialIssuanceRoute, RouteLabels> = {
  device_auth_codes: { flow: 'device_code', change: 'created' },
  device_auth_token: { flow: 'device_code', change: 'created' },
  native_token: { flow: 'native_sign_in', change: 'created' },
  native_exchange: { flow: 'native_exchange', change: 'created' },
  native_refresh: { flow: 'refresh_token', change: 'validity_extended' },
};

type ReceiptsRuntime = {
  VERCEL?: string;
  VERCEL_ENV?: string;
  VERCEL_TARGET_ENV?: string;
  VERCEL_DEPLOYMENT_ID?: string;
  CREDENTIAL_ISSUANCE_RECEIPTS?: string;
  CREDENTIAL_ISSUANCE_RECEIPTS_OUTBOX?: string;
  IS_IN_AUTOMATED_TEST?: string;
};

type ReceiptsConfiguration =
  | { reason: string }
  | { environment: CredentialIssuanceEnvironment; version: string; path: string };

const WEB_VERSION = /^dpl_[a-zA-Z0-9]{16,48}$/;
const loggedGaps = new Set<string>();

function logGap(reason: string): void {
  if (loggedGaps.has(reason)) return;
  loggedGaps.add(reason);
  console.error(JSON.stringify({ event: 'web.credential_issuance.gap', reason }));
}

function configurationOf(runtime: ReceiptsRuntime): ReceiptsConfiguration {
  // No hosted sink ships in this change: the trusted ingress is separate, and a Vercel deployment
  // must not fall back to a local file.
  if (runtime.VERCEL !== undefined) return { reason: 'no_hosted_sink' };
  const environment = environmentOf(runtime);
  if (environment === null) return { reason: 'unknown_environment' };
  const version = runtime.VERCEL_DEPLOYMENT_ID;
  if (version === undefined || !WEB_VERSION.test(version))
    return { reason: 'missing_deployment_id' };
  const outbox = runtime.CREDENTIAL_ISSUANCE_RECEIPTS_OUTBOX;
  if (!outbox) return { reason: 'missing_outbox' };
  return { environment, version, path: resolve(outbox) };
}

function environmentOf(runtime: ReceiptsRuntime): CredentialIssuanceEnvironment | null {
  const { VERCEL_ENV: environment, VERCEL_TARGET_ENV: target } = runtime;
  if (environment === undefined && target === undefined) return 'development';
  if (environment === 'production' && target === 'production') return 'production';
  return null;
}

function labelsFor(
  observation: WebCredentialIssuanceObservation,
  version: string
): WebCredentialIssuanceLabels[] {
  const labels = ROUTE_LABELS[observation.route];
  const base = {
    producer: 'web',
    route: observation.route,
    version,
    family: 'legacy',
    flow: labels.flow,
  };
  const returned = [{ ...base, kind: 'access', change: labels.change }];
  if (observation.returnedRefresh) returned.push({ ...base, kind: 'refresh', change: 'created' });
  // The contract, not this module, decides which route/flow/kind combinations exist.
  return returned.map(value => WebCredentialIssuanceLabelsSchema.parse(value));
}

function receiptsFor(
  observation: WebCredentialIssuanceObservation,
  configuration: Extract<ReceiptsConfiguration, { environment: CredentialIssuanceEnvironment }>
): AuditEvent[] {
  const time = new Date().toISOString();
  return labelsFor(observation, configuration.version).map(labels =>
    webCredentialIssuanceReceipt({
      environment: configuration.environment,
      labels,
      time,
      id: crypto.randomUUID(),
    })
  );
}

/**
 * The recorder for this request, or `null` when `CREDENTIAL_ISSUANCE_RECEIPTS` is not `true`.
 * Call sites test the recorder before building an observation, so a deployment with the switch off
 * allocates no receipt payload and does no I/O.
 */
export function credentialIssuanceRecorder(
  runtime: ReceiptsRuntime = process.env
): ((observation: WebCredentialIssuanceObservation) => Promise<void>) | null {
  if (runtime.CREDENTIAL_ISSUANCE_RECEIPTS !== 'true') return null;
  const configuration = configurationOf(runtime);
  return async observation => {
    if ('reason' in configuration) {
      logGap(configuration.reason);
      return;
    }
    let receipts: AuditEvent[];
    try {
      receipts = receiptsFor(observation, configuration);
    } catch {
      logGap('invalid_receipt');
      return;
    }
    const { path } = configuration;
    const text = receipts.map(receipt => `${JSON.stringify(receipt)}\n`).join('');
    const write = async () => {
      try {
        await mkdir(dirname(path), { recursive: true });
        await appendFile(path, text, 'utf8');
      } catch {
        logGap('outbox_write_failed');
      }
    };
    // Automated tests run the write inline so the fixture outbox is complete when the response
    // resolves; a deployed request schedules it after the response.
    if (runtime.IS_IN_AUTOMATED_TEST) {
      await write();
      return;
    }
    try {
      after(() => write());
    } catch {
      logGap('scheduler_unavailable');
    }
  };
}

/**
 * Records the receipt for a prepared successful response, then returns that response. Every
 * caller commits and signs the returned credential before the response exists, so the receipt can
 * only describe a completed issuance.
 */
export async function withCredentialIssuanceReceipt<R extends Response>(
  response: R,
  observation: WebCredentialIssuanceObservation
): Promise<R> {
  const record = credentialIssuanceRecorder();
  if (record) await record(observation);
  return response;
}
