'use client';

import { atom } from 'jotai';

/**
 * True while the new-session panel is showing the repository-provider
 * onboarding empty state, where the base Cloud Agent route cannot start a
 * session. Scoped to the CloudAgentProvider store.
 */
export const repositoryProviderOnboardingActiveAtom = atom(false);
