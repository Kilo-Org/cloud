/* eslint-disable import/max-dependencies, max-lines -- one section reconciles settings, controllers, status, the pairing notice, and the command channel */
import { browser, storage } from '#imports';
import type { JSX } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  LOCAL_AGENT_CONTROLLERS_STORAGE_KEY,
  loadLocalAgentControllers,
} from '@/src/shared/local-agents/registry';
import type { LocalAgentController } from '@/src/shared/local-agents/registry';
import {
  LOCAL_AGENT_PAIRING_NOTICE_STORAGE_KEY,
  loadPairingNotice,
} from '@/src/shared/local-agents/pairing-notice';
import type { LocalAgentPairingNotice } from '@/src/shared/local-agents/pairing-notice';
import {
  LOCAL_AGENT_SETTINGS_STORAGE_KEY,
  loadLocalAgentSettings,
} from '@/src/shared/local-agents/settings';
import {
  LOCAL_AGENT_STATUS_STORAGE_KEY,
  loadLocalAgentStatus,
} from '@/src/shared/local-agents/status';
import type { LocalAgentEndpointStatus } from '@/src/shared/local-agents/status';
import { createSerialAsyncChain } from '@/src/shared/serial-async-chain';
import { setLocalAgentsEnabled } from './local-agent-toggle';
import { LOCAL_AGENTS_COMMAND_ERRORS, sendLocalAgentCommand } from './local-agents-commands';
import type { LocalAgentsCommand } from './local-agents-commands';
import { LocalAgentsPairedClis } from './local-agents-paired-clis';
import {
  LOOPBACK_RECONNECT_GRACE_MS,
  deriveLocalAgentsSettingsView,
} from './local-agents-settings-state';
import { SettingsToggle } from './workflow-settings';

const SWITCH_LABEL = 'Allow local agents';
const SWITCH_DESCRIPTION =
  'Let Kilo CLI agents control this browser. Everything stays on this machine.';
const HOST_MISSING_HINT = 'Kilo CLI not found. Run any Kilo CLI command once.';
const HOST_MISSING_PERMISSION_HINT =
  'Native messaging is blocked. Allow the permission to connect to the Kilo CLI.';
const PAIRING_PERMISSION_HINT = 'Allow pairing links so the Kilo CLI can connect to this browser.';
const PAIRING_NOTICE_HINTS = {
  expired: 'Pairing link expired. Run pairing again.',
  invalid: 'The Kilo CLI sent an invalid pairing response. Update the Kilo CLI and the extension.',
  not_allowed:
    'The CLI did not allow this browser. Run any Kilo CLI command once, then pair again.',
  permission_required: PAIRING_PERMISSION_HINT,
  unreachable: 'Could not reach the Kilo CLI. Make sure it is running, then run pairing again.',
} satisfies Record<LocalAgentPairingNotice, string>;
const WAITING_HINT = 'Waiting for a Kilo CLI…';
const IDLE_HINT = 'No agents connected.';
const LOAD_ERROR_MESSAGE = "Couldn't load local agents. Try again.";
const SAVE_ERROR_MESSAGE = "Couldn't save the setting. Try again.";
const STOP_ALL_LABEL = 'Stop all';
const ALLOW_PERMISSION_LABEL = 'Allow permission';
const ALLOW_PAIRING_PERMISSION_LABEL = 'Allow pairing links';
const DISCONNECT_LABEL = 'Disconnect';

const secondaryButtonClass =
  'type-label h-8 rounded-md border border-border bg-surface-overlay px-3 text-foreground-on-secondary transition hover:bg-surface-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface-background';

/* Chrome can leave the permission prompt unanswered, so the switch must not wait on it forever. */
const PERMISSION_WAIT_MS = 2000;

/**
 * Requests the optional permissions from the toggle's own user gesture:
 * `nativeMessaging` for the native host, `downloads`, and `webNavigation`,
 * which the browser cannot grant at install time without disabling the
 * extension for every existing user. `webNavigation` lets the host tell a
 * page-opened tab from a CLI-opened one, so pairing admits a fresh tab only
 * while that observation is active. A refusal or a prompt nobody answers is
 * not an error: the switch still saves, the native endpoint reports
 * `host_missing`, existing loopback endpoints still connect, and the section
 * offers to allow pairing links when a new pairing needs the permission.
 * Without `downloads` no download can be held or cancelled, though Chrome
 * still guards HTTP(S) document download responses via the `chrome.debugger`
 * response interceptor (`intercept` tier); only non-interceptable downloads
 * (`blob:`, `data:`, `<a download>`) on Chrome, or browsers without debugger
 * interception such as Firefox, fall through to being reported as possibly
 * saved.
 */
const requestLocalAgentPermissions = async (): Promise<void> => {
  const settled = Promise.withResolvers<void>();
  const timer = setTimeout(settled.resolve, PERMISSION_WAIT_MS);

  try {
    await Promise.race([
      browser.permissions.request({
        permissions: ['downloads', 'nativeMessaging', 'webNavigation'],
      }),
      settled.promise,
    ]);
  } catch {
    // Denied or unsupported; the transport reports the state.
  } finally {
    clearTimeout(timer);
  }
};

const readPairingPermission = async (): Promise<boolean | undefined> => {
  try {
    return await browser.permissions.contains({ permissions: ['webNavigation'] });
  } catch {
    return undefined;
  }
};

export const LocalAgentsSettings = (): JSX.Element => {
  const [enabled, setEnabled] = useState<boolean | undefined>();
  const [controllers, setControllers] = useState<LocalAgentController[]>([]);
  const [status, setStatus] = useState<LocalAgentEndpointStatus[]>([]);
  /* `webNavigation` is optional; when it is missing the section offers to allow pairing links. */
  const [pairingPermissionGranted, setPairingPermissionGranted] = useState<boolean | undefined>();
  const [pairingPermissionCheck, setPairingPermissionCheck] = useState(0);
  /* When the status was read: a paired CLI's reachability is judged against it, not against render time. */
  const [statusReadAt, setStatusReadAt] = useState(0);
  const [pairingNotice, setPairingNotice] = useState<LocalAgentPairingNotice | null>(null);
  const [settingsLoadError, setSettingsLoadError] = useState(false);
  const [controllersLoadError, setControllersLoadError] = useState(false);
  const [statusLoadError, setStatusLoadError] = useState(false);
  const [pairingNoticeLoadError, setPairingNoticeLoadError] = useState(false);
  const [saveError, setSaveError] = useState(false);
  /* Not tied to the rows: the background clears them before the step that can fail, so the error outlives them. */
  const [commandError, setCommandError] = useState<LocalAgentsCommand['kind'] | null>(null);
  const saveChainRef = useRef(createSerialAsyncChain());
  const loadError =
    settingsLoadError || controllersLoadError || statusLoadError || pairingNoticeLoadError;

  /*
   * The background dedupes repeated retrying status writes, so an open panel
   * still needs its own clock to leave the reconnect grace window.
   */
  useEffect(() => {
    if (enabled !== true) {
      return;
    }

    const current = Date.now();
    const deadlines = status.flatMap(endpoint => {
      if (
        endpoint.transport !== 'loopback' ||
        endpoint.state.kind === 'connected' ||
        endpoint.lastConnectedAt === undefined
      ) {
        return [];
      }

      const deadline = endpoint.lastConnectedAt + LOOPBACK_RECONNECT_GRACE_MS;

      return deadline > current ? [deadline] : [];
    });

    if (deadlines.length === 0) {
      return;
    }

    const nextCheckAt = Math.min(...deadlines);

    const timer = setTimeout(() => {
      setStatusReadAt(Date.now());
    }, nextCheckAt - current);

    return () => {
      clearTimeout(timer);
    };
  }, [enabled, status, statusReadAt]);

  useEffect(() => {
    const refreshSettings = async () => {
      try {
        const settings = await loadLocalAgentSettings(storage);
        setEnabled(settings.enabled);
        setSettingsLoadError(false);
      } catch {
        setSettingsLoadError(true);
      }
    };
    const refreshControllers = async () => {
      try {
        const nextControllers = await loadLocalAgentControllers(storage);
        setControllers(nextControllers);
        setControllersLoadError(false);
      } catch {
        setControllersLoadError(true);
      }
    };
    const refreshStatus = async () => {
      try {
        const nextStatus = await loadLocalAgentStatus(storage);
        setStatus(nextStatus);
        setStatusReadAt(Date.now());
        setStatusLoadError(false);
      } catch {
        setStatusLoadError(true);
      }
    };
    const refreshNotice = async () => {
      try {
        const nextNotice = await loadPairingNotice(storage);
        setPairingNotice(nextNotice);
        setPairingNoticeLoadError(false);
      } catch {
        setPairingNoticeLoadError(true);
      }
    };

    void refreshSettings();
    void refreshControllers();
    void refreshStatus();
    void refreshNotice();

    const unwatchSettings = storage.watch(LOCAL_AGENT_SETTINGS_STORAGE_KEY, () => {
      void refreshSettings();
    });
    const unwatchControllers = storage.watch(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY, () => {
      void refreshControllers();
    });
    const unwatchStatus = storage.watch(LOCAL_AGENT_STATUS_STORAGE_KEY, () => {
      void refreshStatus();
    });
    const unwatchNotice = storage.watch(LOCAL_AGENT_PAIRING_NOTICE_STORAGE_KEY, () => {
      void refreshNotice();
    });

    return () => {
      unwatchSettings();
      unwatchControllers();
      unwatchStatus();
      unwatchNotice();
    };
  }, []);

  useEffect(() => {
    if (enabled !== true) {
      setPairingPermissionGranted(undefined);
      return;
    }

    let active = true;
    const refreshPairingPermission = async (): Promise<void> => {
      const granted = await readPairingPermission();

      if (active) {
        setPairingPermissionGranted(granted);
      }
    };
    const onPermissionChanged = (change: { permissions?: string[] }): void => {
      if (change.permissions?.includes('webNavigation') === true) {
        void refreshPairingPermission();
      }
    };

    void refreshPairingPermission();

    try {
      browser.permissions.onAdded?.addListener(onPermissionChanged);
      browser.permissions.onRemoved?.addListener(onPermissionChanged);
    } catch {
      // Permission events unavailable; toggling the switch still re-reads the state.
    }

    return () => {
      active = false;
      try {
        browser.permissions.onAdded?.removeListener?.(onPermissionChanged);
        browser.permissions.onRemoved?.removeListener?.(onPermissionChanged);
      } catch {
        // The listener is already gone.
      }
    };
  }, [enabled, pairingPermissionCheck]);

  const onToggle = useCallback(() => {
    if (enabled === undefined) {
      return;
    }

    const next = !enabled;
    setEnabled(next);
    setSaveError(false);
    setCommandError(null);

    // Rapid toggles each write the whole record; one chain keeps the last click authoritative.
    void saveChainRef.current.enqueue(async () => {
      try {
        await setLocalAgentsEnabled({
          next,
          requestPermission: requestLocalAgentPermissions,
          storage,
        });
      } catch {
        setEnabled(!next);
        setSaveError(true);
      } finally {
        setPairingPermissionCheck(check => check + 1);
      }
    });
  }, [enabled]);

  const onAllowPairingPermission = useCallback(() => {
    void (async (): Promise<void> => {
      await requestLocalAgentPermissions();
      setPairingPermissionGranted(await readPairingPermission());
    })();
  }, []);

  const onCommand = useCallback((command: LocalAgentsCommand) => {
    setCommandError(null);
    void (async (): Promise<void> => {
      if (!(await sendLocalAgentCommand(command))) {
        setCommandError(command.kind);
      }
    })();
  }, []);

  const view = deriveLocalAgentsSettingsView({ controllers, enabled, now: statusReadAt, status });
  const pairingPermissionMissing =
    enabled === true &&
    (pairingPermissionGranted === false ||
      (pairingPermissionGranted !== true && pairingNotice === 'permission_required'));

  return (
    <section
      aria-label="Local agents"
      className="min-w-0 rounded-xl border border-border bg-surface-raised p-3"
    >
      <h2 className="type-label text-foreground-muted">Local agents</h2>

      <div className="mt-2 flex flex-col gap-2">
        <SettingsToggle
          checked={enabled === true}
          description={SWITCH_DESCRIPTION}
          disabled={enabled === undefined}
          label={SWITCH_LABEL}
          onToggle={onToggle}
        />
        {saveError ? <p className="type-body text-status-red-400">{SAVE_ERROR_MESSAGE}</p> : null}
      </div>

      {loadError ? (
        <p className="type-body mt-2 text-status-red-400">{LOAD_ERROR_MESSAGE}</p>
      ) : null}

      {pairingPermissionMissing ? (
        <div className="mt-2 flex items-center justify-between gap-2">
          <p className="type-body text-foreground-muted">{PAIRING_PERMISSION_HINT}</p>
          <button className={secondaryButtonClass} onClick={onAllowPairingPermission} type="button">
            {ALLOW_PAIRING_PERMISSION_LABEL}
          </button>
        </div>
      ) : null}

      {pairingNotice === null || pairingNotice === 'permission_required' ? null : (
        <p className="type-body mt-2 text-foreground-muted">
          {PAIRING_NOTICE_HINTS[pairingNotice]}
        </p>
      )}

      <LocalAgentsPairedClis endpoints={view.loopbackEndpoints} />

      {view.emptyState === 'host_missing_not_installed' ? (
        <p className="type-body mt-2 text-foreground-muted">{HOST_MISSING_HINT}</p>
      ) : null}

      {view.emptyState === 'host_missing_permission' ? (
        <div className="mt-2 flex items-center justify-between gap-2">
          <p className="type-body text-foreground-muted">{HOST_MISSING_PERMISSION_HINT}</p>
          <button className={secondaryButtonClass} onClick={onAllowPairingPermission} type="button">
            {ALLOW_PERMISSION_LABEL}
          </button>
        </div>
      ) : null}

      {view.emptyState === 'waiting' ? (
        <p className="type-body mt-2 text-foreground-muted">{WAITING_HINT}</p>
      ) : null}

      {view.emptyState === 'connected' ? (
        <p className="type-body mt-2 text-foreground-muted">{IDLE_HINT}</p>
      ) : null}

      {view.controllers.length > 0 ? (
        <>
          <div className="mt-3 flex items-center justify-between gap-2">
            <p className="type-label text-foreground-muted">Connected agents</p>
            <button
              className={secondaryButtonClass}
              onClick={() => {
                onCommand({ kind: 'stop_all' });
              }}
              type="button"
            >
              {STOP_ALL_LABEL}
            </button>
          </div>
          <ul className="mt-2 flex flex-col gap-2">
            {view.controllers.map(controller => (
              <li
                className="min-w-0 rounded-md border border-border bg-surface-background p-2"
                key={controller.controllerId}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p
                      className="type-label truncate text-foreground"
                      title={controller.controllerId}
                    >
                      {controller.controllerId.slice(0, 8)}
                    </p>
                    <p className="type-body text-foreground-muted">{controller.transport}</p>
                  </div>
                  <button
                    aria-label={`${DISCONNECT_LABEL} ${controller.controllerId.slice(0, 8)}`}
                    className={secondaryButtonClass}
                    onClick={() => {
                      onCommand({ controllerId: controller.controllerId, kind: 'disconnect' });
                    }}
                    type="button"
                  >
                    {DISCONNECT_LABEL}
                  </button>
                </div>
                <ul className="mt-2 flex flex-col gap-1">
                  {controller.sessions.map(session => (
                    <li className="min-w-0" key={session.sessionHandle}>
                      <p className="type-body truncate text-foreground">
                        {session.title === '' ? session.sessionId : session.title}
                      </p>
                      <p className="type-label truncate text-foreground-muted" title={session.cwd}>
                        {session.cwd}
                      </p>
                      <p className="type-label text-foreground-muted">CLI {session.cliVersion}</p>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </>
      ) : null}

      {enabled === true && commandError !== null ? (
        <p className="type-body mt-2 text-status-red-400">
          {LOCAL_AGENTS_COMMAND_ERRORS[commandError]}
        </p>
      ) : null}
    </section>
  );
};
