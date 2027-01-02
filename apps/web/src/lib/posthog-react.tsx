'use client';

import type posthog from 'posthog-js';
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';

export type PostHogClient = typeof posthog;

type PostHogContextValue = { client: PostHogClient };

const fallbackClient = new Proxy(
  {},
  {
    get(_target, property) {
      if (property === 'then') return undefined;
      if (property === '__loaded') return false;
      if (property === 'isFeatureEnabled' || property === 'getFeatureFlag') {
        return () => undefined;
      }
      if (property === 'getFeatureFlagResult' || property === 'getFeatureFlagPayload') {
        return () => undefined;
      }
      if (property === 'getActiveFlags') return () => [];
      if (property === 'onFeatureFlags') return () => () => {};
      return () => undefined;
    },
  }
) as PostHogClient;

const PostHogContext = createContext<PostHogContextValue>({ client: fallbackClient });

export function PostHogProvider({
  children,
  client,
}: {
  children?: ReactNode;
  client: PostHogClient;
}) {
  const value = useMemo(() => ({ client }), [client]);
  return <PostHogContext.Provider value={value}>{children}</PostHogContext.Provider>;
}

export function usePostHog(): PostHogClient {
  return useContext(PostHogContext).client;
}

export function useFeatureFlagEnabled(flag: string): boolean | undefined {
  const client = usePostHog();
  const [enabled, setEnabled] = useState<boolean | undefined>(() => {
    const value = client.isFeatureEnabled?.(flag);
    return typeof value === 'boolean' ? value : undefined;
  });

  useEffect(() => {
    const update = () => {
      const value = client.isFeatureEnabled?.(flag);
      setEnabled(typeof value === 'boolean' ? value : undefined);
    };
    update();
    const unsubscribe = client.onFeatureFlags?.(update);
    return () => {
      if (typeof unsubscribe === 'function') unsubscribe();
    };
  }, [client, flag]);

  return enabled;
}

export function useFeatureFlagVariantKey(flag: string): string | boolean | undefined {
  const client = usePostHog();
  const [variant, setVariant] = useState<string | boolean | undefined>(() =>
    client.getFeatureFlag?.(flag)
  );

  useEffect(() => {
    const update = () => {
      setVariant(client.getFeatureFlag?.(flag));
    };
    update();
    const unsubscribe = client.onFeatureFlags?.(update);
    return () => {
      if (typeof unsubscribe === 'function') unsubscribe();
    };
  }, [client, flag]);

  return variant;
}

export function useFeatureFlagPayload(flag: string): unknown {
  const client = usePostHog();
  const [payload, setPayload] = useState<unknown>(
    () => client.getFeatureFlagResult?.(flag, { send_event: false })?.payload
  );

  useEffect(() => {
    const update = () => {
      setPayload(client.getFeatureFlagResult?.(flag, { send_event: false })?.payload);
    };
    update();
    const unsubscribe = client.onFeatureFlags?.(update);
    return () => {
      if (typeof unsubscribe === 'function') unsubscribe();
    };
  }, [client, flag]);

  return payload;
}

export function useFeatureFlagResult(flag: string): { payload?: unknown } | undefined {
  const client = usePostHog();
  const [result, setResult] = useState<{ payload?: unknown } | undefined>(() =>
    client.getFeatureFlagResult?.(flag)
  );

  useEffect(() => {
    const update = () => {
      setResult(client.getFeatureFlagResult?.(flag));
    };
    update();
    const unsubscribe = client.onFeatureFlags?.(update);
    return () => {
      if (typeof unsubscribe === 'function') unsubscribe();
    };
  }, [client, flag]);

  return result;
}

export function useActiveFeatureFlags(): string[] {
  const client = usePostHog();
  const [flags, setFlags] = useState<string[]>(() => client.featureFlags?.getFlags?.() ?? []);

  useEffect(() => {
    const update = () => {
      setFlags(client.featureFlags?.getFlags?.() ?? []);
    };
    update();
    const unsubscribe = client.onFeatureFlags?.(update);
    return () => {
      if (typeof unsubscribe === 'function') unsubscribe();
    };
  }, [client]);

  return flags;
}
