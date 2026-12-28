import { createHmac, randomBytes } from 'node:crypto';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { privateFile } from './auth/state';

const localKeyNames = [
  'ANTHROPIC_USER_PROFILE_HASH_KEY',
  'BYOK_ENCRYPTION_KEY',
  'CALLBACK_TOKEN_SECRET',
  'CREDIT_CATEGORIES_ENCRYPTION_KEY_V2',
  'CRON_SECRET',
  'INTERNAL_API_SECRET',
  'NEXTAUTH_SECRET',
  'USER_DELETION_AUDIT_HMAC_KEY',
  'USER_DELETION_ENCRYPTION_KEY',
];

export function bootstrapLocalEnv(repoRoot: string, readSeed: () => Buffer): boolean {
  const envPath = resolve(repoRoot, '.env.local');
  if (lstatSync(envPath, { throwIfNoEntry: false })) return false;

  const example = readFileSync(resolve(repoRoot, '.env.local.example'), 'utf8');
  const seed = readSeed();
  let content = example;
  for (const name of localKeyNames) {
    const placeholder = new RegExp(`^${name}=$`, 'm');
    if (!placeholder.test(content))
      throw new Error(`Expected an empty ${name} in .env.local.example`);
    const value = createHmac('sha256', seed).update(name).digest('base64');
    content = content.replace(placeholder, `${name}=${value}`);
  }

  writeFileSync(envPath, content, { flag: 'wx', mode: 0o600 });
  return true;
}

function main(): void {
  const created = bootstrapLocalEnv(resolve(import.meta.dirname, '../..'), () => {
    const seedFile = privateFile('setup-env.seed', () => randomBytes(32).toString('hex'));
    return Buffer.from(readFileSync(seedFile, 'utf8'), 'hex');
  });
  if (created) {
    console.log(
      'Wrote .env.local with local-only defaults. Run pnpm test:db, then pnpm dev:start.'
    );
  } else if (process.argv.includes('--ci')) {
    throw new Error('.env.local already exists; refusing to overwrite it in --ci mode.');
  } else {
    console.log('.env.local already exists; left it unchanged.');
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.dirname, 'setup-env.ts')) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
