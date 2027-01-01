import { resolve } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { readLocalPortOffset } from '../port-offset';

export { readLocalPortOffset };

const LOCAL_HOST = 'localhost';

export function localServiceOrigin(port: number, offset: number): string {
  return `http://${LOCAL_HOST}:${port + offset}`;
}

export type LocalAuthOrigins = {
  stsOrigin: string;
  managerOrigin: string;
  utsOrigin: string;
  feedOrigin: string;
  identityDbPort: number;
};

export function localAuthOrigins(offset: number = readLocalPortOffset()): LocalAuthOrigins {
  return {
    stsOrigin: localServiceOrigin(8825, offset),
    managerOrigin: localServiceOrigin(8826, offset),
    utsOrigin: localServiceOrigin(8800, offset),
    feedOrigin: localServiceOrigin(8801, offset),
    identityDbPort: 55432 + offset,
  };
}

export function localAuthDir(env: Record<string, string | undefined> = process.env): string {
  const configured = env.KILO_DEV_AUTH_DIR;
  return configured !== undefined && configured !== ''
    ? resolve(configured)
    : fileURLToPath(new URL('../../../.wrangler/dev-auth/', import.meta.url));
}

export function identityDatabaseName(
  env: Record<string, string | undefined> = process.env
): string {
  const configured = env.UTS_PG_DATABASE;
  return configured !== undefined && configured !== '' ? configured : 'uts';
}

export type IdentityRolePasswords = {
  app: string;
  pat: string;
  reader: string;
  import: string;
};

export function identityRolePasswords(
  env: Record<string, string | undefined> = process.env
): IdentityRolePasswords {
  const configuredApp = env.UTS_PG_APP_A_PASSWORD;
  const configuredPat = env.UTS_PG_PAT_A_PASSWORD;
  const configuredReader = env.UTS_PG_READER_A_PASSWORD;
  const configuredImport = env.UTS_PG_IMPORT_PASSWORD;
  return {
    app: configuredApp !== undefined && configuredApp !== '' ? configuredApp : 'uts-local-app',
    pat: configuredPat !== undefined && configuredPat !== '' ? configuredPat : 'uts-local-pat',
    reader:
      configuredReader !== undefined && configuredReader !== ''
        ? configuredReader
        : 'uts-local-reader',
    import:
      configuredImport !== undefined && configuredImport !== ''
        ? configuredImport
        : 'uts-local-import',
  };
}

export const authDir = localAuthDir();
