import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import { sshPackage } from '../native';
import { getIdleNotify, setIdleNotify, useIdleNotify } from './idle-notify';
import { type SshSessionPhase } from './types';

/** How long a shell stays quiet before the notification counts it as finished. */
const QUIET_MS = 5000;

type ToggleOwner = Readonly<{
  sessionId: string;
  shellId: string;
  enabled: boolean;
}>;

/**
 * Arms the one-shot "command finished" watch on the native shell while the
 * session asks for it, and keeps the JavaScript toggle aligned with the native
 * watch registry that outlives a reload. A reconnect opens a new shell, and the
 * watch is reconciled for that one.
 */
export function useIdleNotifyArming(
  sessionId: string,
  shellId: string | null,
  phase: SshSessionPhase['kind'] | null
): void {
  const { t } = useTranslation();
  const enabled = useIdleNotify(sessionId);
  const connected = phase === 'connected';
  const previousToggle = useRef<ToggleOwner | null>(null);
  const localChange = useRef(0);

  // Native owns whether a watch is armed. Reconcile a reloaded runtime that
  // still has a live watch so the toggle reflects it instead of starting off.
  // Any local toggle while the load is pending invalidates the stale read.
  useEffect(() => {
    if (shellId === null) {
      return undefined;
    }
    let cancelled = false;
    const isCancelled = () => cancelled;
    const enabledAtStart = getIdleNotify(sessionId);
    const changeAtStart = localChange.current;
    void (async () => {
      try {
        const ssh = await sshPackage();
        if (
          isCancelled() ||
          localChange.current !== changeAtStart ||
          getIdleNotify(sessionId) !== enabledAtStart
        ) {
          return;
        }
        if (ssh.isIdleNotifyArmed(shellId)) {
          setIdleNotify(sessionId, true);
        }
      } catch {
        // A build without the module has no shell to watch.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sessionId, shellId]);

  useEffect(() => {
    if (shellId === null) {
      previousToggle.current = null;
      return undefined;
    }

    const previous = previousToggle.current;
    let shouldCancel = false;
    if (previous?.sessionId === sessionId && previous.shellId === shellId) {
      if (previous.enabled !== enabled) {
        localChange.current += 1;
      }
      shouldCancel = previous.enabled && !enabled;
    }
    previousToggle.current = { sessionId, shellId, enabled };

    if (!enabled) {
      if (!shouldCancel) {
        return undefined;
      }
      void (async () => {
        try {
          const ssh = await sshPackage();
          if (getIdleNotify(sessionId)) {
            return;
          }
          ssh.cancelIdleNotify(shellId);
        } catch {
          // A build without the module has no shell to watch.
        }
      })();
      return undefined;
    }

    if (!connected) {
      return undefined;
    }

    let cancelled = false;
    const isCancelled = () => cancelled;
    let subscription: { remove(): void } | null = null;

    void (async () => {
      try {
        const ssh = await sshPackage();
        if (isCancelled()) {
          return;
        }
        const arm = () => {
          if (isCancelled() || !getIdleNotify(sessionId) || ssh.isIdleNotifyArmed(shellId)) {
            return;
          }
          ssh.notifyWhenIdle(shellId, QUIET_MS, {
            title: t('ssh.session.commandFinished'),
          });
        };
        arm();
        if (isCancelled()) {
          return;
        }
        subscription = ssh.addSshListener('onCommandFinished', notice => {
          if (notice.shellId === shellId) {
            arm();
          }
        });
      } catch {
        // A build without the module has no shell to watch.
      }
    })();

    return () => {
      cancelled = true;
      subscription?.remove();
    };
  }, [enabled, connected, sessionId, shellId, t]);
}
