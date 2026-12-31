import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

import { processIdentity, processIdentityMatches } from './process-tree';

function legacyPsIdentity(pid: number): string | undefined {
  try {
    const value = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
    });
    return value.replace(/\s+/g, ' ').trim() || undefined;
  } catch {
    return undefined;
  }
}

test('processIdentityMatches accepts canonical and legacy Linux ps identities', () => {
  const identity = processIdentity(process.pid);
  assert.ok(identity);
  assert.equal(processIdentityMatches(process.pid, identity), true);
  assert.equal(processIdentityMatches(process.pid, 'wrong'), false);
  if (process.platform !== 'linux') return;
  assert.match(identity, /^proc:\d+$/);
  const legacy = legacyPsIdentity(process.pid);
  if (legacy === undefined) return;
  assert.equal(processIdentityMatches(process.pid, legacy), true);
  // An injected probe only trusts its own answer, never the legacy fallback.
  assert.equal(
    processIdentityMatches(process.pid, legacy, () => identity),
    false
  );
  assert.equal(
    processIdentityMatches(process.pid, legacy, () => legacy),
    true
  );
});
