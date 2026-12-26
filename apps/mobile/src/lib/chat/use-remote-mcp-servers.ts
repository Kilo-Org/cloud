import { useCallback, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import { announcingToast } from '@/lib/a11y/announcing-toast';

import { ensureRemoteMcp, remoteMcpState, subscribeRemoteMcp } from './remote-mcp';
import { signInRemoteMcpServer } from './remote-mcp-oauth';
import { type RemoteMcpServerState } from './remote-mcp-state';
import {
  REMOTE_MCP_URL_ERROR_KEYS,
  RemoteMcpUrlError,
  type RemoteMcpUrlProblem,
} from './remote-mcp-url';
import {
  addRemoteMcpServer,
  deleteRemoteMcpServer,
  getRemoteMcpServersHasLoaded,
  listRemoteMcpServers,
  REMOTE_MCP_STORE_ERROR_KEYS,
  type RemoteMcpServerDraft,
  RemoteMcpStoreError,
  type RemoteMcpStoreProblem,
  setRemoteMcpServerEnabled,
  type StoredRemoteMcpServer,
  subscribeRemoteMcpServers,
  updateRemoteMcpServer,
} from './remote-mcp-store';
import { refreshChatTools } from './registry';
import { type ChatPlace } from './scope';

/**
 * The remote MCP servers a person added, as a screen writes them.
 *
 * The list is the app's own store and the discovery is the module's, so this
 * hook subscribes to both rather than copying either: a server an agent adds,
 * or a discovery that lands while the sheet is open, redraws whoever reads it.
 *
 * Every write goes through the one store, then tells the registry so an open
 * chat moves onto the tools the change names. A write that fails leaves the
 * store as it was and says why; the caller is told whether it landed.
 */

/** What the sheet reads and writes. */
export type RemoteMcpServers = {
  /** The stored servers, in the order they were added. */
  readonly servers: readonly StoredRemoteMcpServer[];
  /** Whether the stored list has been read, so an empty list means none. */
  readonly loaded: boolean;
  /** What each enabled server answered, joined by id. */
  readonly discovered: readonly RemoteMcpServerState[];
  /** The servers whose Retry is in flight, so their buttons show it is working. */
  readonly retryingIds: readonly string[];
  /** The servers whose sign-in is in flight, so their buttons show it is working. */
  readonly signingInIds: readonly string[];
  readonly setEnabled: (id: string, next: boolean) => void;
  /** Asks one server with no tools on hand again, with the longer deadline a Retry gets. */
  readonly retryServer: (id: string) => void;
  readonly signInServer: (id: string) => void;
  readonly discover: () => void;
  readonly addServer: (draft: RemoteMcpServerDraft) => Promise<boolean>;
  readonly updateServer: (id: string, draft: RemoteMcpServerDraft) => Promise<boolean>;
  readonly deleteServer: (id: string) => Promise<boolean>;
  /** A write is in flight, so a form's Save shows it is working. */
  readonly saving: boolean;
};

/**
 * The copy key a refusal is said with, or nothing when the failure is not one
 * of the store's or the URL policy's. A refusal's message is a problem tag the
 * person must never read, so the words come from the catalog, in the reader's
 * language; anything that is not a refusal falls back to the generic copy.
 */
function refusalKey(
  error: unknown
):
  | (typeof REMOTE_MCP_STORE_ERROR_KEYS)[RemoteMcpStoreProblem]
  | (typeof REMOTE_MCP_URL_ERROR_KEYS)[RemoteMcpUrlProblem]
  | undefined {
  if (error instanceof RemoteMcpStoreError) {
    return REMOTE_MCP_STORE_ERROR_KEYS[error.problem];
  }
  if (error instanceof RemoteMcpUrlError) {
    return REMOTE_MCP_URL_ERROR_KEYS[error.problem];
  }
  return undefined;
}

export function useRemoteMcpServers(place: ChatPlace | null): RemoteMcpServers {
  const { t } = useTranslation();
  const servers = useSyncExternalStore(subscribeRemoteMcpServers, listRemoteMcpServers);
  const loaded = useSyncExternalStore(subscribeRemoteMcpServers, getRemoteMcpServersHasLoaded);
  const discovered = useSyncExternalStore(subscribeRemoteMcp, remoteMcpState);
  const [saving, setSaving] = useState(false);
  const [retryingIds, setRetryingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [signingInIds, setSigningInIds] = useState<ReadonlySet<string>>(() => new Set());

  /** A refused write is said in the reader's language; any other failure falls
      back to the generic copy, because the store kept its value either way. */
  const failed = useCallback(
    (error: unknown): false => {
      announcingToast.error(t(refusalKey(error) ?? 'common.somethingWentWrong'));
      return false;
    },
    [t]
  );

  const setEnabled = useCallback(
    (id: string, next: boolean) => {
      setRemoteMcpServerEnabled(id, next);
      void refreshChatTools();
      if (next && place !== null) {
        /* A server turned on may never have been discovered — a chat that had
           it off never asked it — so it is reached now rather than leaving the
           chat on the tools it already had. */
        void ensureRemoteMcp(place, { retry: true, serverId: id });
      }
    },
    [place]
  );

  /**
   * Asks one server again, on the person's tap.
   *
   * The discovery is the module's and the answer is per server, so the busy
   * flag is too: a second row's Retry is its own button, and one row working
   * must not put a spinner on another. The Retry deadline is the longer one a
   * person's own ask gets, so a server that is slow to answer is not failed on
   * the automatic deadline. After it answers, the registry is told so an open
   * chat moves onto the tools the Retry just found.
   */
  const retryServer = useCallback(
    (id: string) => {
      if (place === null) {
        return;
      }
      setRetryingIds(current => new Set(current).add(id));
      void (async () => {
        try {
          await ensureRemoteMcp(place, { retry: true, serverId: id });
          await refreshChatTools();
        } catch (error) {
          failed(error);
        } finally {
          setRetryingIds(current => {
            const next = new Set(current);
            next.delete(id);
            return next;
          });
        }
      })();
    },
    [failed, place]
  );

  const signInServer = useCallback(
    (id: string) => {
      const server = listRemoteMcpServers().find(one => one.id === id);
      if (server === undefined || place === null) {
        return;
      }
      setSigningInIds(current => new Set(current).add(id));
      void (async () => {
        try {
          const outcome = await signInRemoteMcpServer(server);
          if (outcome === 'failed') {
            announcingToast.error(t('modelChat.mcpOAuth.signInFailed', { name: server.name }));
          }
          await ensureRemoteMcp(place, { retry: true, serverId: id });
          await refreshChatTools();
        } catch (error) {
          failed(error);
        } finally {
          setSigningInIds(current => {
            const next = new Set(current);
            next.delete(id);
            return next;
          });
        }
      })();
    },
    [failed, place, t]
  );

  const discover = useCallback(() => {
    if (place === null) {
      return;
    }
    void (async () => {
      try {
        await ensureRemoteMcp(place);
        await refreshChatTools();
      } catch (error) {
        failed(error);
      }
    })();
  }, [failed, place]);

  const addServer = useCallback(
    async (draft: RemoteMcpServerDraft): Promise<boolean> => {
      setSaving(true);
      try {
        const added = addRemoteMcpServer(draft);
        if (place !== null) {
          await ensureRemoteMcp(place, { retry: true, serverId: added.id });
        }
        await refreshChatTools();
        return true;
      } catch (error) {
        return failed(error);
      } finally {
        setSaving(false);
      }
    },
    [failed, place]
  );

  const updateServer = useCallback(
    async (id: string, draft: RemoteMcpServerDraft): Promise<boolean> => {
      setSaving(true);
      try {
        updateRemoteMcpServer(id, draft);
        if (place !== null) {
          await ensureRemoteMcp(place, { retry: true, serverId: id });
        }
        await refreshChatTools();
        return true;
      } catch (error) {
        return failed(error);
      } finally {
        setSaving(false);
      }
    },
    [failed, place]
  );

  const deleteServer = useCallback(
    async (id: string): Promise<boolean> => {
      setSaving(true);
      try {
        deleteRemoteMcpServer(id);
        await refreshChatTools();
        return true;
      } catch (error) {
        return failed(error);
      } finally {
        setSaving(false);
      }
    },
    [failed]
  );

  return {
    servers,
    loaded,
    discovered,
    retryingIds: [...retryingIds],
    signingInIds: [...signingInIds],
    setEnabled,
    retryServer,
    signInServer,
    discover,
    addServer,
    updateServer,
    deleteServer,
    saving,
  };
}
