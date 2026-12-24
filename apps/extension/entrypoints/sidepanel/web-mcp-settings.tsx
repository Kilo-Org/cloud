import { storage } from '#imports';
import type { JSX } from 'react';
import { useCallback } from 'react';
import { loadWebMcpSettings, saveWebMcpSettings } from '@/src/shared/web-mcp-settings';
import type { WebMcpSettings as WebMcpSettingsValue } from '@/src/shared/web-mcp-settings';
import { useOptimisticSettings } from './use-optimistic-settings';
import { SettingsToggle } from './workflow-settings';

const LOAD_ERROR_MESSAGE = "Couldn't load the setting. Try again.";
const SAVE_ERROR_MESSAGE = "Couldn't save the setting. Try again.";
const LABEL = 'Allow WebMCP in safe mode';
const DESCRIPTION = 'Dangerous mode enables page tools without this setting.';

const secondaryButtonClass =
  'type-label h-8 rounded-md border border-border bg-surface-overlay px-3 text-foreground-on-secondary transition hover:bg-surface-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface-background';

const INITIAL_SETTINGS: WebMcpSettingsValue = { allowWebMcpInSafeMode: false };

const loadSettings = (): Promise<WebMcpSettingsValue> => loadWebMcpSettings(storage);
const saveSettings = (settings: WebMcpSettingsValue): Promise<void> =>
  saveWebMcpSettings(storage, settings);

export const WebMcpSettings = (): JSX.Element => {
  /* The toggle stays disabled until the setting is successfully read, so a
     failed read never presents the default as the stored value. */
  const {
    isLoaded,
    loadError,
    reload,
    retrySave,
    saveErrorValue,
    saveValue,
    saving,
    value: settings,
  } = useOptimisticSettings<WebMcpSettingsValue>({
    initialValue: INITIAL_SETTINGS,
    load: loadSettings,
    save: saveSettings,
  });
  const allowWebMcpInSafeMode = settings.allowWebMcpInSafeMode;

  const onToggle = useCallback(() => {
    saveValue({ allowWebMcpInSafeMode: !allowWebMcpInSafeMode });
  }, [allowWebMcpInSafeMode, saveValue]);

  return (
    <section
      aria-label="WebMCP"
      className="min-w-0 rounded-xl border border-border bg-surface-raised p-3"
    >
      <h2 className="type-label text-foreground-muted">WebMCP</h2>
      <div className="mt-2 flex flex-col gap-3">
        <SettingsToggle
          checked={allowWebMcpInSafeMode}
          description={DESCRIPTION}
          disabled={!isLoaded || saving}
          label={LABEL}
          onToggle={onToggle}
        />

        {loadError ? (
          <div className="flex flex-col gap-2">
            <p className="type-body text-status-red-400">{LOAD_ERROR_MESSAGE}</p>
            <div className="flex justify-end">
              <button
                aria-label="Retry loading WebMCP settings"
                className={secondaryButtonClass}
                onClick={reload}
                type="button"
              >
                Retry
              </button>
            </div>
          </div>
        ) : null}

        {saveErrorValue === undefined ? null : (
          <div className="flex flex-col gap-2">
            <p className="type-body text-status-red-400">{SAVE_ERROR_MESSAGE}</p>
            <div className="flex justify-end">
              <button
                aria-label="Retry saving WebMCP settings"
                className={secondaryButtonClass}
                onClick={retrySave}
                type="button"
              >
                Retry
              </button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
};
