import { TRPCError } from '@trpc/server';
import {
  admitsSsoPolicy,
  browserSsoProof,
  interactiveSsoProof,
  type EffectiveOrganizationSsoPolicy,
} from '@kilocode/app-shared/organizations/sso-policy';
import type { InteractiveOrganizationSsoContext } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';

export type MockSsoPolicyState = EffectiveOrganizationSsoPolicy | 'error';

export const DEFAULT_SSO_POLICY: EffectiveOrganizationSsoPolicy = {
  status: 'not_required',
  organizationId: 'org_1',
};

export const REQUIRED_SSO_POLICY: EffectiveOrganizationSsoPolicy = {
  status: 'required',
  organizationId: 'org_1',
  source: 'self',
  sourceOrganizationId: 'org_1',
  domains: ['example.com'],
  workosOrganizationId: 'org_workos_1',
};

export function createMockAssertOrganizationSso(getPolicy: () => MockSsoPolicyState) {
  return jest.fn(async (ctx: InteractiveOrganizationSsoContext, organizationId: string) => {
    const mockSsoPolicy = getPolicy();
    if (mockSsoPolicy === 'error') {
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Organization SSO policy is unavailable',
      });
    }
    const policy = mockSsoPolicy;
    const utsSso = ctx.utsInteractiveSso;
    let admitted: boolean;
    if (ctx.userBearerFamily !== 'uts' || utsSso === undefined) {
      if (ctx.browserSso === undefined) return;
      admitted = admitsSsoPolicy(
        policy,
        browserSsoProof({
          kiloSourceOrganizationId: ctx.browserSso.ssoOrganizationId,
          workosOrganizationId: ctx.browserSso.workosOrganizationId,
        })
      );
    } else {
      admitted = admitsSsoPolicy(
        policy,
        interactiveSsoProof({
          amr: utsSso.amr,
          tokenOrganizationId: ctx.signedOrganizationId,
          ...(utsSso.ssoOrganizationId !== undefined && {
            workosOrganizationId: utsSso.ssoOrganizationId,
          }),
        })
      );
    }
    if (!admitted) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: `This organization requires SSO sign-in (${organizationId})`,
      });
    }
  });
}
