import { resolve } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { z } from 'zod';

const portOffsetSchema = z.coerce.number().int().min(0).max(5000);
const LOCAL_HOST = 'localhost';

export function readLocalPortOffset(env: Record<string, string | undefined> = process.env): number {
  return portOffsetSchema.parse(env.KILO_PORT_OFFSET ?? 0);
}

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

export function localAuthOrigins(offset: number): LocalAuthOrigins {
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
  return {
    app: env.UTS_PG_APP_A_PASSWORD ?? 'uts-local-app',
    pat: env.UTS_PG_PAT_A_PASSWORD ?? 'uts-local-pat',
    reader: env.UTS_PG_READER_A_PASSWORD ?? 'uts-local-reader',
    import: env.UTS_PG_IMPORT_PASSWORD ?? 'uts-local-import',
  };
}

export const portOffset = readLocalPortOffset();
const origins = localAuthOrigins(portOffset);
export const authDir = localAuthDir();
export const stsOrigin = origins.stsOrigin;
export const managerOrigin = origins.managerOrigin;
export const utsOrigin = origins.utsOrigin;
export const feedOrigin = origins.feedOrigin;
export const identityDbPort = origins.identityDbPort;
