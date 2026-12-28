export const POSTGRES_VERSION: string;
export const POSTGRES_SERVER_VERSION_NUM: number;
export const POSTGRES_ARCHIVE_URL: string;
export const POSTGRES_ARCHIVE_INTEGRITY: string;
export const PRIVATE_POSTGRES_PORT: number;
export const PRIVATE_POSTGRES_MAX_CONNECTIONS: number;
export const PRIVATE_POSTGRES_USER: string;

export function fetchArchiveBytes(url: string): Promise<Buffer>;
export function archiveRedirectTarget(
  location: string | undefined,
  baseUrl: string,
  redirects: number
): URL;

export type PrivatePostgresTimings = {
  fetchMs: number;
  extractMs: number;
  initdbMs: number;
  startMs: number;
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

export type PrivatePostgresStopOptions = {
  termTimeoutMs?: number;
  quitTimeoutMs?: number;
  procRoot?: string;
};

export type PrivatePostgresOptions = {
  port?: number;
  rootBase?: string;
  log?: (line: string) => void;
  fetchArchive?: () => Promise<Uint8Array>;
  expectedIntegrity?: string;
  startTimeoutSeconds?: number;
};

export function stopPrivatePostgres(
  session: PrivatePostgresSession,
  options?: PrivatePostgresStopOptions
): Promise<void>;

export function startPrivatePostgres(
  options?: PrivatePostgresOptions
): Promise<PrivatePostgresSession>;
