'use client';

import { AlertTriangle, Loader2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { SUPPORT_EMAIL } from '@kilocode/app-shared/support';
import { Button } from '@/components/ui/button';

type PylonCommand = [command: string, ...args: unknown[]];
type PylonQueue = ((command: string, ...args: unknown[]) => void) & {
  q?: PylonCommand[];
};
type PylonWindow = Window & {
  Pylon?: PylonQueue;
  pylon?: {
    chat_settings?: Record<string, unknown>;
  } & Record<string, unknown>;
};

type SupportChatStatus = 'loading' | 'ready' | 'timeout' | 'error';

const WIDGET_LOAD_TIMEOUT_MS = 10_000;
const PYLON_WIDGET_SCRIPT_ID = 'kilo-pylon-widget-script';
const PYLON_BUBBLE_HIDDEN_STYLE_ID = 'kilo-pylon-bubble-hidden-style';
const PYLON_BUBBLE_HIDDEN_CSS = `
#pylon-chat-bubble,
.PylonChat-bubbleFrameContainer {
  display: none !important;
  visibility: hidden !important;
  pointer-events: none !important;
}
`;

function getPylonWindow(): PylonWindow {
  return window as PylonWindow;
}

function invokePylonCommand(command: string, ...args: unknown[]) {
  try {
    getPylonWindow().Pylon?.(command, ...args);
  } catch {
    // Third-party widget failures must not prevent local teardown.
  }
}

function ensureBubbleHiddenStyle() {
  if (document.getElementById(PYLON_BUBBLE_HIDDEN_STYLE_ID)) {
    return;
  }

  const style = document.createElement('style');
  style.id = PYLON_BUBBLE_HIDDEN_STYLE_ID;
  style.textContent = PYLON_BUBBLE_HIDDEN_CSS;
  (document.head ?? document.documentElement).appendChild(style);
}

function shutdownPylon() {
  invokePylonCommand('onShow', null);
  invokePylonCommand('onHide', null);
  invokePylonCommand('onChangeUnreadMessagesCount', null);
  invokePylonCommand('hide');
  invokePylonCommand('hideChatBubble');
  invokePylonCommand('shutdown');

  const pylonWindow = getPylonWindow();
  if (pylonWindow.pylon) {
    delete pylonWindow.pylon.chat_settings;
  }
  document.getElementById(PYLON_WIDGET_SCRIPT_ID)?.remove();
  document
    .querySelectorAll('script[src^="https://widget.usepylon.com/widget/"]')
    .forEach(script => script.remove());
  document.getElementById(PYLON_BUBBLE_HIDDEN_STYLE_ID)?.remove();
  delete pylonWindow.Pylon;
}

function configurePylonChatSettings(
  appId: string,
  identity: { email: string; name: string; emailHash: string }
) {
  const pylonWindow = getPylonWindow();
  const currentPylon = pylonWindow.pylon;
  const currentChatSettings = currentPylon?.chat_settings;

  pylonWindow.pylon = {
    ...currentPylon,
    chat_settings: {
      ...currentChatSettings,
      app_id: appId,
      email: identity.email,
      name: identity.name,
      email_hash: identity.emailHash,
    },
  };
}

function ensurePylonQueue() {
  const pylonWindow = getPylonWindow();
  if (pylonWindow.Pylon) {
    return;
  }

  const queuedCommands: PylonCommand[] = [];
  const queue: PylonQueue = (command, ...args) => {
    queuedCommands.push([command, ...args]);
  };
  queue.q = queuedCommands;
  pylonWindow.Pylon = queue;
}

function ensurePylonScript(appId: string): HTMLScriptElement {
  const widgetSrc = `https://widget.usepylon.com/widget/${encodeURIComponent(appId)}`;
  const existingById = document.getElementById(PYLON_WIDGET_SCRIPT_ID);
  if (existingById) {
    return existingById as HTMLScriptElement;
  }
  const existing = Array.from(document.querySelectorAll('script')).find(
    candidate => candidate.src === widgetSrc
  );
  if (existing) {
    return existing;
  }

  const script = document.createElement('script');
  script.id = PYLON_WIDGET_SCRIPT_ID;
  script.type = 'text/javascript';
  script.async = true;
  script.src = widgetSrc;
  (document.head ?? document.body ?? document.documentElement).appendChild(script);
  return script;
}

/**
 * The shell's live support chat widget. The server authenticates the shell
 * session and mints the Pylon identity from its own secret, so the widget needs
 * no request outside the shell and exposes no navigation or purchase surface.
 */
export function SupportChatWidget({
  appId,
  email,
  name,
  emailHash,
}: Readonly<{ appId: string; email: string; name: string; emailHash: string }>) {
  const [status, setStatus] = useState<SupportChatStatus>('loading');
  const [isOpen, setIsOpen] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);

  useEffect(() => {
    let isActive = true;
    let timeoutId: number | undefined;
    setStatus('loading');
    setIsOpen(false);
    setUnreadCount(0);

    const clearLoadTimeout = () => {
      if (timeoutId !== undefined) {
        window.clearTimeout(timeoutId);
        timeoutId = undefined;
      }
    };

    ensureBubbleHiddenStyle();
    configurePylonChatSettings(appId, { email, name, emailHash });
    ensurePylonQueue();

    const handleShow = () => {
      if (isActive) setIsOpen(true);
    };
    const handleHide = () => {
      if (isActive) setIsOpen(false);
    };
    const handleUnreadCountChange = (count: unknown) => {
      if (isActive) setUnreadCount(typeof count === 'number' ? count : 0);
    };
    invokePylonCommand('onShow', handleShow);
    invokePylonCommand('onHide', handleHide);
    invokePylonCommand('onChangeUnreadMessagesCount', handleUnreadCountChange);
    invokePylonCommand('show');

    const script = ensurePylonScript(appId);

    const handleLoad = () => {
      if (!isActive) return;
      script.dataset.pylonLoaded = 'true';
      clearLoadTimeout();
      setStatus('ready');
    };
    const handleError = () => {
      if (!isActive) return;
      clearLoadTimeout();
      setStatus('error');
      shutdownPylon();
    };

    timeoutId = window.setTimeout(() => {
      if (!isActive) return;
      timeoutId = undefined;
      setStatus('timeout');
      shutdownPylon();
    }, WIDGET_LOAD_TIMEOUT_MS);

    if (script.dataset.pylonLoaded === 'true') {
      handleLoad();
    } else {
      script.addEventListener('load', handleLoad);
      script.addEventListener('error', handleError);
    }

    return () => {
      isActive = false;
      clearLoadTimeout();
      script.removeEventListener('load', handleLoad);
      script.removeEventListener('error', handleError);
      shutdownPylon();
    };
  }, [appId, email, emailHash, name]);

  const statusMessage =
    status === 'loading'
      ? 'Opening live support chat…'
      : status === 'timeout'
        ? 'Live support chat did not load in time.'
        : status === 'error'
          ? 'Live support chat could not load.'
          : isOpen
            ? 'Live support chat is open.'
            : 'Live support chat is ready.';

  return (
    <div className="flex flex-col gap-4">
      <div
        className="flex items-center gap-3 rounded-lg border p-4"
        role="status"
        aria-live="polite"
      >
        {status === 'loading' ? (
          <Loader2 className="size-4 shrink-0 animate-spin" aria-hidden="true" />
        ) : status === 'ready' ? (
          <span className="size-2 shrink-0 rounded-full bg-green-500" aria-hidden="true" />
        ) : (
          <AlertTriangle className="text-status-warning-icon size-4 shrink-0" aria-hidden="true" />
        )}
        <div className="min-w-0">
          <p className="type-heading">Live support chat</p>
          <p className="text-muted-foreground text-sm">{statusMessage}</p>
          {status === 'ready' && unreadCount > 0 ? (
            <p className="text-sm font-medium">{unreadCount} unread messages</p>
          ) : null}
        </div>
      </div>
      <div className="text-muted-foreground text-sm">
        <p>
          Prefer email? Contact us at <span className="font-medium">{SUPPORT_EMAIL}</span>.
        </p>
      </div>
      <Button variant="outline" onClick={() => window.close()}>
        Return to the Kilo App
      </Button>
    </div>
  );
}
