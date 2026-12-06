/* eslint-disable capitalized-comments, import/no-nodejs-modules -- the scans are the test's subject */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  KILO_EXTENSION_CLIENT_ID,
  KILO_API_UTS_PROCEDURE_SCOPES,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { cloudAgentScopeFor, trpcScopeFor } from './account-credential';
import { EXTENSION_UTS_SCOPE_LIST } from './uts-scopes';

const ROOT = join(import.meta.dirname, '..', '..');

function sourceFiles(...roots: readonly string[]): string[] {
  const out: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(path);
      } else if (/\.(?:ts|tsx|mjs)$/u.test(entry.name)) {
        out.push(path);
      }
    }
  };
  for (const root of roots) {
    walk(join(ROOT, root));
  }
  return out;
}

const SOURCE = sourceFiles('src', 'entrypoints').filter(path => !/\.test\.(?:ts|tsx)$/u.test(path));

/** Every tRPC procedure the extension calls, with the organization variant where it has one. */
const CALLED_PROCEDURES = [
  'activeSessions.createWebTicket',
  'activeSessions.list',
  'activeSessions.listInstances',
  'cliSessionsV2.get',
  'cliSessionsV2.getSessionMessages',
  'cliSessionsV2.getSessionMessagesPage',
  'cliSessionsV2.getWithRuntimeState',
  'cliSessionsV2.list',
  'cliSessionsV2.search',
  'cloudAgentNext.getSession',
  'cloudAgentNext.getSessionMessagesPage',
  'cloudAgentNext.initiateFromPreparedSession',
  'cloudAgentNext.listGitHubRepositories',
  'cloudAgentNext.prepareSession',
  'cloudAgentNext.sendMessage',
  'cloudAgentNext.answerQuestion',
  'cloudAgentNext.answerPermission',
  'cloudAgentNext.interruptSession',
  'cloudAgentNext.rejectQuestion',
  'modelPreferences.addFavorite',
  'modelPreferences.get',
  'modelPreferences.removeFavorite',
  'modelPreferences.setLastSelected',
  'organizations.cloudAgentNext.getSession',
  'organizations.cloudAgentNext.getSessionMessagesPage',
  'organizations.cloudAgentNext.initiateFromPreparedSession',
  'organizations.cloudAgentNext.listGitHubRepositories',
  'organizations.cloudAgentNext.prepareSession',
  'organizations.cloudAgentNext.sendMessage',
  'organizations.cloudAgentNext.answerQuestion',
  'organizations.cloudAgentNext.answerPermission',
  'organizations.cloudAgentNext.interruptSession',
  'organizations.cloudAgentNext.rejectQuestion',
] as const;

describe('every product call runs on a UTS token', () => {
  it('maps each called procedure to a scope the extension holds and the registry admits', () => {
    const granted = new Set<string>(EXTENSION_UTS_SCOPE_LIST);
    for (const path of CALLED_PROCEDURES) {
      const scope = trpcScopeFor(path);
      expect(granted.has(scope)).toBe(true);
      expect(utsScopeEntry(scope)?.allowedClients).toContain(KILO_EXTENSION_CLIENT_ID);
      expect(KILO_API_UTS_PROCEDURE_SCOPES[path]).toBe(scope);
    }
  });

  it('reads the personal transcript page under the hydration scope and the organization page under the read scope', () => {
    expect(cloudAgentScopeFor('cloudAgentNext.getSessionMessagesPage')).toBe(
      'kilo-api:cloud-agent.session-history.hydrate'
    );
    expect(cloudAgentScopeFor('organizations.cloudAgentNext.getSessionMessagesPage')).toBe(
      'kilo-api:cloud-agent.sessions.read'
    );
  });

  it('asks the credential for a registered extension scope at every token mint', () => {
    const granted = new Set<string>(EXTENSION_UTS_SCOPE_LIST);
    const literals = SOURCE.flatMap(path => {
      const text = readFileSync(path, 'utf8');
      return [...text.matchAll(/tokenFor\(\s*'([^']+)'/gu)].map(([, scope]) => ({
        path: relative(ROOT, path),
        scope: z.string().parse(scope),
      }));
    });
    expect(literals.length).toBeGreaterThan(0);
    for (const { path, scope } of literals) {
      expect(granted.has(scope), `${path} mints ${scope}`).toBe(true);
    }
  });
});

describe('no legacy device-code sign-in remains', () => {
  it.each([
    ['/api/device-', 'auth'].join(''),
    ['VITE_EXTENSION_', 'UTS_TARGET'].join(''),
    'uts-target-selector',
  ])('sources never mention %s', token => {
    const offenders = SOURCE.filter(path => readFileSync(path, 'utf8').includes(token)).map(path =>
      relative(ROOT, path)
    );
    expect(offenders).toStrictEqual([]);
  });

  it('no source reads the retired account endpoint', () => {
    const offenders = SOURCE.filter(path =>
      /`[^`]*\/api\/user(?:[`?]|$)/u.test(readFileSync(path, 'utf8'))
    ).map(path => relative(ROOT, path));
    expect(offenders).toStrictEqual([]);
  });
});
