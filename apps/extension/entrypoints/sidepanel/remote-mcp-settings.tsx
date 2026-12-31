/* eslint-disable max-lines */
import { storage } from '#imports';
import { useAtom, useStore } from 'jotai';
import { ChevronDown, ChevronRight, KeyRound, Plus, RefreshCw, Server, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { JSX } from 'react';
import { accountScopeGeneration } from '@/src/shared/account-scope';
import type { RemoteMcpServer, RemoteMcpStore } from './remote-mcp-settings-logic';
import {
  loadRemoteMcpSnapshotWithRetry,
  loadRemoteMcpStoreRevision,
  updateRemoteMcpStore,
} from '../../src/shared/remote-mcp-storage';
import {
  remoteMcpHydratedAtom,
  remoteMcpStoreAtom,
  remoteMcpStoreRevisionAtom,
} from './agent-chat-atoms';
import { ErrorNotice } from './error-notice';
import { connectAndPersistRemoteMcpServer, invalidateRemoteMcpSession } from './remote-mcp-client';
import {
  applyUpsert,
  buildDraftFromForm,
  formatLastConnected,
  formatToolCount,
  getConnectButtonLabel,
  isSameRemoteMcpUrl,
  isSecretSaved,
  needsCredentials,
  removeServer,
  toolsToJsonString,
} from './remote-mcp-settings-logic';

type AuthType = 'none' | 'bearer' | 'header' | 'oauth';

interface FormState {
  allowInSafeMode: boolean;
  authType: AuthType;
  bearerToken: string;
  displayName: string;
  enabled: boolean;
  headerName: string;
  headerValue: string;
  id?: string;
  url: string;
}

const authTypeValues: AuthType[] = ['none', 'bearer', 'header', 'oauth'];

const isAuthType = (value: string): value is AuthType =>
  (authTypeValues as string[]).includes(value);

/* A rejected save keeps the store untouched; an accepted one carries the saved store. */
type SaveOutcome =
  | { readonly error: string }
  | {
      readonly error: null;
      readonly previousIds: ReadonlySet<string>;
      readonly store: RemoteMcpStore;
    };

const defaultForm = (): FormState => ({
  allowInSafeMode: false,
  authType: 'none',
  bearerToken: '',
  displayName: '',
  enabled: true,
  headerName: '',
  headerValue: '',
  url: '',
});

const formFromServer = (server: RemoteMcpServer): FormState => {
  const { auth } = server;
  const authType: AuthType =
    auth.type === 'bearer' || auth.type === 'header' || auth.type === 'oauth' ? auth.type : 'none';
  const headerName = auth.type === 'header' ? auth.headerName : '';
  return {
    allowInSafeMode: server.allowInSafeMode,
    authType,
    bearerToken: '',
    displayName: server.displayName,
    enabled: server.enabled,
    headerName,
    headerValue: '',
    id: server.id,
    url: server.url,
  };
};

const inputClass =
  'h-8 w-full rounded-md border border-border-strong bg-input-bg px-2 type-body text-foreground outline-none transition placeholder:text-foreground-subtle focus-visible:ring-2 focus-visible:ring-brand-primary-ring ring-offset-2 ring-offset-surface-background';

const labelClass = 'type-label text-foreground-muted';

const filledSecondaryButtonClass =
  'rounded-md border border-border bg-surface-overlay type-label text-foreground-on-secondary outline-none transition hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-brand-primary-ring ring-offset-2 ring-offset-surface-background';

const SavedSecret = ({ onReplace }: { onReplace: () => void }): JSX.Element => (
  <div className="flex items-center gap-2">
    <span className="type-body text-foreground-muted">••••••• saved</span>
    <button
      className="type-label text-foreground-muted underline hover:text-foreground"
      onClick={onReplace}
      type="button"
    >
      Replace
    </button>
  </div>
);

const Field = ({
  children,
  htmlFor,
  label,
}: {
  children: JSX.Element;
  htmlFor: string;
  label: string;
}): JSX.Element => (
  <div className="flex flex-col gap-1">
    <label className={labelClass} htmlFor={htmlFor}>
      {label}
    </label>
    {children}
  </div>
);

const SecretField = ({
  htmlFor,
  label,
  onChange,
  onReplace,
  placeholder,
  saved,
  show,
  value,
}: {
  htmlFor: string;
  label: string;
  onChange: (value: string) => void;
  onReplace: () => void;
  placeholder: string;
  saved: boolean;
  show: boolean;
  value: string;
}): JSX.Element => (
  <Field htmlFor={htmlFor} label={label}>
    {saved && !show ? (
      <SavedSecret onReplace={onReplace} />
    ) : (
      <input
        className={inputClass}
        id={htmlFor}
        onChange={ev => {
          onChange(ev.target.value);
        }}
        placeholder={placeholder}
        type="password"
        value={value}
      />
    )}
  </Field>
);

const ServerForm = ({
  existingServer,
  onCancel,
  onSave,
}: {
  existingServer?: RemoteMcpServer;
  onCancel: () => void;
  onSave: (form: FormState) => Promise<string | null>;
}): JSX.Element => {
  const [form, setForm] = useState<FormState>(
    existingServer === undefined ? defaultForm() : formFromServer(existingServer)
  );
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [showBearerInput, setShowBearerInput] = useState(false);
  const [showHeaderValueInput, setShowHeaderValueInput] = useState(false);
  const secretSaved =
    existingServer !== undefined &&
    isSecretSaved(existingServer) &&
    existingServer.auth.type === form.authType &&
    isSameRemoteMcpUrl(form.url, existingServer.url);

  const set = <Key extends keyof FormState>(key: Key, value: FormState[Key]): void => {
    setForm(prev => ({ ...prev, [key]: value }));
  };

  const handleSubmit = async (ev: { preventDefault: () => void }): Promise<void> => {
    ev.preventDefault();
    setError(null);
    setSaving(true);
    const saveError = await onSave(form);
    setSaving(false);
    if (saveError !== null) {
      setError(saveError);
    }
  };

  return (
    <form className="flex flex-col gap-3" onSubmit={ev => void handleSubmit(ev)}>
      <Field htmlFor="displayName" label="Name">
        <input
          className={inputClass}
          id="displayName"
          onChange={ev => {
            set('displayName', ev.target.value);
          }}
          placeholder="My MCP Server"
          required
          type="text"
          value={form.displayName}
        />
      </Field>
      <Field htmlFor="url" label="URL">
        <input
          className={inputClass}
          id="url"
          onChange={ev => {
            set('url', ev.target.value);
          }}
          placeholder="https://example.com/mcp"
          required
          type="text"
          value={form.url}
        />
      </Field>
      <Field htmlFor="authType" label="Auth">
        <select
          className={inputClass}
          id="authType"
          onChange={ev => {
            const { value } = ev.target;
            if (isAuthType(value)) {
              set('authType', value);
            }
          }}
          value={form.authType}
        >
          <option value="none">None</option>
          <option value="bearer">Bearer token</option>
          <option value="header">Custom header</option>
          <option value="oauth">OAuth</option>
        </select>
      </Field>
      {form.authType === 'bearer' ? (
        <SecretField
          htmlFor="bearerToken"
          label="Bearer token"
          onChange={value => {
            set('bearerToken', value);
          }}
          onReplace={() => {
            setShowBearerInput(true);
          }}
          placeholder="Token"
          saved={secretSaved}
          show={showBearerInput}
          value={form.bearerToken}
        />
      ) : null}
      {form.authType === 'header' ? (
        <>
          <Field htmlFor="headerName" label="Header name">
            <input
              className={inputClass}
              id="headerName"
              onChange={ev => {
                set('headerName', ev.target.value);
              }}
              placeholder="X-Api-Key"
              required
              type="text"
              value={form.headerName}
            />
          </Field>
          <SecretField
            htmlFor="headerValue"
            label="Header value"
            onChange={value => {
              set('headerValue', value);
            }}
            onReplace={() => {
              setShowHeaderValueInput(true);
            }}
            placeholder="Value"
            saved={secretSaved}
            show={showHeaderValueInput}
            value={form.headerValue}
          />
        </>
      ) : null}
      <div className="flex items-center gap-2">
        <input
          checked={form.enabled}
          className="rounded border border-border-strong"
          id="enabled"
          onChange={ev => {
            set('enabled', ev.target.checked);
          }}
          type="checkbox"
        />
        <label className="type-body text-foreground" htmlFor="enabled">
          Enabled
        </label>
      </div>
      <div className="flex items-center gap-2">
        <input
          checked={form.allowInSafeMode}
          className="rounded border border-border-strong"
          id="allowInSafeMode"
          onChange={ev => {
            set('allowInSafeMode', ev.target.checked);
          }}
          type="checkbox"
        />
        <label className="type-body text-foreground" htmlFor="allowInSafeMode">
          Allow in safe mode
        </label>
      </div>
      {error === null ? null : <p className="type-label text-status-red-400">{error}</p>}
      {/* The settings dialog scrolls; keep the form's primary action reachable at every panel width. */}
      <div className="sticky bottom-0 z-10 flex gap-2 bg-surface-raised pt-2">
        <button
          className={`h-9 flex-1 px-3 ${filledSecondaryButtonClass} disabled:cursor-not-allowed disabled:bg-surface-selected disabled:text-foreground-subtle`}
          disabled={saving}
          type="submit"
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
        <button
          className={`h-9 px-3 ${filledSecondaryButtonClass}`}
          onClick={onCancel}
          type="button"
        >
          Cancel
        </button>
      </div>
    </form>
  );
};

const connectControlLabel = (
  busy: boolean,
  addCredentials: boolean,
  status: RemoteMcpServer['status']
): string => {
  if (busy) {
    return 'Connecting…';
  }

  return addCredentials ? 'Add credentials' : getConnectButtonLabel(status);
};

const connectControlIcon = (busy: boolean, addCredentials: boolean): JSX.Element => {
  if (busy) {
    return <RefreshCw aria-hidden="true" className="size-3 animate-spin" />;
  }

  return addCredentials ? (
    <KeyRound aria-hidden="true" className="size-3" />
  ) : (
    <RefreshCw aria-hidden="true" className="size-3" />
  );
};

const ServerRow = ({
  busy,
  onConnect,
  onEdit,
  onRemove,
  server,
}: {
  busy: boolean;
  onConnect: (server: RemoteMcpServer) => Promise<void>;
  onEdit: (server: RemoteMcpServer) => void;
  onRemove: (serverId: string) => void;
  server: RemoteMcpServer;
}): JSX.Element => {
  const [expanded, setExpanded] = useState(false);
  const addCredentials = needsCredentials(server);

  return (
    <div className="min-w-0 rounded-xl border border-border bg-surface-raised p-3">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <button
            className="flex items-center gap-1 text-left"
            onClick={() => {
              setExpanded(prev => !prev);
            }}
            type="button"
          >
            {expanded ? (
              <ChevronDown aria-hidden="true" className="size-4 shrink-0 text-foreground-muted" />
            ) : (
              <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-foreground-muted" />
            )}
            <span className="type-body font-medium text-foreground">{server.displayName}</span>
          </button>
          <p className="ml-5 break-all type-label text-foreground-muted">{server.url}</p>
          <p className="ml-5 flex items-center gap-1 type-label text-foreground-muted">
            {busy ? (
              <>
                <RefreshCw aria-hidden="true" className="size-3 animate-spin" />
                Connecting…
              </>
            ) : (
              <>
                {formatToolCount(server.cachedTools.length)} ·{' '}
                {formatLastConnected(server.lastConnectedAt)}
              </>
            )}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            className={`flex h-9 items-center gap-1 px-2 ${filledSecondaryButtonClass} disabled:cursor-not-allowed disabled:bg-surface-selected disabled:text-foreground-subtle`}
            disabled={busy}
            onClick={() => {
              if (addCredentials) {
                onEdit(server);
                return;
              }
              void onConnect(server);
            }}
            type="button"
          >
            {connectControlIcon(busy, addCredentials)}
            {connectControlLabel(busy, addCredentials, server.status)}
          </button>
          <button
            aria-label={`Edit ${server.displayName}`}
            className={`flex size-8 items-center justify-center ${filledSecondaryButtonClass}`}
            onClick={() => {
              onEdit(server);
            }}
            type="button"
          >
            <Server aria-hidden="true" className="size-4" />
          </button>
          <button
            aria-label={`Remove ${server.displayName}`}
            className="flex size-8 items-center justify-center rounded-md border border-border bg-surface-overlay text-foreground-on-secondary outline-none transition hover:border-status-red-500/50 hover:bg-status-red-500/10 hover:text-status-red-300 focus-visible:ring-2 focus-visible:ring-brand-primary-ring ring-offset-2 ring-offset-surface-background"
            onClick={() => {
              onRemove(server.id);
            }}
            type="button"
          >
            <Trash2 aria-hidden="true" className="size-4" />
          </button>
        </div>
      </div>
      {server.lastError === undefined ? null : (
        <div className="mt-2">
          <ErrorNotice retryable={false} title={server.lastError} />
        </div>
      )}
      {expanded && server.cachedTools.length > 0 ? (
        <div className="mt-2 overflow-x-auto">
          <pre className="font-mono text-xs text-foreground-muted">
            {toolsToJsonString(server.cachedTools)}
          </pre>
        </div>
      ) : null}
    </div>
  );
};

export const RemoteMcpSettings = (): JSX.Element => {
  const [store, setStore] = useAtom(remoteMcpStoreAtom);
  const [, setIsHydrated] = useAtom(remoteMcpHydratedAtom);
  const [, setHydratedRevision] = useAtom(remoteMcpStoreRevisionAtom);
  const jotaiStore = useStore();
  const [showAddForm, setShowAddForm] = useState(false);
  const [editingServer, setEditingServer] = useState<RemoteMcpServer | null>(null);
  /* A saved server connects immediately, so its row must show that attempt rather than read as idle. */
  const [connectingIds, setConnectingIds] = useState<readonly string[]>([]);

  useEffect(() => {
    let cancelled = false;
    const abort = new AbortController();
    const generation = accountScopeGeneration();
    void (async () => {
      try {
        if (jotaiStore.get(remoteMcpHydratedAtom)) {
          // Reuse the hydrated atom only while the persisted revision still matches.
          const currentRevision = await loadRemoteMcpStoreRevision(storage);
          if (
            cancelled ||
            accountScopeGeneration() !== generation ||
            (currentRevision !== undefined &&
              currentRevision === jotaiStore.get(remoteMcpStoreRevisionAtom))
          ) {
            return;
          }
        }
        const snapshot = await loadRemoteMcpSnapshotWithRetry(storage, abort.signal);
        if (cancelled || snapshot === null || accountScopeGeneration() !== generation) {
          return;
        }
        setStore(snapshot.store);
        setHydratedRevision(snapshot.revision);
        setIsHydrated(true);
      } catch {
        // A failed hydration leaves the shared store and hydration flag untouched.
      }
    })();
    return () => {
      cancelled = true;
      abort.abort();
    };
  }, [jotaiStore, setHydratedRevision, setIsHydrated, setStore]);

  const connectServer = async (server: RemoteMcpServer): Promise<void> => {
    setConnectingIds(prev => (prev.includes(server.id) ? prev : [...prev, server.id]));

    try {
      const nextServers = await connectAndPersistRemoteMcpServer({
        fetch: globalThis.fetch,
        server,
        storageArea: storage,
      });
      if (nextServers !== undefined) {
        setStore({ servers: nextServers });
      }
    } finally {
      setConnectingIds(prev => prev.filter(id => id !== server.id));
    }
  };

  const handleSave = async (form: FormState): Promise<string | null> => {
    const existing = editingServer;
    const outcome = await updateRemoteMcpStore<SaveOutcome>(storage, freshStore => {
      const existingServer = freshStore.servers.find(server => server.id === form.id);
      const draft = buildDraftFromForm(form, existingServer?.auth, existingServer?.url);
      const previousIds = new Set(freshStore.servers.map(server => server.id));
      const upserted = applyUpsert(freshStore, draft);
      if (upserted.error !== null) {
        return { result: { error: upserted.error }, store: freshStore };
      }
      return {
        result: { error: null, previousIds, store: upserted.store },
        store: upserted.store,
      };
    });
    if (outcome.status === 'superseded') {
      return 'The account changed while saving. Try again.';
    }
    const saved = outcome.result;
    if (saved.error !== null) {
      return saved.error;
    }
    const { previousIds, store: nextStore } = saved;
    setStore(nextStore);
    setShowAddForm(false);
    setEditingServer(null);
    const savedServer =
      existing === null
        ? nextStore.servers.find(candidate => !previousIds.has(candidate.id))
        : nextStore.servers.find(candidate => candidate.id === existing.id);
    if (savedServer !== undefined) {
      await connectServer(savedServer);
    }
    return null;
  };

  const handleRemove = async (serverId: string): Promise<void> => {
    const outcome = await updateRemoteMcpStore(storage, freshStore => {
      const removedStore = removeServer(freshStore, serverId);
      return { result: removedStore, store: removedStore };
    });
    if (outcome.status === 'superseded') {
      return;
    }
    invalidateRemoteMcpSession(serverId);
    setStore(outcome.result);
  };

  const handleEdit = (server: RemoteMcpServer): void => {
    setEditingServer(server);
    setShowAddForm(false);
  };

  const handleCancelForm = (): void => {
    setShowAddForm(false);
    setEditingServer(null);
  };

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <h2 className="type-label text-foreground-muted">Remote MCP servers</h2>
      {store.servers.map(server =>
        editingServer?.id === server.id ? (
          <div className="rounded-xl border border-border bg-surface-raised p-3" key={server.id}>
            <ServerForm existingServer={server} onCancel={handleCancelForm} onSave={handleSave} />
          </div>
        ) : (
          <ServerRow
            busy={connectingIds.includes(server.id)}
            key={server.id}
            onConnect={connectServer}
            onEdit={handleEdit}
            onRemove={serverId => void handleRemove(serverId)}
            server={server}
          />
        )
      )}
      {showAddForm ? (
        <div className="rounded-xl border border-border bg-surface-raised p-3">
          <ServerForm onCancel={handleCancelForm} onSave={handleSave} />
        </div>
      ) : (
        <button
          className={`flex h-9 items-center gap-2 px-3 ${filledSecondaryButtonClass}`}
          onClick={() => {
            setEditingServer(null);
            setShowAddForm(true);
          }}
          type="button"
        >
          <Plus aria-hidden="true" className="size-4" />
          Add server
        </button>
      )}
    </div>
  );
};
