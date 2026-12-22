import { describe, expect, it } from 'vitest';

import {
  developmentScopeEntry,
  EVENT_SERVICE_EVENTS_SUBSCRIBE_SCOPE,
  LATENCY_INGEST_TELEMETRY_WRITE_SCOPE,
  SESSION_INGEST_DIFF_SCOPE,
  SESSION_INGEST_LIVE_REGISTER_SCOPE,
  SESSION_INGEST_SESSIONS_READ_SCOPE,
  SESSION_INGEST_SESSIONS_SHARE_SCOPE,
  SESSION_INGEST_SESSIONS_WRITE_SCOPE,
  SESSION_SYNC_GRANTS_EXCHANGE_SCOPE,
  utsScopeEntry,
} from './scopes';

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

describe('the shared service scope constants', () => {
  it('pin the wire spellings and serve as their registry keys', () => {
    expect(EVENT_SERVICE_EVENTS_SUBSCRIBE_SCOPE).toBe('event-service:events.subscribe');
    expect(SESSION_SYNC_GRANTS_EXCHANGE_SCOPE).toBe('session-sync:grants.exchange');
    expect(LATENCY_INGEST_TELEMETRY_WRITE_SCOPE).toBe('latency-ingest:telemetry.write');

    expect(utsScopeEntry(EVENT_SERVICE_EVENTS_SUBSCRIBE_SCOPE)).toMatchObject({
      audience: 'event-service',
      allowedClients: ['kilo-web', 'kilo-mobile', 'kilo-cli'],
      requiresSession: true,
    });
    expect(utsScopeEntry(SESSION_SYNC_GRANTS_EXCHANGE_SCOPE)).toMatchObject({
      audience: 'session-sync',
      allowedClients: ['kilo-cli', 'kilo-mobile'],
      requiresSession: true,
    });
    expect(utsScopeEntry(LATENCY_INGEST_TELEMETRY_WRITE_SCOPE)).toMatchObject({
      audience: 'latency-ingest',
      allowedClients: ['kilo-mobile', 'kilo-cli', 'kilo-extension', 'kilo-web'],
      requiresSession: true,
    });
  });
});

describe('the session-ingest scope constants', () => {
  it('match the wire scopes and their registry entries', () => {
    expect(SESSION_INGEST_SESSIONS_READ_SCOPE).toBe('session-ingest:sessions.read');
    expect(SESSION_INGEST_SESSIONS_WRITE_SCOPE).toBe('session-ingest:sessions.write');
    expect(SESSION_INGEST_SESSIONS_SHARE_SCOPE).toBe('session-ingest:sessions.share');
    expect(SESSION_INGEST_DIFF_SCOPE).toBe('session-ingest:sessions.diff');
    expect(SESSION_INGEST_LIVE_REGISTER_SCOPE).toBe('session-ingest:live.register');

    expect(utsScopeEntry(SESSION_INGEST_SESSIONS_READ_SCOPE)).toMatchObject({
      allowedClients: ['kilo-cli', 'kilo-web'],
      requiresSession: true,
    });
    expect(utsScopeEntry(SESSION_INGEST_SESSIONS_WRITE_SCOPE)).toMatchObject({
      allowedClients: ['kilo-cli', 'kilo-web'],
      requiresSession: true,
    });
    expect(utsScopeEntry(SESSION_INGEST_SESSIONS_SHARE_SCOPE)).toMatchObject({
      allowedClients: ['kilo-web', 'kilo-cli'],
      requiresSession: true,
    });
    expect(utsScopeEntry(SESSION_INGEST_DIFF_SCOPE)).toMatchObject({
      allowedClients: ['kilo-mobile'],
      requiresSession: true,
      forbidsOrgClaim: true,
    });
    expect(utsScopeEntry(SESSION_INGEST_LIVE_REGISTER_SCOPE)).toMatchObject({
      allowedClients: ['kilo-cli'],
      requiresSession: true,
    });
  });
});
