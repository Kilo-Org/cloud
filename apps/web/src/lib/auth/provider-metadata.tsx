import { AppleLogo } from '@/components/auth/AppleLogo';
import { AnacondaLogo } from '@/components/auth/AnacondaLogo';
import { DiscordLogo } from '@/components/auth/DiscordLogo';
import { GitHubLogo } from '@/components/auth/GitHubLogo';
import { GitLabLogo } from '@/components/auth/GitLabLogo';
import { GoogleLogo } from '@/components/auth/GoogleLogo';
import { LinkedInLogo } from '@/components/auth/LinkedInLogo';
import { OpenAILogo } from '@/components/auth/OpenAILogo';
import { ClaudeLogo } from '@/components/auth/ClaudeLogo';
import { KeyRound, Mail, SquareUserRound } from 'lucide-react';
import React, { type JSX } from 'react';
import * as z from 'zod';
import { UTS_OAUTH_PROVIDER_DISPLAY_NAMES } from '@kilocode/uts-contracts';
import { AUTH_PROVIDER_IDS, type AuthProviderId } from '@kilocode/app-shared/auth';

type ProviderMetadata = Readonly<{
  id: AuthProviderId;
  name: string;
  icon: JSX.Element;
  signInLabel?: string;
}>;

const fakeLoginIcon = (
  <span role="img" aria-label="Test account">
    🧪
  </span>
);

// Exhaustive over the shared provider-id contract: a provider id cannot exist
// without metadata, and metadata cannot name an id the server does not accept.
const AuthProviderMetadata = {
  anaconda: { name: UTS_OAUTH_PROVIDER_DISPLAY_NAMES.anaconda, icon: <AnacondaLogo /> },
  email: { name: 'Email', icon: <Mail /> },
  apple: { name: UTS_OAUTH_PROVIDER_DISPLAY_NAMES.apple, icon: <AppleLogo /> },
  openai: {
    name: UTS_OAUTH_PROVIDER_DISPLAY_NAMES.openai,
    signInLabel: 'Continue with ChatGPT',
    icon: <OpenAILogo />,
  },
  google: { name: UTS_OAUTH_PROVIDER_DISPLAY_NAMES.google, icon: <GoogleLogo /> },
  github: { name: UTS_OAUTH_PROVIDER_DISPLAY_NAMES.github, icon: <GitHubLogo /> },
  gitlab: {
    name: UTS_OAUTH_PROVIDER_DISPLAY_NAMES.gitlab,
    icon: <GitLabLogo className="size-5" />,
  },
  linkedin: { name: UTS_OAUTH_PROVIDER_DISPLAY_NAMES.linkedin, icon: <LinkedInLogo /> },
  discord: { name: UTS_OAUTH_PROVIDER_DISPLAY_NAMES.discord, icon: <DiscordLogo /> },
  claude: {
    name: UTS_OAUTH_PROVIDER_DISPLAY_NAMES.anthropic,
    signInLabel: 'Continue with Claude',
    icon: <ClaudeLogo />,
  },
  'fake-login': { name: 'Test Account', icon: fakeLoginIcon },
  workos: { name: 'Enterprise SSO', icon: <SquareUserRound /> },
  // Passkeys are not an OAuth account to link or unlink: they are listed and
  // managed by the passkey settings UI, so `isLinkableAuthProvider` excludes
  // this id. The metadata entry is what lets the shared provider-id union
  // (`AuthProviderId`) resolve a passkey name and icon.
  passkey: { name: 'Passkey', icon: <KeyRound /> },
} as const satisfies Record<AuthProviderId, Omit<ProviderMetadata, 'id'>>;

const AllAuthProviders: readonly ProviderMetadata[] = AUTH_PROVIDER_IDS.map(id => ({
  id,
  ...AuthProviderMetadata[id],
}));

export const AuthProviderIdSchema = z.enum(AUTH_PROVIDER_IDS);

// Subset offered for OAuth sign-in: every provider except SSO, email, passkeys
// and the dev-only one.
const isLinkableAuthProvider = (p: ProviderMetadata) =>
  p.id !== 'workos' && p.id !== 'fake-login' && p.id !== 'email' && p.id !== 'passkey';

export const LinkableAuthProviders = [...AllAuthProviders.filter(isLinkableAuthProvider)] as const;
export const OAuthProviderIds = [...LinkableAuthProviders.map(p => p.id)] as const;
export const ProdNonSSOAuthProviders = [...LinkableAuthProviders.map(p => p.id), 'email'] as const;

// Providers whose callback does not carry the web session that started an
// account link and have no completion bounce. Apple used to be listed here:
// its callback now parks an explicit pending link and completes it on a
// same-site route that carries the session, so it is linkable.
const LinkSessionUnavailableProviderIds = [] as const satisfies readonly AuthProviderId[];

// The providers a person may start an account link for. Every link start reads
// this list, not only the `/connected-accounts` offer: the organization BYOK
// card and the shared-services ChatGPT connect start a link through the same
// predicate.
export const AccountLinkingProviders = [
  ...LinkableAuthProviders.filter(p => !LinkSessionUnavailableProviderIds.some(id => id === p.id)),
] as const;

const AccountLinkingProviderIds = new Set<string>(AccountLinkingProviders.map(p => p.id));

/** Whether a person may start an account link for `provider`. */
export const isAccountLinkingProvider = (provider: AuthProviderId): boolean =>
  AccountLinkingProviderIds.has(provider);

// All auth methods (excludes fake-login, used for sign-in hints)
// This is the same as all providers except fake-login
const isAuthMethod = (p: ProviderMetadata) => p.id !== 'fake-login';
export const AllAuthMethodIds = [...AllAuthProviders.filter(isAuthMethod).map(p => p.id)] as const;
export type AuthMethod = Exclude<AuthProviderId, 'fake-login'>;

const byId = Object.fromEntries(AllAuthProviders.map(p => [p.id, p]));
export const getProviderById = (provider: AuthProviderId): ProviderMetadata => byId[provider];
