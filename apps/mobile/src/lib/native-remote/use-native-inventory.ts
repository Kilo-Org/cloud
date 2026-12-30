import {
  type NativePresenceConnection,
  type NativePresenceState,
  type NativeSessionSummary,
  type NativeSyncClient,
} from '@kilocode/cloud-agent-sdk';
import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner-native';
import { i18n } from '@/i18n';
import { createdSession } from './projections';

export function nativeError(cause: unknown) {
  return cause instanceof Error ? cause.message : i18n.t('nativeRemote.failed');
}

const PRESENCE_REFRESH_DEBOUNCE_MS = 250;
const FIRST_PAGE_KEY = '\u0000first';

function presenceFingerprint(instances: NativePresenceState['instances']): string {
  return instances
    .map(({ instanceID, online, tenant, advertisement }) =>
      JSON.stringify([
        instanceID,
        online,
        tenant.type,
        tenant.id,
        [...advertisement.sessions].sort(),
      ])
    )
    .sort()
    .join('\n');
}

type NativeRemoteMethods = 'listSessions' | 'connectPresence' | 'connectSession';
export type NativeRemoteClient = Pick<NativeSyncClient, NativeRemoteMethods>;

export type NativeInventory = {
  presence: NativePresenceState;
  sessions: NativeSessionSummary[];
  cursor: string | null;
  loading: boolean;
  creating: boolean;
  error: string;
  load: (cursor?: string) => Promise<void>;
  create: (
    instance: NativePresenceState['instances'][number],
    directory: string
  ) => Promise<NativeSessionSummary | undefined>;
};

export function useNativeInventory(client: NativeRemoteClient, organizationID?: string) {
  const [presence, setPresence] = useState<NativePresenceState>({
    connection: 'connecting',
    instances: [],
  });
  const [sessions, setSessions] = useState<NativeSessionSummary[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [errorMessage, setError] = useState('');
  const owner = useRef(client);
  owner.current = client;
  const lifetime = useRef(0);
  const request = useRef(0);
  const presenceRef = useRef<NativePresenceConnection | null>(null);
  const inFlight = useRef(new Map<string, Promise<void>>());
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastFingerprint = useRef<string | null | undefined>(undefined);
  const presenceSeq = useRef(0);
  const coveredSeq = useRef(0);
  const trailingRefresh = useRef(false);
  const pendingFirstPageRefresh = useRef(false);
  const cursorRef = useRef<string | null>(null);
  const loadRef = useRef<(next?: string) => Promise<void>>(() => Promise.resolve());

  const requestPresenceLoad = useCallback(() => {
    if (presenceSeq.current <= coveredSeq.current) {
      return;
    }
    if (inFlight.current.size > 0) {
      trailingRefresh.current = true;
      return;
    }
    void loadRef.current();
  }, []);

  const load = useCallback(
    (next?: string) => {
      const generation = lifetime.current;
      const key = next ?? FIRST_PAGE_KEY;
      const existing = inFlight.current.get(key);
      if (existing) {
        return existing;
      }
      const previous = [...inFlight.current.values()];
      const promise = (async () => {
        if (previous.length > 0) {
          await Promise.allSettled(previous);
        }
        if (lifetime.current !== generation) {
          return;
        }
        if (
          next !== undefined &&
          (cursorRef.current !== next || inFlight.current.has(FIRST_PAGE_KEY))
        ) {
          return;
        }
        coveredSeq.current = presenceSeq.current;
        request.current += 1;
        const requestID = request.current;
        setLoading(true);
        setError('');
        try {
          const page = await client.listSessions(next, organizationID);
          if (
            owner.current !== client ||
            lifetime.current !== generation ||
            request.current !== requestID
          ) {
            return;
          }
          setSessions(previousSessions => {
            if (!next) {
              return page.items;
            }
            const combined = new Map(previousSessions.map(item => [item.sessionID, item]));
            for (const item of page.items) {
              combined.set(item.sessionID, item);
            }
            return [...combined.values()];
          });
          cursorRef.current = page.cursor;
          setCursor(page.cursor);
        } catch (error) {
          if (
            owner.current === client &&
            lifetime.current === generation &&
            request.current === requestID
          ) {
            setError(nativeError(error));
          }
        } finally {
          if (
            owner.current === client &&
            lifetime.current === generation &&
            request.current === requestID
          ) {
            setLoading(false);
          }
        }
      })();
      inFlight.current.set(key, promise);
      const clear = () => {
        if (inFlight.current.get(key) === promise) {
          inFlight.current.delete(key);
        }
        if (lifetime.current !== generation || inFlight.current.size > 0) {
          return;
        }
        if (pendingFirstPageRefresh.current) {
          pendingFirstPageRefresh.current = false;
          void loadRef.current();
          return;
        }
        if (
          trailingRefresh.current &&
          debounceTimer.current === null &&
          presenceSeq.current > coveredSeq.current
        ) {
          trailingRefresh.current = false;
          requestPresenceLoad();
        }
      };
      void (async () => {
        try {
          await promise;
        } finally {
          clear();
        }
      })();
      return promise;
    },
    [client, organizationID, requestPresenceLoad]
  );
  loadRef.current = load;

  useEffect(() => {
    lifetime.current += 1;
    const generation = lifetime.current;
    const inFlightTasks = inFlight.current;
    const clearPendingTimer = () => {
      if (debounceTimer.current !== null) {
        clearTimeout(debounceTimer.current);
        debounceTimer.current = null;
      }
    };
    inFlightTasks.clear();
    if (debounceTimer.current !== null) {
      clearTimeout(debounceTimer.current);
      debounceTimer.current = null;
    }
    lastFingerprint.current = presenceFingerprint([]);
    presenceSeq.current = 0;
    coveredSeq.current = 0;
    trailingRefresh.current = false;
    pendingFirstPageRefresh.current = false;
    cursorRef.current = null;
    setPresence({ connection: 'connecting', instances: [] });
    setSessions([]);
    setCursor(null);
    setCreating(false);
    void load();
    const connection = client.connectPresence(state => {
      if (owner.current !== client || lifetime.current !== generation) {
        return;
      }
      setPresence(state);
      if (state.connection === 'disconnected') {
        lastFingerprint.current = null;
        trailingRefresh.current = false;
        if (debounceTimer.current !== null) {
          clearTimeout(debounceTimer.current);
          debounceTimer.current = null;
        }
        return;
      }
      if (state.connection !== 'connected') {
        return;
      }
      // Session liveness is creator-index metadata, not inferred from host names.
      const fingerprint = presenceFingerprint(state.instances);
      if (fingerprint === lastFingerprint.current) {
        return;
      }
      lastFingerprint.current = fingerprint;
      presenceSeq.current += 1;
      if (debounceTimer.current !== null) {
        clearTimeout(debounceTimer.current);
      }
      debounceTimer.current = setTimeout(() => {
        debounceTimer.current = null;
        if (owner.current !== client || lifetime.current !== generation) {
          return;
        }
        requestPresenceLoad();
      }, PRESENCE_REFRESH_DEBOUNCE_MS);
    }, organizationID);
    presenceRef.current = connection;
    return () => {
      lifetime.current = generation + 1;
      presenceRef.current = null;
      clearPendingTimer();
      inFlightTasks.clear();
      connection.close();
    };
  }, [client, load, organizationID, requestPresenceLoad]);

  async function create(instance: NativePresenceState['instances'][number], directory: string) {
    const generation = lifetime.current;
    const connection = presenceRef.current;
    if (!connection || !instance.online || creating) {
      return undefined;
    }
    setCreating(true);
    setError('');
    try {
      const launchDirectory = directory.trim();
      const reply = await connection.command(
        instance.instanceID,
        'create_session',
        launchDirectory ? { directory: launchDirectory } : {}
      );
      if (
        owner.current !== client ||
        lifetime.current !== generation ||
        presenceRef.current !== connection
      ) {
        return undefined;
      }
      if (reply.status === 'unknown') {
        throw new Error(i18n.t('nativeRemote.creationUnknown'));
      }
      const sessionID = createdSession(reply.body);
      if (inFlight.current.has(FIRST_PAGE_KEY)) {
        pendingFirstPageRefresh.current = true;
      } else {
        void load();
      }
      return {
        sessionID,
        tenant: instance.tenant,
        live: true,
        createdAt: Date.now(),
      } satisfies NativeSessionSummary;
    } catch (error) {
      if (owner.current === client && lifetime.current === generation) {
        const message = nativeError(error);
        setError(message);
        toast.error(message);
      }
    } finally {
      if (owner.current === client && lifetime.current === generation) {
        setCreating(false);
      }
    }
    return undefined;
  }

  return { presence, sessions, cursor, loading, creating, error: errorMessage, load, create };
}
