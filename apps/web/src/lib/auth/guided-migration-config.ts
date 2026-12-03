import 'server-only';
import { z } from 'zod';
import {
  GuidedClaimRequestSchema,
  UTS_ENDPOINTS,
  UTS_GUIDED_RESUME_PATH,
  UTS_GUIDED_WEB_PATH,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { utsBrowserSessionServingEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';

export const MOVE_ACCOUNT_PATH = UTS_GUIDED_WEB_PATH;
export const GUIDED_FINISH_PATH = `${MOVE_ACCOUNT_PATH}/finish`;
export const PREVIOUS_SIGN_IN_PATH = `/users/sign_in?callbackPath=${encodeURIComponent(MOVE_ACCOUNT_PATH)}`;

export const guidedFlowIdSchema = z.uuid();

export function guidedPagePath(path: string, flowId?: string) {
  return flowId ? `${path}?${new URLSearchParams({ flow: flowId })}` : path;
}

export function guidedPreviousSignInPath(flowId?: string) {
  return `/users/sign_in?${new URLSearchParams({ callbackPath: guidedPagePath(MOVE_ACCOUNT_PATH, flowId) })}`;
}

export function guidedMigrationEnvironment() {
  return process.env.UTS_GUIDED_ACCOUNT_MIGRATION === 'on'
    ? utsBrowserSessionServingEnvironment()
    : null;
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
  result: 'another-method' | 'company-help',
  flowId?: string
): string {
  const query = new URLSearchParams({ result });
  if (flowId) query.set('flow', flowId);
  return `${MOVE_ACCOUNT_PATH}?${query}`;
}
