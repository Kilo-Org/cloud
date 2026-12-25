import { describe, expect, it } from 'vitest';

import { KILO_MOBILE_REDIRECT_URI, KILO_NATIVE_LOOPBACK_CALLBACK_PATH } from './clients';
import {
  developmentScopeEntry,
  NOTIFICATIONS_BADGES_READ_SCOPE,
  NOTIFICATIONS_BADGES_WRITE_SCOPE,
  SESSION_INGEST_DIFF_SCOPE,
  SESSION_INGEST_LIVE_REGISTER_SCOPE,
  SESSION_INGEST_SESSIONS_READ_SCOPE,
  SESSION_INGEST_SESSIONS_SHARE_SCOPE,
  SESSION_INGEST_SESSIONS_WRITE_SCOPE,
  SESSION_SYNC_GRANTS_EXCHANGE_SCOPE,
  utsScopeEntry,
} from './scopes';

describe('shared first-party wire constants', () => {
  it('pin the mobile redirect, desktop callback path and shared scope strings', () => {
    expect(KILO_MOBILE_REDIRECT_URI).toBe('com.kilocode.kiloapp:/oauth/callback');
    expect(KILO_NATIVE_LOOPBACK_CALLBACK_PATH).toBe('/callback');
    expect(SESSION_SYNC_GRANTS_EXCHANGE_SCOPE).toBe('session-sync:grants.exchange');
    expect(NOTIFICATIONS_BADGES_READ_SCOPE).toBe('notifications:badges.read');
    expect(NOTIFICATIONS_BADGES_WRITE_SCOPE).toBe('notifications:badges.write');
  });

  it('derives the badge route registry entries from the scope constants', () => {
    expect(utsScopeEntry(NOTIFICATIONS_BADGES_READ_SCOPE)).toMatchObject({
      audience: 'notifications',
      allowedClients: ['kilo-mobile'],
      requiresSession: true,
    });
    expect(utsScopeEntry(NOTIFICATIONS_BADGES_WRITE_SCOPE)).toMatchObject({
      audience: 'notifications',
      allowedClients: ['kilo-mobile'],
      requiresSession: true,
    });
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
