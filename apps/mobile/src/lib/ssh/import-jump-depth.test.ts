import { expect, it, vi } from 'vitest';

import { mergeSshBackup } from './backup-merge';
import { InvalidSshExportError, readSshBackup } from './backup-payload';
import { planSshConfigImport, SshConfigTooLargeError } from './config-import';
import { createSshTestDatabase } from './database.test-helpers';
import { createHost, listHosts, type SshHost } from './hosts';
import { MAX_JUMP_DEPTH } from './import-limits';

vi.mock('expo-crypto', () => ({ randomUUID: () => crypto.randomUUID() }));

type Database = ReturnType<typeof createSshTestDatabase>;

/** Stores `count` hosts that each jump through the one before, and returns the last. */
function storeChain(db: Database, count: number): SshHost {
  let last: SshHost | null = null;
  for (let index = 0; index < count; index += 1) {
    last = createHost(db, {
      label: `kept${index}`,
      hostname: `kept${index}.test`,
      username: 'test',
      authMethod: 'password',
      jumpHostId: last?.id ?? null,
    });
  }
  if (last === null) {
    throw new Error('A chain needs a host');
  }
  return last;
}

/** A config whose hosts jump one through the next, and the last through `end`. */
function configChain(count: number, end = 'none'): string {
  return Array.from(
    { length: count },
    (_, index) =>
      `Host new${index}\n  User ada\n  ProxyJump ${index === count - 1 ? end : `new${index + 1}`}`
  ).join('\n');
}

it('refuses a config whose jump chain is longer than a stored host may have', () => {
  expect(planSshConfigImport(configChain(MAX_JUMP_DEPTH + 1), []).hosts).toHaveLength(
    MAX_JUMP_DEPTH + 1
  );
  expect(() => planSshConfigImport(configChain(MAX_JUMP_DEPTH + 2), [])).toThrow(
    SshConfigTooLargeError
  );
});

it('counts the jumps of a stored host a config chain ends at', () => {
  const db = createSshTestDatabase();
  const last = storeChain(db, MAX_JUMP_DEPTH);

  expect(planSshConfigImport(configChain(1, last.label), listHosts(db)).hosts).toHaveLength(1);
  expect(() => planSshConfigImport(configChain(2, last.label), listHosts(db))).toThrow(
    SshConfigTooLargeError
  );
});

/** Merges a backup that puts one new host in front of a stored chain. */
function mergeInFrontOf(count: number) {
  const db = createSshTestDatabase();
  const last = storeChain(db, count);
  const source = createSshTestDatabase();
  const same = createHost(source, {
    label: last.label,
    hostname: last.hostname,
    username: last.username,
    authMethod: 'password',
  });
  createHost(source, {
    label: 'front',
    hostname: 'front.test',
    username: 'test',
    authMethod: 'password',
    jumpHostId: same.id,
  });
  return mergeSshBackup(db, readSshBackup(source));
}

it('counts the jumps of a stored host a backup attaches to', () => {
  expect(mergeInFrontOf(MAX_JUMP_DEPTH).additions.hosts).toHaveLength(1);
  expect(() => mergeInFrontOf(MAX_JUMP_DEPTH + 1)).toThrow(InvalidSshExportError);
});
