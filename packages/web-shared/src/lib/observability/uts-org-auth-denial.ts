import { captureMessage } from '@sentry/nextjs';

export const UTS_ORG_AUTH_DENIAL_MESSAGE =
  'UTS bearer refused: no qualifying organization membership';
export const UTS_ORG_AUTH_DENIAL_TAGS = {
  source: 'org_auth',
  uts_org_auth_denial: 'true',
} as const;

export function captureUtsOrgMembershipDenial(): void {
  captureMessage(UTS_ORG_AUTH_DENIAL_MESSAGE, {
    level: 'warning',
    tags: { ...UTS_ORG_AUTH_DENIAL_TAGS },
  });
}
