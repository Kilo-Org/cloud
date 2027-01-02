import { useCallback, useEffect, useRef, useState } from 'react';
import { launchConnectGateBrowser } from './connect-gate-platform';

type ConnectGateBrowserLaunchOptions = {
  /** Resolves the URL to open; may do async preparation (mutation, hand-off) first. */
  resolveUrl: () => Promise<string>;
  /** The browser failed to open: tell the user instead of leaving the CTA inert. */
  onOpenFailure: () => void;
  /** Runs when the user returns from the browser; awaited by the flow. */
  onReturn: () => Promise<void>;
  /** Reports a preparation or flow failure; omitted when another handler owns it. */
  onFailure?: () => void;
};

/**
 * Owns the abortable browser-launch lifecycle shared by the connect gates:
 * the connecting flag, the current attempt's abort controller, unmount cleanup,
 * superseding the prior attempt on retry, and the aborted-guarded reset.
 */
export function useConnectGateBrowserLaunch() {
  const [connecting, setConnecting] = useState(false);
  const connectAbort = useRef<AbortController | null>(null);
  useEffect(() => () => connectAbort.current?.abort(), []);

  const abort = useCallback(() => {
    connectAbort.current?.abort();
    connectAbort.current = null;
    setConnecting(false);
  }, []);

  const launch = useCallback(
    async ({ resolveUrl, onOpenFailure, onReturn, onFailure }: ConnectGateBrowserLaunchOptions) => {
      // A retry supersedes the attempt still waiting: abort it first, so its
      // late report cannot speak for this one or clear the new attempt's busy
      // state.
      connectAbort.current?.abort();
      const controller = new AbortController();
      connectAbort.current = controller;
      const isAborted = () => controller.signal.aborted;
      setConnecting(true);
      try {
        const url = await resolveUrl();
        if (isAborted()) {
          return;
        }
        await launchConnectGateBrowser(url, {
          signal: controller.signal,
          onOpenFailure,
          onReturn,
        });
      } catch {
        if (!isAborted()) {
          onFailure?.();
        }
      } finally {
        if (!isAborted()) {
          setConnecting(false);
        }
      }
    },
    []
  );

  return { connecting, launch, abort };
}
