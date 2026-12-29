import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import pg from 'pg';
import { createLocalOidcToken } from './local-blob-server';

export type LocalCommandResult = {
  code: number;
  stdout: string;
  stderr: string;
};

export type LocalEnvironmentOptions = {
  repoRoot: string;
  sha: string;
  runTag?: string;
  evidenceDir?: string;
  image?: string;
  log?: (message: string) => void;
};

export type LocalEnvironmentState = {
  runTag: string;
  runDir: string;
  evidenceDir: string;
  image: string;
  names: { postgres: string; blob: string; web: string; volume: string };
  ports: { postgres: number; web: number; blob: number };
  storeId: string;
  oidcToken: string;
  secrets: {
    postgresSuperuser: string;
    factoryOwner: string;
    factoryRuntime: string;
    nextAuth: string;
    cron: string;
  };
  urls: {
    baseUrl: string;
    blobUrl: string;
    postgresHostUrl: string;
    cloudHostUrl: string;
    factoryOwnerHostUrl: string;
    factoryRuntimeHostUrl: string;
    cloudContainerUrl: string;
    factoryOwnerContainerUrl: string;
    factoryRuntimeContainerUrl: string;
  };
  migrations: {
    cloudCount: number;
    factoryCount: number;
    cloudReplayCount: number;
    factoryReplayCount: number;
  };
};

export type WebEnvOverrides = {
  set?: Record<string, string>;
  remove?: string[];
};

export type LocalCleanupResult = {
  removedContainers: string[];
  removedVolume: string | null;
  remainingContainers: string[];
  remainingVolume: string | null;
  runDirRemoved: boolean;
  evidenceDirPreserved: boolean;
  errors: string[];
};

export function buildCloudMigrationEnv(
  baseEnv: NodeJS.ProcessEnv,
  cloudHostUrl: string
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    POSTGRES_URL: cloudHostUrl,
    USE_PRODUCTION_DB: 'false',
    NODE_ENV: 'development',
  };
  delete env.POSTGRES_URL_PRODUCTION;
  return env;
}

export function runLocalCommand(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string } = {}
): Promise<LocalCommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', chunk => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', chunk => {
      stderr += String(chunk);
    });
    child.on('error', reject);
    child.on('close', code => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
    if (options.input !== undefined) child.stdin?.end(options.input);
    else child.stdin?.end();
  });
}

async function requireCommand(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; allowFailure?: boolean; input?: string } = {}
): Promise<LocalCommandResult> {
  const result = await runLocalCommand(command, args, options);
  if (result.code !== 0 && !options.allowFailure) {
    const tail = `${result.stderr}\n${result.stdout}`.trim().slice(-1200);
    throw new Error(`${command} ${args.slice(0, 2).join(' ')} failed (${result.code}): ${tail}`);
  }
  return result;
}

function parseEnvFile(filePath: string): Record<string, string> {
  const values: Record<string, string> = {};
  if (!existsSync(filePath)) return values;
  for (const rawLine of readFileSync(filePath, 'utf8').split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const separator = line.indexOf('=');
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    let value = line.slice(separator + 1).trim();
    if (
      (value.startsWith("'") && value.endsWith("'")) ||
      (value.startsWith('"') && value.endsWith('"'))
    ) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

function pickFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Unable to allocate a loopback port')));
        return;
      }
      const { port } = address;
      server.close(error => (error ? reject(error) : resolve(port)));
    });
  });
}

async function waitFor(
  check: () => Promise<boolean>,
  timeoutMs: number,
  intervalMs: number,
  label: string
): Promise<void> {
  const startedAt = Date.now();
  let lastError: unknown = null;
  while (Date.now() - startedAt < timeoutMs) {
    try {
      if (await check()) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error(
    `Timed out waiting for ${label}${lastError instanceof Error ? `: ${lastError.message}` : ''}`
  );
}

async function withPgClient<T>(
  connectionString: string,
  operation: (client: pg.Client) => Promise<T>
): Promise<T> {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 5000 });
  await client.connect();
  try {
    return await operation(client);
  } finally {
    await client.end();
  }
}

function redactSecrets(text: string, secrets: string[]): string {
  let output = text;
  for (const secret of secrets) {
    if (!secret) continue;
    output = output.split(secret).join('[redacted]');
  }
  return output;
}

export class LocalEnvironment {
  readonly options: LocalEnvironmentOptions;
  readonly state: LocalEnvironmentState;
  private readonly log: (message: string) => void;
  private readonly baseEnv: Record<string, string>;
  private webEnvFile: string;
  private blobUsesHostMounts = false;
  private readonly imageProvided: boolean;

  constructor(options: LocalEnvironmentOptions) {
    this.options = options;
    this.log = options.log ?? (() => undefined);
    const runTag =
      options.runTag ??
      `${options.sha.slice(0, 7)}-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
    const runDir = path.join('/tmp', `kfactory-m0-local-${runTag}`);
    const evidenceDir = options.evidenceDir ?? path.join('/tmp', `kfactory-m0-evidence-${runTag}`);
    const names = {
      postgres: `kf-m0-${runTag}-pg`,
      blob: `kf-m0-${runTag}-blob`,
      web: `kf-m0-${runTag}-web`,
      volume: `kf-m0-${runTag}-pgdata`,
    };
    const postgresSuperuser = `pg_${randomBytes(12).toString('hex')}`;
    const factoryOwner = `fo_${randomBytes(12).toString('hex')}`;
    const factoryRuntime = `fr_${randomBytes(12).toString('hex')}`;
    const ports = { postgres: 0, web: 0, blob: 0 };
    const storeId = `store_local_m0_${runTag.replace(/[^a-z0-9]/gi, '').toLowerCase()}`;
    const oidcToken = createLocalOidcToken();
    const configuredImage =
      options.image?.trim() || process.env.KFACTORY_M0_LOCAL_IMAGE?.trim() || '';
    const image = configuredImage || `kfactory-local:${options.sha}`;
    this.imageProvided = configuredImage.length > 0;
    const nextAuth = randomBytes(32).toString('hex');
    const cron = randomBytes(16).toString('hex');
    const state: LocalEnvironmentState = {
      runTag,
      runDir,
      evidenceDir,
      image,
      names,
      ports,
      storeId,
      oidcToken,
      secrets: {
        postgresSuperuser,
        factoryOwner,
        factoryRuntime,
        nextAuth,
        cron,
      },
      urls: {
        baseUrl: '',
        blobUrl: '',
        postgresHostUrl: '',
        cloudHostUrl: '',
        factoryOwnerHostUrl: '',
        factoryRuntimeHostUrl: '',
        cloudContainerUrl: `postgres://postgres:${postgresSuperuser}@127.0.0.1:5432/cloud`,
        factoryOwnerContainerUrl: `postgres://factory_owner:${factoryOwner}@127.0.0.1:5432/factory`,
        factoryRuntimeContainerUrl: `postgres://factory_app:${factoryRuntime}@127.0.0.1:5432/factory`,
      },
      migrations: { cloudCount: 0, factoryCount: 0, cloudReplayCount: 0, factoryReplayCount: 0 },
    };
    this.state = state;
    this.webEnvFile = path.join(runDir, 'env', 'web.env');
    const testEnv = parseEnvFile(path.join(options.repoRoot, 'apps/web/.env.test'));
    delete testEnv.POSTGRES_URL_PRODUCTION;
    const randomKey = randomBytes(32).toString('base64');
    this.baseEnv = {
      ...testEnv,
      NODE_ENV: 'development',
      USE_PRODUCTION_DB: 'false',
      DEBUG_SHOW_DEV_UI: 'true',
      VERCEL: '',
      VERCEL_ENV: '',
      VERCEL_TARGET_ENV: '',
      IS_IN_AUTOMATED_TEST: '',
      NEXTAUTH_SECRET: nextAuth,
      CRON_SECRET: cron,
      USER_DELETION_AUDIT_HMAC_KEY: randomKey,
      USER_DELETION_ENCRYPTION_KEY: randomKey,
      LOCAL_EMAIL_OUTBOX_IN_AUTOMATED_TEST: '1',
      LOCAL_EMAIL_OPEN_BROWSER: 'false',
      NEXT_TELEMETRY_DISABLED: '1',
      NODE_OPTIONS: '--max-old-space-size=5120',
      FACTORY_BLOB_STORE_ID: storeId,
      VERCEL_OIDC_TOKEN: oidcToken,
      VERCEL_BLOB_RETRIES: '0',
    };
    delete this.baseEnv.FACTORY_MIGRATION_DATABASE_URL;
  }

  private redact(text: string): string {
    return redactSecrets(text, [
      this.state.oidcToken,
      this.state.secrets.postgresSuperuser,
      this.state.secrets.factoryOwner,
      this.state.secrets.factoryRuntime,
      this.state.secrets.nextAuth,
      this.state.secrets.cron,
    ]);
  }

  private buildWebEnv(overrides?: WebEnvOverrides): Record<string, string> {
    const env: Record<string, string> = {
      ...this.baseEnv,
      APP_URL_OVERRIDE: this.state.urls.baseUrl,
      NEXTAUTH_URL: this.state.urls.baseUrl,
      WEB_APP_URL: this.state.urls.baseUrl,
      PORT: String(this.state.ports.web),
      POSTGRES_URL: this.state.urls.cloudContainerUrl,
      FACTORY_DATABASE_URL: this.state.urls.factoryRuntimeContainerUrl,
      VERCEL_BLOB_API_URL: this.state.urls.blobUrl,
    };
    for (const name of overrides?.remove ?? []) delete env[name];
    for (const [name, value] of Object.entries(overrides?.set ?? {})) env[name] = value;
    return env;
  }

  private writeWebEnv(overrides?: WebEnvOverrides): string {
    const env = this.buildWebEnv(overrides);
    mkdirSync(path.dirname(this.webEnvFile), { recursive: true });
    const lines = Object.entries(env).map(([key, value]) => `${key}=${value.replace(/\n/g, '')}`);
    writeFileSync(this.webEnvFile, `${lines.join('\n')}\n`);
    return this.webEnvFile;
  }

  private async docker(args: string[]): Promise<LocalCommandResult> {
    return requireCommand('docker', args);
  }

  private async removeContainer(name: string): Promise<boolean> {
    const result = await runLocalCommand('docker', ['rm', '-f', name]);
    if (result.code === 0) return true;
    const output = `${result.stderr}\n${result.stdout}`;
    if (/no such container/i.test(output)) return false;
    throw new Error(`docker rm -f ${name} failed (${result.code}): ${output.trim().slice(-500)}`);
  }

  private async waitForWeb(timeoutMs = 120_000): Promise<void> {
    await waitFor(
      async () => {
        const response = await fetch(`${this.state.urls.baseUrl}/api/auth/providers`, {
          signal: AbortSignal.timeout(3000),
        });
        return response.status === 200;
      },
      timeoutMs,
      750,
      'Next.js application readiness'
    );
  }

  private async waitForBlob(timeoutMs = 30_000): Promise<void> {
    await waitFor(
      async () => {
        const response = await fetch(`${this.state.urls.blobUrl}/__control/stats`, {
          signal: AbortSignal.timeout(2000),
        });
        return response.status === 200;
      },
      timeoutMs,
      250,
      'local Blob substitute readiness'
    );
  }

  private async startPostgres(): Promise<void> {
    const { names, ports, urls, secrets } = this.state;
    await this.docker(['volume', 'create', names.volume]);
    this.log('starting isolated Cloud/Factory PostgreSQL container');
    await this.docker([
      'run',
      '-d',
      '--name',
      names.postgres,
      '--memory=512m',
      '-p',
      `127.0.0.1:${ports.postgres}:5432`,
      '-p',
      `127.0.0.1:${ports.web}:${ports.web}`,
      '-p',
      `127.0.0.1:${ports.blob}:${ports.blob}`,
      '-v',
      `${names.volume}:/var/lib/postgresql`,
      '-e',
      'POSTGRES_USER=postgres',
      '-e',
      `POSTGRES_PASSWORD=${secrets.postgresSuperuser}`,
      '-e',
      'POSTGRES_DB=postgres',
      'pgvector/pgvector:pg18',
    ]);
    await waitFor(
      async () => {
        const result = await runLocalCommand('docker', [
          'exec',
          names.postgres,
          'pg_isready',
          '-U',
          'postgres',
        ]);
        return result.code === 0;
      },
      60_000,
      500,
      'PostgreSQL readiness'
    );
    const admin = await withPgClient(urls.postgresHostUrl, async client => {
      await client.query("CREATE ROLE factory_owner LOGIN PASSWORD '" + secrets.factoryOwner + "'");
      await client.query("CREATE ROLE factory_app LOGIN PASSWORD '" + secrets.factoryRuntime + "'");
      await client.query('CREATE DATABASE cloud OWNER postgres');
      await client.query('CREATE DATABASE factory OWNER factory_owner');
      return true;
    });
    if (!admin) throw new Error('PostgreSQL provisioning failed');
  }

  private async countMigrations(
    connectionString: string,
    schema: 'drizzle' | 'factory_migrations'
  ): Promise<number> {
    return withPgClient(connectionString, async client => {
      const result = await client.query<{ count: string }>(
        `select count(*)::text as count from ${schema}.__drizzle_migrations`
      );
      return Number(result.rows[0]?.count ?? '0');
    });
  }

  private async applyCloudMigrations(): Promise<void> {
    const env = buildCloudMigrationEnv(process.env, this.state.urls.cloudHostUrl);
    this.log('applying Cloud PostgreSQL migrations from scratch');
    await requireCommand('pnpm', ['--filter', '@kilocode/db', 'exec', 'drizzle-kit', 'migrate'], {
      cwd: this.options.repoRoot,
      env,
    });
    const first = await this.countMigrations(this.state.urls.cloudHostUrl, 'drizzle');
    await requireCommand('pnpm', ['--filter', '@kilocode/db', 'exec', 'drizzle-kit', 'migrate'], {
      cwd: this.options.repoRoot,
      env,
    });
    const replay = await this.countMigrations(this.state.urls.cloudHostUrl, 'drizzle');
    this.state.migrations.cloudCount = first;
    this.state.migrations.cloudReplayCount = replay;
  }

  private async applyFactoryMigrations(): Promise<void> {
    const env = {
      ...process.env,
      FACTORY_MIGRATION_DATABASE_URL: this.state.urls.factoryOwnerHostUrl,
      NODE_ENV: 'development' as const,
    };
    this.log('applying Factory PostgreSQL migrations from scratch');
    await requireCommand('pnpm', ['--filter', 'web', 'kfactory:migrate', '--apply'], {
      cwd: this.options.repoRoot,
      env,
    });
    const first = await this.countMigrations(
      this.state.urls.factoryOwnerHostUrl,
      'factory_migrations'
    );
    await requireCommand('pnpm', ['--filter', 'web', 'kfactory:migrate', '--apply'], {
      cwd: this.options.repoRoot,
      env,
    });
    const replayCount = await this.countMigrations(
      this.state.urls.factoryOwnerHostUrl,
      'factory_migrations'
    );
    this.state.migrations.factoryCount = first;
    this.state.migrations.factoryReplayCount = replayCount;
  }

  private async applyRuntimeGrants(): Promise<void> {
    const operations = path.join(this.options.repoRoot, 'docs/kfactory-operations.md');
    const markdown = readFileSync(operations, 'utf8');
    const blocks = [...markdown.matchAll(/```sql\n([\s\S]*?)```/g)].map(match => match[1] ?? '');
    const grants = blocks.find(block => block.includes('factory.erase_owner_data(text)'));
    if (!grants)
      throw new Error(
        'Unable to find the Factory runtime grants block in docs/kfactory-operations.md'
      );
    await withPgClient(this.state.urls.factoryOwnerHostUrl, async client => {
      await client.query(grants);
    });
    this.log('applied restricted factory_app runtime grants from the operations runbook');
  }

  private async ensureImage(): Promise<void> {
    if (this.imageProvided) return;
    const existing = await runLocalCommand('docker', ['image', 'inspect', this.state.image]);
    if (existing.code === 0) return;
    const contextDir = path.join(this.state.runDir, 'build-context');
    mkdirSync(contextDir, { recursive: true, mode: 0o700 });
    this.log(`building local application image ${this.state.image} from ${this.options.sha}`);
    const archive = await runLocalCommand(
      'bash',
      [
        '-o',
        'pipefail',
        '-c',
        'git archive "$1" | tar -x -C "$2"',
        'bash',
        this.options.sha,
        contextDir,
      ],
      { cwd: this.options.repoRoot }
    );
    if (archive.code !== 0)
      throw new Error('git archive failed while preparing the local image context');
    const dockerfile = path.join(
      this.options.repoRoot,
      'apps/web/tests/kfactory-m0-smoke/local/Dockerfile'
    );
    await requireCommand(
      'docker',
      ['build', '-t', this.state.image, '-f', dockerfile, contextDir],
      {
        cwd: this.options.repoRoot,
      }
    );
  }

  private async ensureBlobToolingInImage(): Promise<void> {
    const result = await runLocalCommand('docker', [
      'run',
      '--rm',
      this.state.image,
      'test',
      '-f',
      '/app/apps/web/src/scripts/kfactory-local-blob.ts',
    ]);
    this.blobUsesHostMounts = result.code !== 0;
  }

  private async startBlob(): Promise<void> {
    const { names, ports, urls, storeId, oidcToken, runDir } = this.state;
    const blobDataDir = path.join(runDir, 'blob-data');
    mkdirSync(blobDataDir, { recursive: true });
    const args = [
      'run',
      '-d',
      '--name',
      names.blob,
      '--network',
      `container:${names.postgres}`,
      '--memory=128m',
      '-v',
      `${blobDataDir}:/data`,
    ];
    if (this.blobUsesHostMounts) {
      args.push(
        '-v',
        `${path.join(this.options.repoRoot, 'apps/web/src/lib/kfactory/m0-smoke/local')}:/app/apps/web/src/lib/kfactory/m0-smoke/local:ro`,
        '-v',
        `${path.join(this.options.repoRoot, 'apps/web/src/scripts')}:/app/apps/web/src/scripts:ro`
      );
    }
    args.push(
      '-e',
      `KFACTORY_LOCAL_BLOB_PORT=${ports.blob}`,
      '-e',
      `KFACTORY_LOCAL_BLOB_STORE_ID=${storeId}`,
      '-e',
      `KFACTORY_LOCAL_BLOB_TOKEN=${oidcToken}`,
      '-e',
      'KFACTORY_LOCAL_BLOB_DATA_DIR=/data',
      '-e',
      `KFACTORY_LOCAL_BLOB_PUBLIC_URL=${urls.blobUrl}`,
      this.state.image,
      'bash',
      '-lc',
      'cd /app && pnpm --filter web exec tsx src/scripts/kfactory-local-blob.ts'
    );
    this.log('starting local Blob-compatible storage substitute');
    await this.docker(args);
    await this.waitForBlob();
  }

  private async startWeb(overrides?: WebEnvOverrides): Promise<void> {
    const envFile = this.writeWebEnv(overrides);
    this.log('starting local Next.js application container');
    await this.docker([
      'run',
      '-d',
      '--name',
      this.state.names.web,
      '--network',
      `container:${this.state.names.postgres}`,
      '--memory=6400m',
      '--env-file',
      envFile,
      this.state.image,
      'bash',
      '-lc',
      `cd /app && pnpm --filter web run copy:swagger-ui-assets && cd apps/web && pnpm exec next dev -p ${this.state.ports.web} -H 0.0.0.0`,
    ]);
    await this.waitForWeb();
  }

  async start(): Promise<void> {
    mkdirSync(path.join(this.state.runDir, 'env'), { recursive: true });
    mkdirSync(path.join(this.state.evidenceDir, 'logs'), { recursive: true });
    mkdirSync(path.join(this.state.evidenceDir, 'screenshots'), { recursive: true });
    const ports = new Set<number>();
    const pick = async (): Promise<number> => {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const port = await pickFreePort();
        if (!ports.has(port)) {
          ports.add(port);
          return port;
        }
      }
      throw new Error('Unable to allocate three distinct local ports');
    };
    this.state.ports.postgres = await pick();
    this.state.ports.web = await pick();
    this.state.ports.blob = await pick();
    const pgHost = `postgres://postgres:${this.state.secrets.postgresSuperuser}@127.0.0.1:${this.state.ports.postgres}`;
    this.state.urls = {
      ...this.state.urls,
      baseUrl: `http://127.0.0.1:${this.state.ports.web}`,
      blobUrl: `http://127.0.0.1:${this.state.ports.blob}`,
      postgresHostUrl: `${pgHost}/postgres`,
      cloudHostUrl: `${pgHost}/cloud`,
      factoryOwnerHostUrl: `postgres://factory_owner:${this.state.secrets.factoryOwner}@127.0.0.1:${this.state.ports.postgres}/factory`,
      factoryRuntimeHostUrl: `postgres://factory_app:${this.state.secrets.factoryRuntime}@127.0.0.1:${this.state.ports.postgres}/factory`,
    };
    this.log(
      `isolated local run ${this.state.runTag} on API :${this.state.ports.web}, Blob :${this.state.ports.blob}, PostgreSQL :${this.state.ports.postgres}`
    );
    await this.ensureImage();
    await this.ensureBlobToolingInImage();
    await this.startPostgres();
    await this.applyCloudMigrations();
    await this.applyFactoryMigrations();
    await this.applyRuntimeGrants();
    await this.startBlob();
    await this.startWeb();
  }

  async restartWeb(overrides?: WebEnvOverrides): Promise<void> {
    await this.removeContainer(this.state.names.web);
    await this.startWeb(overrides);
  }

  async restartStorage(): Promise<void> {
    await this.removeContainer(this.state.names.blob);
    await this.startBlob();
  }

  async blobStats<T = unknown>(): Promise<T> {
    const response = await fetch(`${this.state.urls.blobUrl}/__control/stats`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`Blob stats failed with ${response.status}`);
    return (await response.json()) as T;
  }

  async blobFault(fault: {
    operation?: 'put' | 'get' | 'delete' | 'any';
    status?: number;
    code?: string;
    error?: string;
    remaining?: number | null;
    match?: string | null;
  }): Promise<void> {
    const response = await fetch(`${this.state.urls.blobUrl}/__control/fault`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'any', ...fault }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`Blob fault injection failed with ${response.status}`);
  }

  async clearBlobFaults(): Promise<void> {
    const response = await fetch(`${this.state.urls.blobUrl}/__control/clear-faults`, {
      method: 'POST',
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`Blob fault reset failed with ${response.status}`);
  }

  async webState(): Promise<string> {
    const result = await runLocalCommand('docker', [
      'inspect',
      '--format',
      '{{.State.Status}} oom={{.State.OOMKilled}} exit={{.State.ExitCode}}',
      this.state.names.web,
    ]);
    return result.code === 0 ? result.stdout.trim() : 'container unavailable';
  }

  async webLogs(tail = 120): Promise<string> {
    const result = await runLocalCommand('docker', [
      'logs',
      '--tail',
      String(tail),
      this.state.names.web,
    ]);
    return this.redact(`${result.stdout}\n${result.stderr}`);
  }

  async blobLogs(tail = 80): Promise<string> {
    const result = await runLocalCommand('docker', [
      'logs',
      '--tail',
      String(tail),
      this.state.names.blob,
    ]);
    return this.redact(`${result.stdout}\n${result.stderr}`);
  }

  async postgresQuery<T extends pg.QueryResultRow = pg.QueryResultRow>(
    which: 'cloud' | 'factoryOwner' | 'factoryRuntime',
    sql: string,
    params: unknown[] = []
  ): Promise<T[]> {
    const connectionString =
      which === 'cloud'
        ? this.state.urls.cloudHostUrl
        : which === 'factoryOwner'
          ? this.state.urls.factoryOwnerHostUrl
          : this.state.urls.factoryRuntimeHostUrl;
    return withPgClient(connectionString, async client => {
      const result = await client.query<T>(sql, params);
      return result.rows;
    });
  }

  async cleanup(): Promise<LocalCleanupResult> {
    const containerNames = [this.state.names.web, this.state.names.blob, this.state.names.postgres];
    const errors: string[] = [];
    const removedContainers: string[] = [];
    for (const name of containerNames) {
      try {
        if (await this.removeContainer(name)) removedContainers.push(name);
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    const volumeResult = await runLocalCommand('docker', [
      'volume',
      'rm',
      '-f',
      this.state.names.volume,
    ]);
    let removedVolume: string | null = null;
    if (volumeResult.code === 0) {
      removedVolume = this.state.names.volume;
    } else {
      const output = `${volumeResult.stderr}\n${volumeResult.stdout}`;
      if (!/no such volume/i.test(output)) {
        errors.push(
          `docker volume rm ${this.state.names.volume} failed (${volumeResult.code}): ${output.trim().slice(-500)}`
        );
      }
    }
    const remaining = await runLocalCommand('docker', ['ps', '-a', '--format', '{{.Names}}']);
    let remainingContainers = [...containerNames];
    if (remaining.code === 0) {
      const names = remaining.stdout
        .split('\n')
        .map(item => item.trim())
        .filter(Boolean);
      remainingContainers = containerNames.filter(name => names.includes(name));
    } else {
      errors.push(
        `docker ps -a failed (${remaining.code}): ${`${remaining.stderr}\n${remaining.stdout}`.trim().slice(-500)}`
      );
    }
    const volumeCheck = await runLocalCommand('docker', [
      'volume',
      'inspect',
      this.state.names.volume,
    ]);
    let remainingVolume: string | null = this.state.names.volume;
    if (volumeCheck.code === 0) {
      remainingVolume = this.state.names.volume;
    } else {
      const output = `${volumeCheck.stderr}\n${volumeCheck.stdout}`;
      if (/no such volume/i.test(output)) remainingVolume = null;
      else {
        errors.push(
          `docker volume inspect ${this.state.names.volume} failed (${volumeCheck.code}): ${output.trim().slice(-500)}`
        );
      }
    }
    rmSync(this.state.runDir, { recursive: true, force: true });
    const runDirRemoved = !existsSync(this.state.runDir);
    const evidenceDirPreserved = existsSync(this.state.evidenceDir);
    return {
      removedContainers,
      removedVolume,
      remainingContainers,
      remainingVolume,
      runDirRemoved,
      evidenceDirPreserved,
      errors,
    };
  }
}
