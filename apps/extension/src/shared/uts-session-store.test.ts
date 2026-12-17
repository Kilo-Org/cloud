import { describe, expect, it, vi } from 'vitest';
import {
  onSessionChange,
  sessionChanges,
  utsSessionStore,
  writeSession,
} from './uts-session-store';

describe('environment-separated account storage', () => {
  it('names a distinct database, lock and channel per environment', () => {
    expect(utsSessionStore('development')).toBe('kilo-uts-account-development');
    expect(utsSessionStore('production')).toBe('kilo-uts-account-production');
    expect(utsSessionStore('development')).not.toBe(utsSessionStore('production'));
    expect(sessionChanges('development').name).not.toBe(sessionChanges('production').name);
    expect(sessionChanges('production').name).toBe(utsSessionStore('production'));
  });

  it('reuses one channel per environment', () => {
    expect(sessionChanges('development')).toBe(sessionChanges('development'));
  });
});

function installFakeIndexedDB(): void {
  const database = {
    close() {},
    createObjectStore() {},
    transaction() {
      return {
        abort() {},
        objectStore: () => ({ delete() {}, put() {} }),
        addEventListener(type: string, listener: () => void) {
          if (type === 'complete') {
            queueMicrotask(listener);
          }
        },
      };
    },
  };
  const request = {
    result: database,
    addEventListener(type: string, listener: () => void) {
      if (type === 'upgradeneeded' || type === 'success') {
        queueMicrotask(listener);
      }
    },
  };
  vi.stubGlobal('indexedDB', { open: () => request });
}

describe('same-document session changes', () => {
  it('notifies local listeners on write and removes them when unsubscribed', async context => {
    installFakeIndexedDB();
    context.onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const events: string[] = [];
    const off = onSessionChange('development', () => events.push('development'));
    const offProduction = onSessionChange('production', () => events.push('production'));

    await writeSession('development');
    expect(events).toStrictEqual(['development']);
    off();
    await writeSession('development');
    expect(events).toStrictEqual(['development']);
    await writeSession('production');
    expect(events).toStrictEqual(['development', 'production']);
    offProduction();
  });
});
