import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { i18n } from '@/i18n';
import { knownServerErrorMessage } from '@/lib/server-error-copy';

/** What one sandbox service scan answers. */
type PreviewServices = inferRouterOutputs<MobileRouter>['cloudAgentNext']['listPreviewServices'];
type PreviewServicesStatus = PreviewServices['status'];
export type PreviewService = PreviewServices['services'][number];
export type PreviewUnavailableStatus = Exclude<PreviewServicesStatus, 'running'>;

/** The inclusive port range the worker's preview host accepts. */
const PREVIEW_PORT_MIN = 1024;
const PREVIEW_PORT_MAX = 65535;
const BASE_TEN_DIGITS = /^[0-9]+$/;

/**
 * Which control minted the preview URL in flight: a discovered service row or
 * the manual port form, each remembering its own port so only the initiator
 * paints a spinner when a manual port matches a discovered one.
 */
export type PreviewOpeningTarget =
  | { source: 'service'; port: number }
  | { source: 'manual'; port: number }
  | null;

/** One state the preview sheet paints. */
export type PreviewState =
  | { kind: 'loading' }
  | { kind: 'failed' }
  | { kind: 'unavailable'; status: PreviewUnavailableStatus }
  | { kind: 'empty' }
  | { kind: 'services'; services: PreviewService[] };

/**
 * Pick the state a sandbox service scan is in from its own readings. The tRPC
 * `queryOptions` result is typed as a settled success, so this selector takes
 * the same fields through the honest view (a promise that may still be pending,
 * a scan that may have failed). It is pure, so the stopped, not-ready and
 * unsupported answers are covered without a device.
 */
export function selectPreviewState(query: {
  data: PreviewServices | undefined;
  isError: boolean;
  isPending: boolean;
}): PreviewState {
  if (query.isPending) {
    return { kind: 'loading' };
  }
  if (query.isError || query.data === undefined) {
    return { kind: 'failed' };
  }
  const { status } = query.data;
  if (status !== 'running') {
    return { kind: 'unavailable', status };
  }
  if (query.data.services.length === 0) {
    return { kind: 'empty' };
  }
  return { kind: 'services', services: query.data.services };
}

/**
 * Parse a manually entered preview port. Only a trimmed base-10 integer inside
 * the worker's preview range is accepted; decimals, signs, exponent or hex
 * spellings and out-of-range values fail closed.
 */
export function parseManualPreviewPort(input: string): number | null {
  const trimmed = input.trim();
  if (trimmed === '' || !BASE_TEN_DIGITS.test(trimmed)) {
    return null;
  }
  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < PREVIEW_PORT_MIN || port > PREVIEW_PORT_MAX) {
    return null;
  }
  return port;
}

/** The localized sentence for a manual port outside the preview host range. */
export function manualPreviewPortErrorMessage(): string {
  return i18n.t('cloudAgent.preview.manualPortRangeError', {
    min: PREVIEW_PORT_MIN,
    max: PREVIEW_PORT_MAX,
  });
}

/**
 * Manual entry is refused only when discovery settled on a stopped or
 * unsupported sandbox. Loading, empty, failed and not-ready states all allow
 * the reader to name a port themselves.
 */
export function isManualPreviewUnavailable(state: PreviewState): boolean {
  return (
    state.kind === 'unavailable' &&
    (state.status === 'not_running' || state.status === 'unsupported')
  );
}

/**
 * The localized copy for a rejected preview open. A server refusal the app
 * knows keeps its catalog sentence; any other server or transport diagnostic
 * falls back to the shared generic line instead of reaching the toast raw.
 */
export function previewOpenErrorMessage(error: unknown): string {
  return knownServerErrorMessage(error) ?? i18n.t('common.somethingWentWrong');
}
