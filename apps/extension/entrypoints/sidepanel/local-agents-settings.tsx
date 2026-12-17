/* eslint-disable import/max-dependencies, max-lines -- the section reads settings, controllers, status, the pairing notice, and the command channel */
import { browser, storage } from '#imports';
import type { JSX } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  LOCAL_AGENT_CONTROLLERS_STORAGE_KEY,
  loadLocalAgentConnectedAgents,
} from '@/src/shared/local-agents/registry';
import type { LocalAgentConnectedAgent } from '@/src/shared/local-agents/registry';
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
import { deriveLocalAgentsSettingsView } from './local-agents-settings-state';
import { SettingsToggle } from './workflow-settings';

const SWITCH_LABEL = 'Allow local agents';
const SWITCH_DESCRIPTION =
  'Let Kilo CLI agents control this browser. Everything stays on this machine.';
const HOST_MISSING_HINT = 'Kilo CLI not found. Run any Kilo CLI command once.';
const HOST_MISSING_PERMISSION_HINT =
  'Native messaging is blocked. Turn the switch off and on, then allow the permission prompt.';
const PAIRING_NOTICE_HINTS = {
  expired: 'Pairing link expired. Run pairing again.',
  invalid: 'The Kilo CLI sent an invalid pairing response. Update the Kilo CLI and the extension.',
  not_allowed:
    'The CLI did not allow this browser. Run any Kilo CLI command once, then pair again.',
  unreachable: 'Could not reach the Kilo CLI. Make sure it is running, then run pairing again.',
} satisfies Record<LocalAgentPairingNotice, string>;
const WAITING_HINT = 'Waiting for a Kilo CLI…';
const IDLE_HINT = 'No agents connected.';
const LOAD_ERROR_MESSAGE = "Couldn't load local agents. Try again.";
const SAVE_ERROR_MESSAGE = "Couldn't save the setting. Try again.";
const STOP_ALL_LABEL = 'Stop all';
const DISCONNECT_LABEL = 'Disconnect';

const secondaryButtonClass =
  'type-label h-8 rounded-md border border-border bg-surface-overlay px-3 text-foreground-on-secondary transition hover:bg-surface-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface-background';

/* Chrome can leave the permission prompt unanswered, so the switch must not wait on it forever. */
const PERMISSION_WAIT_MS = 2000;

type LoadSliceKey = 'controllers' | 'pairingNotice' | 'settings' | 'status';

const NO_LOAD_ERRORS = {
  controllers: false,
  pairingNotice: false,
  settings: false,
  status: false,
} satisfies Record<LoadSliceKey, boolean>;

/**
 * Requests the two optional permissions from the toggle's own user gesture:
 * `nativeMessaging` for the native host and `downloads`, which the browser
 * cannot grant at install time without disabling the extension for every
 * existing user. A refusal or a prompt nobody answers is not an error: the
 * native endpoint reports `host_missing`, the loopback endpoint still works, and
 * every step still runs — but without `downloads` no download can be held or
 * cancelled, so a file a step does start is reported as possibly saved instead
 * of being guarded.
 */
const requestLocalAgentPermissions = async (): Promise<void> => {
  const settled = Promise.withResolvers<void>();
  const timer = setTimeout(settled.resolve, PERMISSION_WAIT_MS);

  try {
    await Promise.race([
      browser.permissions.request({ permissions: ['downloads', 'nativeMessaging'] }),
      settled.promise,
    ]);
  } catch {
    // Denied or unsupported; the transport reports the state.
  } finally {
    clearTimeout(timer);
  }
};

export const LocalAgentsSettings = (): JSX.Element => {
  const [enabled, setEnabled] = useState<boolean | undefined>();
  const [agents, setAgents] = useState<LocalAgentConnectedAgent[]>([]);
  const [status, setStatus] = useState<LocalAgentEndpointStatus[]>([]);
  /* When the status was read: a paired CLI's reachability is judged against it, not against render time. */
  const [statusReadAt, setStatusReadAt] = useState(0);
  const [pairingNotice, setPairingNotice] = useState<LocalAgentPairingNotice | null>(null);
  const [loadErrors, setLoadErrors] = useState<Record<LoadSliceKey, boolean>>(NO_LOAD_ERRORS);
  const [saveError, setSaveError] = useState(false);
  /* Not tied to the rows: the background clears them before the step that can fail, so the error outlives them. */
  const [commandError, setCommandError] = useState<LocalAgentsCommand['kind'] | null>(null);
  const saveChainRef = useRef(createSerialAsyncChain());
  const mountedRef = useRef(true);
  const loadSequenceRef = useRef<Record<LoadSliceKey, number>>({
    controllers: 0,
    pairingNotice: 0,
    settings: 0,
    status: 0,
  });

  const loadSlice = useCallback(
    async <Value,>(
      key: LoadSliceKey,
      load: () => Promise<Value>,
      apply: (value: Value) => void
    ): Promise<void> => {
      const sequence = ++loadSequenceRef.current[key];
      const isCurrent = () => mountedRef.current && loadSequenceRef.current[key] === sequence;

      try {
        const value = await load();

        if (!isCurrent()) {
          return;
        }

        apply(value);
        setLoadErrors(previous => (previous[key] ? { ...previous, [key]: false } : previous));
      } catch {
        if (!isCurrent()) {
          return;
        }

        setLoadErrors(previous => (previous[key] ? previous : { ...previous, [key]: true }));
      }
    },
    []
  );

  useEffect(() => {
    mountedRef.current = true;

    const loadSettings = () => {
      void loadSlice(
        'settings',
        () => loadLocalAgentSettings(storage),
        settings => {
          setEnabled(settings.enabled);
        }
      );
    };
    const loadControllers = () => {
      void loadSlice(
        'controllers',
        () => loadLocalAgentConnectedAgents(storage),
        nextAgents => {
          setAgents(nextAgents);
        }
      );
    };
    const loadStatus = () => {
      void loadSlice(
        'status',
        () => loadLocalAgentStatus(storage),
        nextStatus => {
          setStatus(nextStatus);
          setStatusReadAt(Date.now());
        }
      );
    };
    const loadNotice = () => {
      void loadSlice(
        'pairingNotice',
        () => loadPairingNotice(storage),
        nextNotice => {
          setPairingNotice(nextNotice);
        }
      );
    };

    loadSettings();
    loadControllers();
    loadStatus();
    loadNotice();

    const unwatchSettings = storage.watch(LOCAL_AGENT_SETTINGS_STORAGE_KEY, loadSettings);
    const unwatchControllers = storage.watch(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY, loadControllers);
    const unwatchStatus = storage.watch(LOCAL_AGENT_STATUS_STORAGE_KEY, loadStatus);
    const unwatchNotice = storage.watch(LOCAL_AGENT_PAIRING_NOTICE_STORAGE_KEY, loadNotice);

    return () => {
      mountedRef.current = false;
      unwatchSettings();
      unwatchControllers();
      unwatchStatus();
      unwatchNotice();
    };
  }, [loadSlice]);

  const loadError = Object.values(loadErrors).some(Boolean);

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
      }
    });
  }, [enabled]);

  const onCommand = useCallback((command: LocalAgentsCommand) => {
    setCommandError(null);
    void (async (): Promise<void> => {
      if (!(await sendLocalAgentCommand(command))) {
        setCommandError(command.kind);
      }
    })();
  }, []);

  const view = deriveLocalAgentsSettingsView({ agents, enabled, now: statusReadAt, status });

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

      {pairingNotice === null ? null : (
        <p className="type-body mt-2 text-foreground-muted">
          {PAIRING_NOTICE_HINTS[pairingNotice]}
        </p>
      )}

      <LocalAgentsPairedClis endpoints={view.loopbackEndpoints} />

      {view.emptyState === 'host_missing_not_installed' ? (
        <p className="type-body mt-2 text-foreground-muted">{HOST_MISSING_HINT}</p>
      ) : null}

      {view.emptyState === 'host_missing_permission' ? (
        <p className="type-body mt-2 text-foreground-muted">{HOST_MISSING_PERMISSION_HINT}</p>
      ) : null}

      {view.emptyState === 'waiting' ? (
        <p className="type-body mt-2 text-foreground-muted">{WAITING_HINT}</p>
      ) : null}

      {view.emptyState === 'connected' ? (
        <p className="type-body mt-2 text-foreground-muted">{IDLE_HINT}</p>
      ) : null}

      {view.controllerGroups.length > 0 ? (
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
            {view.controllerGroups.map(group => (
              <li
                className="min-w-0 rounded-md border border-border bg-surface-background p-2"
                key={group.controllerId}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="type-label truncate text-foreground" title={group.controllerId}>
                      {group.controllerId.slice(0, 8)}
                    </p>
                    <p className="type-body text-foreground-muted">{group.transport}</p>
                  </div>
                  <button
                    aria-label={`${DISCONNECT_LABEL} ${group.controllerId.slice(0, 8)}`}
                    className={secondaryButtonClass}
                    onClick={() => {
                      onCommand({ controllerId: group.controllerId, kind: 'disconnect' });
                    }}
                    type="button"
                  >
                    {DISCONNECT_LABEL}
                  </button>
                </div>
                <ul className="mt-2 flex flex-col gap-1">
                  {group.agents.map(agent => (
                    <li className="min-w-0" key={agent.sessionHandle}>
                      <p className="type-body truncate text-foreground">
                        {agent.title === '' ? agent.sessionId : agent.title}
                      </p>
                      <p className="type-label truncate text-foreground-muted" title={agent.cwd}>
                        {agent.cwd}
                      </p>
                      <p className="type-label text-foreground-muted">CLI {agent.cliVersion}</p>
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
