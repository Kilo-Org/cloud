import { type SftpEntry } from '../../../../modules/kilo-ssh/src';
import { useCallback, useEffect, useRef, useState } from 'react';

import { type Cancellation } from '../cancellation';
import { nativeErrorCode, sshPackage } from '../native';
import { resolveHomeDirectory } from './paths';

export type SftpBrowserPhase =
  | { readonly kind: 'waiting' }
  | { readonly kind: 'opening' }
  | { readonly kind: 'ready' }
  | { readonly kind: 'error'; readonly code: string };

export type SftpBrowser = Readonly<{
  phase: SftpBrowserPhase;
  /** The directory on screen; null until the home directory resolved. */
  path: string | null;
  entries: readonly SftpEntry[];
  /** A pull-to-refresh or a navigation is waiting on the server. */
  loading: boolean;
  refreshing: boolean;
  /** The SFTP channel, for the transfer store; null until it opened. */
  sftpId: string | null;
  open: (path: string) => void;
  refresh: () => void;
}>;

type BrowserState = Readonly<{
  phase: SftpBrowserPhase;
  path: string | null;
  entries: readonly SftpEntry[];
  loading: boolean;
  refreshing: boolean;
  channel: string | null;
}>;

const INITIAL_STATE: BrowserState = {
  phase: { kind: 'waiting' },
  path: null,
  entries: [],
  loading: false,
  refreshing: false,
  channel: null,
};

/**
 * An SFTP channel on the session's connection, and the directory it shows.
 *
 * The channel lives on the connection, not on this screen: a session that
 * reconnects gets a new native session id, so the browser opens a fresh channel
 * and resolves the home directory again.
 */
export function useSftpBrowser(connectionId: string | null): SftpBrowser {
  const [state, setState] = useState<BrowserState>(INITIAL_STATE);
  // Every list carries the request it belongs to, so an answer for a directory
  // the person already left cannot replace the one on screen.
  const requestRef = useRef(0);
  const requestedPathRef = useRef<string | null>(null);

  const list = useCallback(async (channel: string, target: string, mode: 'open' | 'refresh') => {
    requestedPathRef.current = target;
    requestRef.current += 1;
    const request = requestRef.current;
    setState(previous => ({
      ...previous,
      phase: { kind: 'ready' },
      loading: mode === 'open',
      refreshing: mode === 'refresh',
    }));
    try {
      const ssh = await sshPackage();
      const listed = await ssh.listDirectory(channel, target);
      if (requestRef.current !== request) {
        return;
      }
      setState(previous => ({ ...previous, entries: listed, path: target }));
    } catch (error) {
      if (requestRef.current !== request) {
        return;
      }
      setState(previous => ({
        ...previous,
        phase: { kind: 'error', code: nativeErrorCode(error) ?? 'Protocol' },
      }));
    } finally {
      if (requestRef.current === request) {
        setState(previous => ({ ...previous, loading: false, refreshing: false }));
      }
    }
  }, []);

  useEffect(() => {
    requestRef.current += 1;
    requestedPathRef.current = null;
    setState(INITIAL_STATE);
    if (connectionId === null) {
      return undefined;
    }
    const opening: Cancellation = { cancelled: false };
    setState(previous => ({ ...previous, phase: { kind: 'opening' } }));
    let channel: string | null = null;
    void (async () => {
      try {
        const ssh = await sshPackage();
        const opened = await ssh.openSftp(connectionId);
        const home = await resolveHomeDirectory(opened, (sftp, entryPath) =>
          ssh.resolvePath(sftp, entryPath)
        ).catch(async (error: unknown) => {
          await closeQuietly(ssh, opened);
          throw error;
        });
        if (opening.cancelled) {
          await closeQuietly(ssh, opened);
          return;
        }
        channel = opened;
        setState(previous => ({ ...previous, channel: opened }));
        await list(opened, home, 'open');
      } catch (error) {
        if (!opening.cancelled) {
          setState(previous => ({
            ...previous,
            phase: { kind: 'error', code: nativeErrorCode(error) ?? 'unavailable' },
          }));
        }
      }
    })();
    return () => {
      opening.cancelled = true;
      requestRef.current += 1;
      const opened = channel;
      channel = null;
      if (opened !== null) {
        void (async () => {
          try {
            await closeQuietly(await sshPackage(), opened);
          } catch {
            // A build without the module has no channel to close.
          }
        })();
      }
    };
  }, [connectionId, list]);

  const open = useCallback(
    (target: string) => {
      const channel = state.channel;
      if (channel !== null) {
        void list(channel, target, 'open');
      }
    },
    [list, state.channel]
  );

  const refresh = useCallback(() => {
    const channel = state.channel;
    const target = requestedPathRef.current;
    if (channel !== null && target !== null) {
      void list(channel, target, 'refresh');
    }
  }, [list, state.channel]);

  return {
    phase: state.phase,
    path: state.path,
    entries: state.entries,
    loading: state.loading,
    refreshing: state.refreshing,
    sftpId: state.channel,
    open,
    refresh,
  };
}

/** Closes a channel whose connection may already be gone. */
async function closeQuietly(
  ssh: Awaited<ReturnType<typeof sshPackage>>,
  channel: string
): Promise<void> {
  try {
    await ssh.closeSftp(channel);
  } catch {
    // The connection the channel ran on is already gone.
  }
}
