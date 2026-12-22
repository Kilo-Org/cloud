import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { INLINED_MIGRATIONS_PATH, MIGRATIONS_DIR } from './migration-paths';

/**
 * Fails when the checked-in migrations do not match the schema.
 *
 * The SQL is generated from `schema.ts` and then inlined into the bundle, so
 * three things have to agree: the schema, the SQL under `migrations/`, and
 * `src/plugins/store/migrations.ts`. Nothing at run time notices when they do
 * not — the store simply applies migrations that no longer describe the
 * columns the queries select, and the first symptom is a broken read on a
 * device.
 *
 * So this regenerates them and asks git whether anything moved. It is the
 * price of inlining, and it is why inlining is allowed.
 */

export const watchedMigrationPaths: readonly string[] = [MIGRATIONS_DIR, INLINED_MIGRATIONS_PATH];

export const checkMigrations = (
  root: string,
  regenerate: () => void = () => {
    execFileSync('pnpm', ['migrations'], { cwd: root, stdio: 'inherit' });
  }
): { readonly ok: boolean; readonly message: string } => {
  const git = (...args: readonly string[]): string =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8' });

  /* A dirty tree before the run would be reported as drift afterwards, which
     would be a lie about what caused it. */
  const dirtyBefore = git('status', '--porcelain', '--', ...watchedMigrationPaths).trim();
  if (dirtyBefore !== '') {
    return {
      ok: false,
      message: `the migrations are already modified, so drift cannot be told from your own edits:\n${dirtyBefore}\n`,
    };
  }

  regenerate();

  const drift = git('status', '--porcelain', '--', ...watchedMigrationPaths).trim();
  if (drift === '') {
    return { ok: true, message: 'the migrations match the schema\n' };
  }

  /* What it generated is left where it is: on a real drift that is the answer,
     and the message says how to throw it away when it is not. */
  return {
    ok: false,
    message:
      `the migrations do not match the schema. Run \`pnpm migrations\` and commit what it writes,\n` +
      `or \`git checkout -- ${watchedMigrationPaths.join(' ')}\` and clean up \`${MIGRATIONS_DIR}/\` to undo this run:\n${drift}\n\n` +
      git('diff', '--', ...watchedMigrationPaths),
  };
};

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = checkMigrations(join(import.meta.dirname, '..'));
  process.stdout.write(result.message);
  process.exit(result.ok ? 0 : 1);
}
