import type { defineBackground as WxtDefineBackground } from 'wxt/utils/define-background';

declare global {
  interface ImportMetaEnv {
    // WXT build-time globals so tsc works before wxt prepare generates .wxt/types.
    readonly BROWSER?: string;
    readonly CHROME?: boolean;
    readonly COMMAND?: 'build' | 'serve';
    readonly DEV?: boolean;
    readonly EDGE?: boolean;
    readonly ENTRYPOINT?: string;
    readonly FIREFOX?: boolean;
    readonly MANIFEST_VERSION?: 2 | 3;
    readonly MODE?: string;
    readonly OPERA?: boolean;
    readonly SAFARI?: boolean;
    readonly VITE_CLOUD_AGENT_WS_URL?: string;
    readonly VITE_EXTENSION_LOCAL_E2E?: string;
    readonly VITE_KILO_API_BASE_URL?: string;
    readonly VITE_KILO_GATEWAY_URL?: string;
    readonly VITE_POSTHOG_API_KEY?: string;
    readonly VITE_UTS_ISSUER?: string;
    readonly VITE_SESSION_INGEST_WS_URL?: string;
  }

  interface ImportMeta {
    readonly env: ImportMetaEnv;
  }

  const defineBackground: typeof WxtDefineBackground;

  // E2E-only capture-path counters read by the background-tab screenshot spec.
  var __kiloE2eScreenshotPaths: { forced: number; plain: number } | undefined;
}
