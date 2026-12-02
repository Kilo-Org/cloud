import { kilocode_users } from '@kilocode/db/schema';
import { eq, or } from 'drizzle-orm';

import { assertLocalSeedDatabase, getSeedDb } from '../lib/db';
import { normalizeSeedEmail } from '../lib/email';
import {
  LOCAL_UTS_AUDIENCE,
  LOCAL_UTS_SCOPES,
  isLocalUtsScope,
  localUtsAccessToken,
  type LocalUtsScope,
} from '../lib/local-user-token';
import { isValidEmail } from '../lib/users';
import type { SeedResult } from '../index';

export const usage = '<email> [--scope=<scope>]';

/** The scope a local client most often needs from this command. */
export const DEFAULT_UTS_SCOPE: LocalUtsScope = 'session-ingest:sessions.write';

function printUsage(): void {
  console.log(`Usage: pnpm dev:seed app:api-token ${usage}`);
  console.log('');
  console.log('Mints one local UTS access token for a synthetic local user. The token is');
  console.log("issued by the worktree's local UTS stack for exactly one scope and the");
  console.log(`"${LOCAL_UTS_AUDIENCE}" audience; it is not a legacy Kilo API token.`);
  console.log('');
  console.log('The helper enrolls the synthetic account in the local identity store and');
  console.log('runs the real authorization-code flow. Use the token only against this');
  console.log('worktree local stack, and treat it as a secret.');
  console.log('');
  console.log('Matches either google_user_email exactly or normalized_email. The account');
  console.log('must be synthetic (example.com / example.test).');
  console.log('');
  console.log('Options:');
  console.log(`  --scope=<scope>           One of: ${LOCAL_UTS_SCOPES.join(', ')}`);
  console.log(`                            (default: ${DEFAULT_UTS_SCOPE})`);
  console.log('');
  console.log('Examples:');
  console.log('  pnpm dev:seed app:api-token ada@example.com');
  console.log('  pnpm -s dev:seed app:api-token ada@example.com --json | jq -r .token');
  console.log('  pnpm dev:seed app:api-token ada@example.com --scope=session-ingest:sessions.read');
}

export type ApiTokenOptions = { email: string; scope: LocalUtsScope };

export function parseApiTokenArgs(args: string[]): ApiTokenOptions {
  const email = args[0]?.trim();
  if (!email || email === '--help' || email === '-h') {
    printUsage();
    throw new Error('email is required');
  }
  if (!isValidEmail(email)) {
    throw new Error(`email is not a valid address: ${email}`);
  }

  let scope = DEFAULT_UTS_SCOPE;
  for (const arg of args.slice(1)) {
    if (arg === '--help' || arg === '-h') {
      printUsage();
      throw new Error('help requested');
    }
    if (arg.startsWith('--scope=')) {
      const value = arg.slice('--scope='.length).trim();
      if (!isLocalUtsScope(value)) {
        throw new Error(`--scope must be one of ${LOCAL_UTS_SCOPES.join(', ')}`);
      }
      scope = value;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  return { email, scope };
}

export async function run(...args: string[]): Promise<SeedResult | void> {
  if (args.includes('--help') || args.includes('-h')) {
    printUsage();
    return;
  }

  const options = parseApiTokenArgs(args);

  assertLocalSeedDatabase('app:api-token');
  const normalizedEmail = normalizeSeedEmail(options.email);
  const db = getSeedDb();
  const matches = await db
    .select({
      userId: kilocode_users.id,
      email: kilocode_users.google_user_email,
    })
    .from(kilocode_users)
    .where(
      or(
        eq(kilocode_users.google_user_email, options.email),
        eq(kilocode_users.normalized_email, normalizedEmail)
      )
    );

  if (matches.length === 0) {
    throw new Error(
      `No user found for email ${options.email}. Sign in locally first, or seed a user (pnpm dev:seed app:create-user).`
    );
  }

  const exactMatches = matches.filter(match => match.email === options.email);
  const resolvedMatches = exactMatches.length > 0 ? exactMatches : matches;
  if (resolvedMatches.length > 1) {
    const matchList = resolvedMatches.map(match => `${match.email} (${match.userId})`).join(', ');
    throw new Error(`Multiple users matched ${options.email}: ${matchList}`);
  }

  const [user] = resolvedMatches;
  if (!user) {
    throw new Error(`No user found for email ${options.email}.`);
  }

  const accessToken = await localUtsAccessToken({
    account: { userId: user.userId, email: user.email },
    scope: options.scope,
  });

  console.log('');
  console.log('This token authenticates a local client as the resolved user for one');
  console.log('scope. Treat it as a secret and use it only against this worktree.');

  return {
    userId: user.userId,
    email: user.email,
    audience: accessToken.audience,
    scope: accessToken.scope,
    expiresAt: accessToken.expiresAt,
    token: accessToken.token,
  };
}
