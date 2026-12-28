'use client';

import { useCallback } from 'react';
import { useSearchParams } from 'next/navigation';
import type { SettingsSection } from './CloudAgentSettingsDialog';

export type SettingsDeepLink = {
  open: boolean;
  initialSection: SettingsSection;
};

/**
 * Resolves the `settings` query into an open state and initial tab. An empty
 * value (`?settings`) is treated as the General tab.
 */
export function resolveSettingsDeepLink(settings: string | null): SettingsDeepLink {
  if (settings === '' || settings === 'general') return { open: true, initialSection: 'general' };
  if (settings === 'environments') return { open: true, initialSection: 'environments' };
  if (settings === 'profiles') return { open: true, initialSection: 'profiles' };
  if (settings === 'personal-profiles') return { open: true, initialSection: 'personal-profiles' };
  if (settings === 'sidebar') return { open: true, initialSection: 'sidebar' };
  if (settings === 'compute') return { open: true, initialSection: 'compute' };
  if (settings === 'preferences') return { open: true, initialSection: 'preferences' };
  return { open: false, initialSection: 'general' };
}

/**
 * Keeps the `settings` query in sync with the settings dialog. Every entry
 * point into the dialog uses this so opening, switching tabs, and closing all
 * produce the same shareable URL.
 */
export function useCloudAgentSettingsDeepLink() {
  const searchParams = useSearchParams();
  const { open, initialSection } = resolveSettingsDeepLink(searchParams.get('settings'));

  const setSection = useCallback((section: SettingsSection) => {
    const url = new URL(window.location.href);
    url.searchParams.set('settings', section);
    window.history.replaceState(
      window.history.state,
      '',
      `${url.pathname}${url.search}${url.hash}`
    );
  }, []);

  const clearSection = useCallback(() => {
    const url = new URL(window.location.href);
    if (!url.searchParams.has('settings')) return;
    url.searchParams.delete('settings');
    window.history.replaceState(
      window.history.state,
      '',
      `${url.pathname}${url.search}${url.hash}`
    );
  }, []);

  return { open, initialSection, setSection, clearSection };
}
