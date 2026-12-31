import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as CodeReviewShared from '@kilocode/app-shared/code-review';

import type * as ProviderCatalog from '@/lib/integrations/provider-catalog';
import { connectCardOffer } from './repository-provider-copy';

const catalog = vi.hoisted(() => ({
  connectRoles: new Set<string>(),
  bitbucketScopes: 'org' as 'all' | 'org',
}));

vi.mock('@kilocode/app-shared/code-review', async importOriginal => {
  const actual = await importOriginal<typeof CodeReviewShared>();
  return {
    ...actual,
    CODE_REVIEW_PLATFORM_CAPABILITIES: {
      ...actual.CODE_REVIEW_PLATFORM_CAPABILITIES,
      bitbucket: {
        ...actual.CODE_REVIEW_PLATFORM_CAPABILITIES.bitbucket,
        get scopes() {
          return catalog.bitbucketScopes;
        },
      },
      github: { ...actual.CODE_REVIEW_PLATFORM_CAPABILITIES.github, scopes: 'org' },
    },
  };
});

vi.mock('@/lib/integrations/provider-catalog', async importOriginal => {
  const actual = await importOriginal<typeof ProviderCatalog>();
  return {
    ...actual,
    canManageProvider: (input: Parameters<typeof actual.canManageProvider>[0]) => {
      if (input.provider === 'bitbucket' && input.action === 'connect') {
        return catalog.connectRoles.has(input.role ?? '');
      }
      return actual.canManageProvider(input);
    },
  };
});

describe('connectCardOffer shared catalog gating', () => {
  beforeEach(() => {
    catalog.connectRoles.clear();
    catalog.bitbucketScopes = 'org';
  });

  it('follows the shared platform capability scopes', () => {
    catalog.bitbucketScopes = 'all';
    expect(connectCardOffer('bitbucket', 'member')).toEqual({
      offersAction: true,
      noteKey: undefined,
      compactNoteKey: undefined,
      compactContextKey: undefined,
    });
    expect(connectCardOffer('github', 'member')).toMatchObject({ offersAction: false });
  });

  it('follows the provider catalog connect roles', () => {
    catalog.connectRoles.add('member');
    expect(connectCardOffer('bitbucket', 'member').offersAction).toBe(true);

    catalog.connectRoles.clear();
    expect(connectCardOffer('bitbucket', 'owner')).toMatchObject({
      offersAction: false,
      noteKey: 'prReview.connect.bitbucketAdminOnlyDescription',
    });
  });

  it('keeps the action available until the role resolves', () => {
    expect(connectCardOffer('bitbucket', undefined)).toEqual({
      offersAction: true,
      noteKey: 'agentChat.newSession.bitbucketOrganizationsOnly',
      compactNoteKey: 'agentChat.newSession.bitbucketOrganizationsOnly',
      compactContextKey: undefined,
    });
  });
});
