import { defineConfig } from 'wxt';
import tailwindcss from '@tailwindcss/vite';

import { buildOutputRoot } from './scripts/build-output-root';
import { sbomModulesPlugin } from './scripts/sbom-modules-plugin';

const posthogApiKey = process.env['VITE_POSTHOG_API_KEY'];
if (posthogApiKey === undefined || posthogApiKey.trim().length === 0) {
  console.warn(
    'VITE_POSTHOG_API_KEY is not set; extension analytics will be disabled in this build.'
  );
}

// See https://wxt.dev/api/config.html
export default defineConfig({
  manifest: ({ browser }) => ({
    // A fixed test key keeps the local-E2E extension id (and its callback) stable across runs.
    ...(browser === 'chrome' && process.env['VITE_EXTENSION_E2E_KEY'] !== undefined
      ? { key: process.env['VITE_EXTENSION_E2E_KEY'] }
      : {}),
    action: {
      default_title: 'Kilo',
    },
    browser_specific_settings: {
      gecko: {
        data_collection_permissions: {
          optional: ['technicalAndInteraction'],
          required: ['personallyIdentifyingInfo'],
        },
        // A separate dev id keeps `wxt -b firefox` off the store identity and its callback family.
        id:
          process.env['NODE_ENV'] === 'development'
            ? 'browser-agent-dev@kilo.ai'
            : 'browser-agent@kilo.ai',
      },
    },
    commands: {
      'stop-all-local-agents': {
        // Chrome refuses to start the background worker when a command has no description.
        description: 'Stop all local agents',
        suggested_key: { default: 'Alt+Shift+K' },
      },
    },
    // Restrict image loads to bundled assets and screenshots while keeping cross-origin GETs out of extension pages.
    // Firefox's MV3 default also carries `upgrade-insecure-requests`, which turns the local agent hub's
    // ws://127.0.0.1 socket into wss:// and the handshake never starts; Chrome's default has no such directive.
    content_security_policy: {
      extension_pages: "script-src 'self'; object-src 'self'; img-src 'self' data:;",
    },
    description: 'Side-panel AI chat agent. Use open-weight or frontier models.',
    host_permissions: [
      '<all_urls>',
      'file:///*',
      'https://app.kilo.ai/*',
      'http://127.0.0.1/*',
      'http://localhost/*',
    ],
    name: 'Kilo Code',
    // Optional permissions never disable installs; Chrome prompts when the switch turns on.
    // `downloads` is optional on purpose: a required permission that adds a warning disables the extension for every existing user until they accept it.
    optional_permissions: ['downloads', 'nativeMessaging', 'webNavigation'],
    permissions:
      browser === 'firefox'
        ? ['alarms', 'contextMenus', 'identity', 'scripting', 'storage', 'tabGroups', 'tabs']
        : ['alarms', 'contextMenus', 'debugger', 'identity', 'scripting', 'storage', 'tabGroups'],
  }),
  modules: ['@wxt-dev/module-react'],
  outDir: buildOutputRoot(process.argv),
  vite: () => ({
    plugins: [tailwindcss(), sbomModulesPlugin()],
  }),
  zip: {
    // WXT 0.21 appends the mode suffix to both templates; keep the release and
    // E2E archive names stable across modes, as WXT 0.20 produced them.
    artifactTemplate: '{{name}}-{{packageVersion}}-{{browser}}.zip',
    /*
     * WXT includes only files matching includeSources and then removes its
     * default exclusions plus excludeSources. WXT 0.21 changed this from an OR
     * with excludeSources, where a catch-all excludeSources made includeSources
     * an allowlist; under the new semantics a catch-all would exclude each
     * included file too. The list is exactly what a filtered install plus
     * build:firefox reads; see SOURCE_BUILD.md. Add a package here when the
     * build starts reading it.
     */
    includeSources: [
      // Tailwind v4 skips gitignored paths when it scans for class names.
      '.gitignore',
      '.nvmrc',
      'SOURCE_BUILD.md',
      'package.json',
      'patches/**',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      'scripts/check-pnpm.mjs',
      // A filtered pnpm install still reads every workspace manifest.
      'apps/*/package.json',
      'packages/*/package.json',
      'services/**/package.json',
      'apps/extension/.gitignore',
      'apps/extension/.oxlintrc.json',
      'apps/extension/AGENTS.md',
      'apps/extension/SOURCE_CODE_REVIEW.md',
      'apps/extension/playwright.config.ts',
      'apps/extension/tsconfig.json',
      'apps/extension/vitest.config.ts',
      'apps/extension/vitest.setup.ts',
      'apps/extension/wxt.config.ts',
      'apps/extension/entrypoints/**',
      'apps/extension/public/**',
      'apps/extension/scripts/**',
      'apps/extension/src/**',
      'apps/extension/tests/**',
      'packages/app-shared/src/**',
      'packages/cloud-agent-sdk/src/**',
      'packages/session-ingest-contracts/src/**',
      'packages/sts-contracts/src/assertion-keys.ts',
      'packages/sts-contracts/src/service-names.ts',
      'packages/uts-contracts/src/**',
    ],
    sourcesRoot: '../..',
    sourcesTemplate: '{{name}}-{{packageVersion}}-sources.zip',
  },
});
