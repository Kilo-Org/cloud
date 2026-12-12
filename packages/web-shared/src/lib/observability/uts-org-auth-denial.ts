import 'server-only';
import { captureEvent, type EventHint } from '@sentry/nextjs';

export const UTS_ORG_AUTH_DENIAL_MESSAGE =
  'UTS bearer refused: no qualifying organization membership';
const UTS_ORG_AUTH_DENIAL_TAGS = {
  source: 'org_auth',
  uts_org_auth_denial: 'true',
} as const;

// Next.js can evaluate instrumentation and route modules in different bundles in one process.
const denialGlobal: typeof globalThis & { __kilocodeUtsOrgAuthDenialHint?: symbol } = globalThis;
const UTS_ORG_AUTH_DENIAL_HINT = (denialGlobal.__kilocodeUtsOrgAuthDenialHint ??= Symbol());

const ROUTE_TEMPLATES = [
  '/api/organizations/[id]/defaults',
  '/api/organizations/[id]/browser-policy',
  '/api/organizations/[id]/guardrails',
  '/api/organizations/[id]/modes',
] as const;

function isRouteTemplate(value: unknown): value is (typeof ROUTE_TEMPLATES)[number] {
  return ROUTE_TEMPLATES.some(routeTemplate => routeTemplate === value);
}

export function captureUtsOrgMembershipDenial(routeTemplate?: string | null): void {
  captureEvent(
    {
      message: UTS_ORG_AUTH_DENIAL_MESSAGE,
      level: 'warning',
      tags: { ...UTS_ORG_AUTH_DENIAL_TAGS },
    },
    {
      data: {
        utsOrgMembershipDenial: UTS_ORG_AUTH_DENIAL_HINT,
        ...(isRouteTemplate(routeTemplate) && { routeTemplate }),
      },
    }
  );
}

export function getUtsOrgMembershipDenialTags(hint: EventHint) {
  const data: unknown = hint.data;
  if (
    typeof data !== 'object' ||
    data === null ||
    !('utsOrgMembershipDenial' in data) ||
    data.utsOrgMembershipDenial !== UTS_ORG_AUTH_DENIAL_HINT
  ) {
    return null;
  }

  return {
    ...UTS_ORG_AUTH_DENIAL_TAGS,
    ...('routeTemplate' in data &&
      isRouteTemplate(data.routeTemplate) && { route_template: data.routeTemplate }),
  };
}
