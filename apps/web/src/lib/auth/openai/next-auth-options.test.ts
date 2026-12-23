jest.mock('@/lib/after-response', () => ({ runAfterResponse: jest.fn() }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  effectiveMembershipRole: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store', () => ({
  OpenAiChatGptAuthorizationError: class OpenAiChatGptAuthorizationError extends Error {},
  markOpenAiChatGptNotEligible: jest.fn(),
  openAiChatGptPersonalOwner: jest.fn((kiloUserId: string) => ({
    kiloUserId,
    organizationId: null,
  })),
  openAiChatGptSharedServicesOwner: jest.fn((organizationId: string) => ({
    organizationId,
    scope: 'shared_services',
  })),
  saveOpenAiChatGptConnection: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/eligibility', () => ({
  OPENAI_CHATGPT_NOT_ELIGIBLE_MESSAGE: 'not eligible',
  probeOpenAiChatGptEligibility: jest.fn(),
}));

import { hosted_domain_specials } from '@kilocode/web-shared/lib/auth/constants';
import { OPENAI_ISSUER } from '@kilocode/web-shared/lib/auth/openai/config';
import {
  buildOpenAiAccountInfo,
  openAiChatGptConnectFailureUrl,
  openAiChatGptConnectOwner,
  openAiChatGptConnectRequiredRoles,
} from './chatgpt-connection';

describe('NextAuth ChatGPT connect contracts', () => {
  it('builds the same issuer-qualified account identity used by the standalone flow', () => {
    expect(
      buildOpenAiAccountInfo({
        id: 'subject-1',
        email: 'person@example.com',
        name: '',
        image: null,
      })
    ).toMatchObject({
      provider: 'openai',
      provider_account_id: `${OPENAI_ISSUER}#subject-1`,
      hosted_domain: hosted_domain_specials.openai,
      google_user_name: 'person',
      google_user_image_url: '',
    });
  });

  it('requires owner/admin only for shared-services connects', () => {
    expect(openAiChatGptConnectRequiredRoles('shared_services')).toEqual(['owner', 'admin']);
    expect(openAiChatGptConnectRequiredRoles(undefined)).toBeUndefined();
  });

  it('derives the owner from the signed linking session scope', () => {
    expect(openAiChatGptConnectOwner({ kiloUserId: 'user-1' })).toEqual({
      kiloUserId: 'user-1',
      organizationId: null,
    });
    expect(
      openAiChatGptConnectOwner({
        kiloUserId: 'user-1',
        organizationId: 'org-1',
        chatGptScope: 'shared_services',
      })
    ).toEqual({ organizationId: 'org-1', scope: 'shared_services' });
  });

  it('keeps the organization BYOK failure redirect contract unchanged', () => {
    expect(openAiChatGptConnectFailureUrl('org-1', 'LINKING-FAILED')).toBe(
      '/organizations/org-1/byok?openai_error=LINKING-FAILED'
    );
  });
});
