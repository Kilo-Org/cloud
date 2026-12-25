// The implementation lives in a plain ESM module so `scripts/dev.sh` can load
// it with plain `node` without relying on TypeScript execution support.
export { LOCAL_APP_ENV_FILE_NAMES, readLocalAppEnvValue } from './dev-app-env.mjs';
export type { ReadLocalAppEnvValueOptions } from './dev-app-env.mjs';
