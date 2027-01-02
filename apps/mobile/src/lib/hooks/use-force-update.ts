import * as Application from 'expo-application';
import { onlineManager } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Platform } from 'react-native';

import { buildClientMetadataHeaders } from '@/lib/client-metadata';
import { API_BASE_URL } from '@/lib/config';
import { resolveForceUpdateState } from '@/lib/force-update-policy';
import { subscribeToForceUpdateRecheck } from '@/lib/force-update-signal';

const CHECK_SPACING_MS = 30_000;
const CHECK_TIMEOUT_MS = 5000;

export function useForceUpdate() {
  const [pollRequired, setPollRequired] = useState(false);
  const [isChecking, setIsChecking] = useState(true);
  const lastCheckAtRef = useRef(0);
  const inFlightRef = useRef<AbortController | null>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingRefusalRecheckRef = useRef(false);

  const check = useCallback((force = false): Promise<void> => {
    const run = async (shouldForce: boolean): Promise<void> => {
      if (!shouldForce && Date.now() - lastCheckAtRef.current < CHECK_SPACING_MS) {
        return;
      }
      // Single-flight: abort any in-flight check before starting a new one.
      // Refusal-driven rechecks are deferred while a check is in flight, so
      // only non-refusal triggers reach this abort with an active controller.
      inFlightRef.current?.abort();
      if (timeoutRef.current !== null) {
        clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
      }

      const controller = new AbortController();
      inFlightRef.current = controller;
      lastCheckAtRef.current = Date.now();

      const timeout = setTimeout(() => {
        controller.abort();
      }, CHECK_TIMEOUT_MS);
      timeoutRef.current = timeout;

      let settledActive = false;
      try {
        const response = await fetch(`${API_BASE_URL}/api/app/min-version`, {
          signal: controller.signal,
          // The client dimensions every other mobile request carries. Without
          // them the server's timing sampler treats this REST call as unknown
          // traffic and drops it, so the launch's only REST line goes missing.
          headers: { Accept: 'application/json', ...buildClientMetadataHeaders() },
        });
        const data = await response.json().catch(() => undefined);
        const state = resolveForceUpdateState(
          { ok: response.ok, data },
          Application.nativeApplicationVersion,
          Platform.OS === 'ios' ? 'ios' : 'android'
        );

        // A refusal received while this check was in flight supersedes its
        // result: the trailing forced check decides the state, so an older
        // up-to-date response cannot clear a block the refusal established.
        // An update-required result still raises the block, because a trailing
        // check that fails open must not lose it.
        if (state.kind === 'update-required') {
          setPollRequired(true);
        } else if (state.kind === 'up-to-date' && !pendingRefusalRecheckRef.current) {
          setPollRequired(false);
        }
        // 'unknown' → fail-open: leave pollRequired unchanged.
        setIsChecking(false);
      } catch {
        // Fail open — the client fails open on its own network error; the server
        // middleware (G1) is the fail-closed half.
        setIsChecking(false);
      } finally {
        clearTimeout(timeout);
        if (timeoutRef.current === timeout) {
          timeoutRef.current = null;
        }
        if (inFlightRef.current === controller) {
          inFlightRef.current = null;
          settledActive = true;
        }
      }

      if (!settledActive || !pendingRefusalRecheckRef.current) {
        return;
      }
      pendingRefusalRecheckRef.current = false;
      await run(true);
    };
    return run(force);
  }, []);

  useEffect(() => {
    void check();
  }, [check]);

  useEffect(
    () => () => {
      pendingRefusalRecheckRef.current = false;
      inFlightRef.current?.abort();
      inFlightRef.current = null;
      if (timeoutRef.current !== null) {
        clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
      }
      // StrictMode's effect replay runs this cleanup before re-running the
      // mount effect; reset the spacing timestamp so the replayed check
      // actually launches instead of being skipped.
      lastCheckAtRef.current = 0;
    },
    []
  );

  useEffect(() => {
    const subscription = AppState.addEventListener('change', nextState => {
      if (nextState === 'active') {
        void check();
      }
    });
    return () => {
      subscription.remove();
    };
  }, [check]);

  useEffect(
    () =>
      onlineManager.subscribe(online => {
        if (online) {
          void check();
        }
      }),
    [check]
  );

  useEffect(
    () =>
      subscribeToForceUpdateRecheck(() => {
        if (inFlightRef.current !== null) {
          pendingRefusalRecheckRef.current = true;
          return;
        }
        void check(true);
      }),
    [check]
  );

  return { updateRequired: pollRequired, isChecking };
}
