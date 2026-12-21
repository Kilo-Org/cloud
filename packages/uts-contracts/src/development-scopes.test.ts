import { describe, expect, it } from 'vitest';

import {
  EVENT_SERVICE_EVENTS_SUBSCRIBE_SCOPE,
  LATENCY_INGEST_TELEMETRY_WRITE_SCOPE,
  SESSION_INGEST_DIFF_SCOPE,
  SESSION_SYNC_EXCHANGE_SCOPE,
  developmentScopeEntry,
  utsScopeEntry,
} from './scopes';

describe('first-party service scope constants', () => {
  it('keep their exact wire values and registry entries', () => {
    expect(EVENT_SERVICE_EVENTS_SUBSCRIBE_SCOPE).toBe('event-service:events.subscribe');
    expect(LATENCY_INGEST_TELEMETRY_WRITE_SCOPE).toBe('latency-ingest:telemetry.write');
    expect(SESSION_SYNC_EXCHANGE_SCOPE).toBe('session-sync:grants.exchange');
    expect(SESSION_INGEST_DIFF_SCOPE).toBe('session-ingest:sessions.diff');
    for (const scope of [
      EVENT_SERVICE_EVENTS_SUBSCRIBE_SCOPE,
      LATENCY_INGEST_TELEMETRY_WRITE_SCOPE,
      SESSION_SYNC_EXCHANGE_SCOPE,
      SESSION_INGEST_DIFF_SCOPE,
    ]) {
      expect(utsScopeEntry(scope)).not.toBeNull();
    }
  });
});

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
