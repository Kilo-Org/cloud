import { storage } from '#imports';
import type { JSX } from 'react';
import { useCallback } from 'react';
import { loadWebMcpSettings, saveWebMcpSettings } from '@/src/shared/web-mcp-settings';
import { useOptimisticSettings } from './use-optimistic-settings';
import { SettingsToggle } from './workflow-settings';

const LOAD_ERROR_MESSAGE = "Couldn't load the setting. Try again.";
const SAVE_ERROR_MESSAGE = "Couldn't save the setting. Try again.";
const LABEL = 'Allow WebMCP in safe mode';
const DESCRIPTION = 'Dangerous mode enables page tools without this setting.';

const loadSettingsFromStorage = async () =>
  (await loadWebMcpSettings(storage)).allowWebMcpInSafeMode;
const saveSettingsToStorage = (next: boolean) =>
  saveWebMcpSettings(storage, { allowWebMcpInSafeMode: next });

const secondaryButtonClass =
  'type-label h-8 rounded-md border border-border bg-surface-overlay px-3 text-foreground-on-secondary transition hover:bg-surface-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface-background';

export const WebMcpSettings = (): JSX.Element => {
  const {
    value: allowWebMcpInSafeMode,
    loadError,
    reload: loadSettings,
    retrySave,
    save: persistSettings,
    saveError: saveErrorValue,
    saving,
  } = useOptimisticSettings({
    load: loadSettingsFromStorage,
    save: saveSettingsToStorage,
  });

  const onToggle = useCallback(() => {
    if (allowWebMcpInSafeMode === undefined || saving) {
      return;
    }
    persistSettings(!allowWebMcpInSafeMode);
  }, [allowWebMcpInSafeMode, persistSettings, saving]);

  return (
    <section
      aria-label="WebMCP"
      className="min-w-0 rounded-xl border border-border bg-surface-raised p-3"
    >
      <h2 className="type-label text-foreground-muted">WebMCP</h2>
      <div className="mt-2 flex flex-col gap-3">
        <SettingsToggle
          checked={allowWebMcpInSafeMode === true}
          description={DESCRIPTION}
          disabled={allowWebMcpInSafeMode === undefined || saving}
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
                onClick={() => {
                  void loadSettings();
                }}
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
