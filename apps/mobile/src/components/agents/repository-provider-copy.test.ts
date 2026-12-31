import type * as CodeReviewModule from '@kilocode/app-shared/code-review';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as ProviderCatalogModule from '@/lib/integrations/provider-catalog';

import { connectCardOffer } from './repository-provider-copy';

const mocks = vi.hoisted(() => ({
  capabilities: {
    github: { scopes: 'all' as 'all' | 'org' },
    gitlab: { scopes: 'all' as 'all' | 'org' },
    bitbucket: { scopes: 'org' as 'all' | 'org' },
  },
  canManage: vi.fn(() => true),
}));

vi.mock('@kilocode/app-shared/code-review', async importOriginal => {
  const actual = await importOriginal<typeof CodeReviewModule>();
  return {
    ...actual,
    CODE_REVIEW_PLATFORM_CAPABILITIES: mocks.capabilities,
  };
});

vi.mock('@/lib/integrations/provider-catalog', async importOriginal => {
  const actual = await importOriginal<typeof ProviderCatalogModule>();
  return {
    ...actual,
    canManageProvider: mocks.canManage,
  };
});

describe('connectCardOffer', () => {
  beforeEach(() => {
    mocks.capabilities.github.scopes = 'all';
    mocks.capabilities.gitlab.scopes = 'all';
    mocks.capabilities.bitbucket.scopes = 'org';
    mocks.canManage.mockReset();
    mocks.canManage.mockReturnValue(true);
  });

  it('derives organization-only gating only where the catalog and provider copy both support it', () => {
    mocks.capabilities.github.scopes = 'org';
    mocks.capabilities.bitbucket.scopes = 'all';

    expect(connectCardOffer('github', 'owner')).toEqual({
      offersAction: true,
      noteKey: undefined,
      compactNoteKey: undefined,
      compactContextKey: undefined,
    });
    expect(connectCardOffer('bitbucket', 'owner')).toEqual({
      offersAction: true,
      noteKey: undefined,
      compactNoteKey: undefined,
      compactContextKey: undefined,
    });
  });

  it('derives connect authority from canManageProvider', () => {
    mocks.canManage.mockReturnValue(false);

    expect(connectCardOffer('bitbucket', 'owner')).toEqual({
      offersAction: false,
      noteKey: 'prReview.connect.bitbucketAdminOnlyDescription',
      compactNoteKey: 'prReview.connect.bitbucketAdminOnlyDescription',
      compactContextKey: 'prReview.connect.bitbucketNotConnectedTitle',
    });
    expect(mocks.canManage).toHaveBeenCalledWith({
      provider: 'bitbucket',
      scope: 'organization',
      role: 'owner',
      action: 'connect',
    });

    mocks.canManage.mockReturnValue(true);
    expect(connectCardOffer('bitbucket', 'member')).toMatchObject({
      offersAction: true,
      noteKey: 'agentChat.newSession.bitbucketOrganizationsOnly',
    });
  });

  it('keeps the action offered with the organization-only note while the role is unresolved', () => {
    expect(connectCardOffer('bitbucket', undefined)).toEqual({
      offersAction: true,
      noteKey: 'agentChat.newSession.bitbucketOrganizationsOnly',
      compactNoteKey: 'agentChat.newSession.bitbucketOrganizationsOnly',
      compactContextKey: undefined,
    });
    expect(mocks.canManage).not.toHaveBeenCalled();
  });
});
