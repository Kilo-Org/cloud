export const POSTGRES_VERSION: string;
export const POSTGRES_SERVER_VERSION_NUM: number;
export const POSTGRES_ARCHIVE_URL: string;
export const POSTGRES_ARCHIVE_INTEGRITY: string;
export const PRIVATE_POSTGRES_PORT: number;
export const PRIVATE_POSTGRES_MAX_CONNECTIONS: number;
export const PRIVATE_POSTGRES_USER: string;
export const NATIVE_LINKS: readonly { link: string; target: string }[];

export type PrivatePostgresTimings = {
  fetchMs: number;
  extractMs: number;
  initdbMs: number;
  startMs: number;
  readinessMs: number;
  preflightMs: number;
};

export type PrivatePostgresSession = {
  dir: string;
  dataDir: string;
  port: number;
  user: string;
  password: string;
  binDir: string;
  libDir: string;
  logPath: string;
  binaryEnv: Record<string, string | undefined>;
  timings: PrivatePostgresTimings;
  stop(): Promise<void>;
};

export function verifyArchiveIntegrity(archive: Uint8Array, expectedIntegrity?: string): string;

export function extractNativePayload(
  archive: Uint8Array,
  rootDir: string
): { nativeRoot: string; extracted: number };

export function preflightPrivatePostgres(options: {
  port: number;
  user?: string;
  password: string;
  rootDir?: string;
  dataDir?: string;
  expectedVersionNum?: number;
  expectedMaxConnections?: number;
}): Promise<void>;

export function stopPrivatePostgres(session: PrivatePostgresSession): Promise<void>;

export function startPrivatePostgres(options?: {
  port?: number;
  rootBase?: string;
  log?: (line: string) => void;
}): Promise<PrivatePostgresSession>;
