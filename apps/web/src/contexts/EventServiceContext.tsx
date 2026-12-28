'use client';

import { createContext, useContext, useEffect, useMemo, type ReactNode } from 'react';
import { EventServiceClient } from '@kilocode/event-service';
import { KiloChatClient } from '@kilocode/kilo-chat';
import { KiloChatHooksProvider } from '@kilocode/kilo-chat-hooks';
import { EVENT_SERVICE_URL, KILO_CHAT_URL } from '@/lib/service-urls';
import {
  clearKiloChatToken,
  getKiloChatEventServiceToken,
  getKiloChatToken,
  invalidateKiloChatEventServiceToken,
  invalidateKiloChatToken,
} from '@/app/(app)/claw/kilo-chat/token';
import { useBrowserViewer, useUtsBrowserStatus } from '@/components/auth/UtsSessionProvider';
import { isPeerSignOutNotice } from '@/lib/auth/browser-sign-out';

export type EventServiceContextValue = {
  eventService: EventServiceClient;
  kiloChatClient: KiloChatClient;
};

const EventServiceContext = createContext<EventServiceContextValue | null>(null);

type EventServiceProviderProps = {
  children: ReactNode;
};

/**
 * Global EventService provider — owns the single `EventServiceClient` and
 * `KiloChatClient` for the authenticated app. Mounted in `(app)/layout.tsx`
 * so platform-, instance-, and conversation-level presence subscriptions
 * (and the kilo-chat UI) all share one WebSocket.
 */
export function EventServiceProvider({ children }: EventServiceProviderProps) {
  const viewer = useBrowserViewer();
  const utsStatus = useUtsBrowserStatus();
  const viewerId = viewer.kiloUserId ?? viewer.id;
  const viewerKey = viewer.status === 'authenticated' && viewerId ? viewerId : null;
  const viewerSession = utsStatus?.viewerSession ?? null;
  const identityReset = utsStatus?.identityReset ?? 0;

  const eventService = useMemo(
    () =>
      new EventServiceClient({
        url: EVENT_SERVICE_URL,
        getToken: getKiloChatEventServiceToken,
        // Event Service rejected our token, or the mint refused us, as 401/403.
        // Drop only the Event credential so the single bounded recovery
        // refetches a fresh one and the Chat client keeps its own token; a
        // second refusal stops the client instead of reconnecting forever.
        onUnauthorized: () => {
          invalidateKiloChatEventServiceToken();
          return 'retry';
        },
      }),
    []
  );

  const kiloChatClient = useMemo(
    () =>
      new KiloChatClient({
        eventService,
        baseUrl: KILO_CHAT_URL,
        getToken: getKiloChatToken,
        // The Chat service rejected its token: drop only the Chat credential, so
        // the Event client keeps its own token.
        onUnauthorized: () => {
          invalidateKiloChatToken();
          return 'retry';
        },
      }),
    [eventService]
  );

  // Tie the connection and cached kilo-chat tokens to the authenticated viewer
  // session: sign-out, account switches, and unmount must not leave the previous
  // viewer's WebSocket or bearer tokens alive.
  useEffect(() => {
    if (viewerKey === null) {
      eventService.disconnect();
      clearKiloChatToken();
      return;
    }
    void eventService.connect();
    return () => {
      eventService.disconnect();
      clearKiloChatToken();
    };
  }, [eventService, viewerKey, viewerSession, identityReset]);

  // A peer tab's sign-out arrives before this tab's session refetch settles, so
  // drop the connection and tokens immediately instead of waiting for it.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea && event.storageArea !== window.localStorage) return;
      if (!isPeerSignOutNotice(event.key, event.newValue)) return;
      eventService.disconnect();
      clearKiloChatToken();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [eventService]);

  const value = useMemo<EventServiceContextValue>(
    () => ({ eventService, kiloChatClient }),
    [eventService, kiloChatClient]
  );

  return (
    <EventServiceContext.Provider value={value}>
      <KiloChatHooksProvider value={{ kiloChatClient, eventService }}>
        {children}
      </KiloChatHooksProvider>
    </EventServiceContext.Provider>
  );
}

export function useEventServiceClient(): EventServiceContextValue {
  const ctx = useContext(EventServiceContext);
  if (!ctx) {
    throw new Error('useEventServiceClient must be used within an EventServiceProvider');
  }
  return ctx;
}
