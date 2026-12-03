import { describe, expect, it } from 'vitest';

import { developmentScopeEntry, utsScopeEntry } from './scopes';

describe('development scope overlay', () => {
  it('admits the web app and the CLI to the share scope in every environment', () => {
    const deployed = utsScopeEntry('session-ingest:sessions.share');
    expect(deployed?.allowedClients).toEqual(['kilo-web', 'kilo-cli']);
    expect(developmentScopeEntry('session-ingest:sessions.share')).toBe(deployed);
  });

  it('admits the web preview only in the development Session Sync registry', () => {
    const scope = 'session-sync:grants.exchange';
    expect(developmentScopeEntry(scope)?.allowedClients).toEqual([
      'kilo-cli',
      'kilo-mobile',
      'kilo-web',
    ]);
    expect(utsScopeEntry(scope)?.allowedClients).toEqual(['kilo-cli', 'kilo-mobile']);
  });

  it('reserves account-wide fixture connections for the local CLI issuer', () => {
    const scope = 'session-ingest:dev-connections.manage';
    expect(utsScopeEntry(scope)).toBeNull();
    expect(developmentScopeEntry(scope)).toMatchObject({
      audience: 'session-ingest',
      allowedClients: ['kilo-cli'],
      requiresSession: true,
    });
  });

  it('returns the deployed entry unchanged for every other scope', () => {
    const entry = utsScopeEntry('session-ingest:sessions.read');
    expect(developmentScopeEntry('session-ingest:sessions.read')).toBe(entry);
  });

  it('returns null for a scope no registry lists', () => {
    expect(developmentScopeEntry('example:none')).toBeNull();
  });
});
