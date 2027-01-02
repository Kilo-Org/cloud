import { execFileSync } from 'node:child_process';
import pg from 'pg';

export type PsqlConnection = {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
};

export function runPsqlFile(
  conn: PsqlConnection,
  sqlFile: string,
  vars: Record<string, string> = {},
  env: Record<string, string> = {}
): string {
  const args = ['-X', '-v', 'ON_ERROR_STOP=1'];
  for (const [k, v] of Object.entries(vars)) {
    args.push('-v', `${k}=${v}`);
  }
  args.push('-f', sqlFile);
  return execFileSync('psql', args, {
    encoding: 'utf8',
    env: {
      ...process.env,
      PGHOST: conn.host,
      PGPORT: String(conn.port),
      PGDATABASE: conn.database,
      PGUSER: conn.user,
      PGPASSWORD: conn.password,
      ...env,
    },
  });
}

export async function withClient<T>(
  dbUrl: string,
  fn: (client: pg.Client) => Promise<T>
): Promise<T> {
  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

export async function ensureNonSuperPostgres(
  superHref: string,
  password: string,
  options: { grantSignalBackend?: boolean } = {}
): Promise<void> {
  await withClient(superHref, async superAdmin => {
    const { rows } = await superAdmin.query<{ superuser: boolean; exists: boolean }>(`
      SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') AS exists,
             COALESCE((SELECT rolsuper FROM pg_roles WHERE rolname = 'postgres'), false) AS superuser
    `);
    if (rows[0]?.superuser) {
      throw new Error(
        'Bootstrap URL must use a separate superuser (e.g. supabase_admin) so `postgres` is a non-superuser'
      );
    }
    if (!rows[0]?.exists) {
      await superAdmin.query(
        `CREATE ROLE postgres LOGIN NOSUPERUSER CREATEDB CREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`
      );
    } else {
      await superAdmin.query(
        `ALTER ROLE postgres LOGIN NOSUPERUSER CREATEDB CREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`
      );
    }
    if (options.grantSignalBackend) {
      await superAdmin.query('GRANT pg_signal_backend TO postgres');
    }
  });
}
