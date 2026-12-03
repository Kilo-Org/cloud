import 'server-only';
import { z } from 'zod';
import {
  GuidedClaimRequestSchema,
  UTS_ENDPOINTS,
  UTS_GUIDED_RESUME_PATH,
  UTS_GUIDED_WEB_PATH,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { utsBrowserSessionEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';

export const MOVE_ACCOUNT_PATH = UTS_GUIDED_WEB_PATH;
export const GUIDED_FINISH_PATH = `${MOVE_ACCOUNT_PATH}/finish`;
export const GUIDED_PREVIOUS_PATH = `${MOVE_ACCOUNT_PATH}/previous`;
export const GUIDED_SIGNUP_PATH = `${MOVE_ACCOUNT_PATH}/signup`;
export const GUIDED_ENROLLMENT_RESUME_PATH = `${GUIDED_SIGNUP_PATH}/resume`;

export const guidedFlowIdSchema = z.uuid();

export function guidedPagePath(path: string, flowId?: string) {
  return flowId ? `${path}?${new URLSearchParams({ flow: flowId })}` : path;
}

export function guidedPreviousSignInPath(flowId?: string) {
  return guidedPagePath(GUIDED_PREVIOUS_PATH, flowId);
}
export function guidedFlowIdFromReturn(path: string | null | undefined): string | undefined {
  const direct = guidedLegacyIntent(path)?.flow ?? undefined;
  if (direct || !path) return direct;
  const parsed = URL.parse(path, 'http://localhost');
  if (parsed?.pathname !== '/users/after-sign-in') return undefined;
  return guidedLegacyIntent(parsed.searchParams.get('callbackPath'))?.flow ?? undefined;
}

export function guidedLegacyIntent(path: string | null | undefined) {
  if (guidedMigrationEnvironment() === null || !path) return null;
  const parsed = URL.parse(path, 'http://localhost');
  if (parsed?.origin !== 'http://localhost' || parsed.hash) return null;
  const [rawFlow, duplicate] = parsed.searchParams.getAll('flow');
  const flow = rawFlow === undefined ? null : guidedFlowIdSchema.safeParse(rawFlow).data;
  if (flow === undefined || duplicate !== undefined) return null;
  if (parsed.pathname === MOVE_ACCOUNT_PATH) return { kind: 'previous' as const, flow };
  if (parsed.pathname === GUIDED_SIGNUP_PATH) return { kind: 'enroll' as const, flow };
  return null;
}

/**
 * The environment whose UTS issuer serves the guided account migration: wherever this deployment
 * starts UTS browser sign-ins (`UTS_BROWSER_SESSIONS=on`), the switch the issuer reads too.
 */
export function guidedMigrationEnvironment() {
  return utsBrowserSessionEnvironment();
}

export function guidedResumeUrl(environment: UtsEnvironment): string {
  return new URL(UTS_GUIDED_RESUME_PATH, UTS_ENDPOINTS[environment].issuer).href;
}

export function guidedCompletionToken(value: string | null | undefined): string | null {
  return GuidedClaimRequestSchema.shape.completion_token.safeParse(value).data ?? null;
}

export function guidedCompletionCookie(environment: UtsEnvironment, flowId?: string) {
  const secure = environment !== 'development';
  return {
    name: `${secure ? '__Host-' : ''}kilo-guided-completion${flowId ? `-${flowId}` : ''}`,
    options: { secure, httpOnly: true, sameSite: 'lax', path: '/' } as const,
  };
}

export function guidedLegacyReturn(path: string | null | undefined): { flowId?: string } | null {
  if (!path || guidedMigrationEnvironment() === null) return null;
  const origin = 'http://localhost';
  const callback = URL.parse(path, origin);
  if (callback?.origin !== origin) return null;
  const target =
    callback.pathname === '/users/after-sign-in'
      ? URL.parse(callback.searchParams.get('callbackPath') ?? '', origin)
      : callback;
  if (target?.origin !== origin || target.pathname !== MOVE_ACCOUNT_PATH) return null;
  const [value, duplicate] = target.searchParams.getAll('flow');
  const flowId = duplicate === undefined ? guidedFlowIdSchema.safeParse(value).data : undefined;
  return flowId ? { flowId } : {};
}

export function guidedRefusalPath(
  result: 'another-method' | 'company-help' | 'failed',
  flowId?: string
): string {
  const query = new URLSearchParams({ result });
  if (flowId) query.set('flow', flowId);
  return `${MOVE_ACCOUNT_PATH}?${query}`;
}
