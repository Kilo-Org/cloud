import type { PostHog } from 'posthog-js/dist/module.no-external';

const POSTHOG_API_HOST = 'https://us.i.posthog.com';

// Exact MV3-safe init option set from the plan (key order sorted for lint).
const POSTHOG_INIT_OPTIONS = {
  advanced_disable_flags: true,
  api_host: POSTHOG_API_HOST,
  autocapture: false,
  capture_pageleave: false,
  capture_pageview: false,
  disable_external_dependency_loading: true,
  disable_session_recording: true,
  persistence: 'localStorage',
} as const;

/** Build-time PostHog project key; when VITE_POSTHOG_API_KEY is unset or blank, analytics is disabled at runtime. */
export const readApiKey = (): string | undefined => {
  const key = import.meta.env.VITE_POSTHOG_API_KEY;
  return key !== undefined && key.trim().length > 0 ? key.trim() : undefined;
};

export type PostHogClientConstructor = new () => PostHog;

/**
 * Dynamically loads the PostHog SDK.
 *
 * The normal sign-in path calls this only after the analytics consent,
 * environment, API-key, and identity gates have passed. However,
 * `resetAnalyticsUser` also loads it on its stale-identity scrub path whenever
 * an API key is configured and no active identity exists, without checking the
 * consent, environment, or Firefox permission gates. That exception lets reset
 * clear stale `ph_*` localStorage identity even when a newer sign-in is gated off.
 */
export const loadPostHogClientFactory = async (): Promise<PostHogClientConstructor> => {
  const { PostHog: PostHogClient } = await import('posthog-js/dist/module.no-external');
  return PostHogClient;
};

export const initPostHogClient = (
  PostHogClient: PostHogClientConstructor,
  apiKey: string
): PostHog => {
  const client = new PostHogClient();
  client.init(apiKey, { ...POSTHOG_INIT_OPTIONS });
  return client;
};

export const createPostHogClient = async (apiKey: string): Promise<PostHog> => {
  const PostHogClient = await loadPostHogClientFactory();
  return initPostHogClient(PostHogClient, apiKey);
};
