import { beforeEach, describe, expect, it, vi } from 'vitest';

import { importSshConfig, planSshConfigImport } from './config-import';
import { HOST_COLUMNS } from './config-import-write';
import { type SqlValue, type SshDatabase } from './database';
import { createSshTestDatabase } from './database.test-helpers';
import {
  createForward,
  getForward,
  listForwards,
  listForwardsForHost,
  SshForwardConflictError,
  updateForward,
} from './forwards';
import {
  createHost,
  deleteHost,
  getHost,
  listHosts,
  SshJumpHostCycleError,
  updateHost,
} from './hosts';
import { createKey } from './keys';

const ids = vi.hoisted(() => {
  let next = 0;
  return {
    nextId: () => {
      next += 1;
      return `id-${next}`;
    },
  };
});

vi.mock('expo-crypto', () => ({ randomUUID: ids.nextId }));

let db: SshDatabase = createSshTestDatabase();

beforeEach(() => {
  db = createSshTestDatabase();
});

function recordStatements(source: SshDatabase) {
  const statements: { kind: 'select' | 'write'; source: string; params: SqlValue[] }[] = [];
  const recorded: SshDatabase = {
    ...source,
    getAllSync: <T>(sql: string, params: SqlValue[]) => {
      statements.push({ kind: 'select', source: sql, params: [...params] });
      return source.getAllSync<T>(sql, params);
    },
    runSync: (sql: string, params: SqlValue[]) => {
      statements.push({ kind: 'write', source: sql, params: [...params] });
      source.runSync(sql, params);
    },
  };
  return { db: recorded, statements };
}

const host = (label: string, extra: Record<string, unknown> = {}) =>
  createHost(db, {
    label,
    hostname: `${label}.test`,
    username: 'igor',
    authMethod: 'password',
    ...extra,
  } as unknown as Parameters<typeof createHost>[1]);

describe('jump hosts', () => {
  it('accepts a chain of jumps', () => {
    const outer = host('outer');
    const inner = host('inner', { jumpHostId: outer.id });
    const target = host('target', { jumpHostId: inner.id });

    expect(getHost(db, target.id)?.jumpHostId).toBe(inner.id);
  });

  it('refuses a host that jumps through itself', () => {
    const created = host('web');

    expect(() => updateHost(db, created.id, { jumpHostId: created.id })).toThrow(
      SshJumpHostCycleError
    );
    expect(getHost(db, created.id)?.jumpHostId).toBeNull();
  });

  it('refuses a jump that would close a loop through another host', () => {
    const outer = host('outer');
    const inner = host('inner', { jumpHostId: outer.id });

    expect(() => updateHost(db, outer.id, { jumpHostId: inner.id })).toThrow(SshJumpHostCycleError);
    expect(getHost(db, outer.id)?.jumpHostId).toBeNull();
  });
});

describe('forward bind addresses', () => {
  const forward = (hostId: string, bindPort: number, direction: 'local' | 'remote' = 'local') => ({
    hostId,
    direction,
    bindHost: '127.0.0.1',
    bindPort,
    destinationHost: 'dep',
    destinationPort: 80,
    autoStart: false,
    label: null,
  });

  it('ships the unique index the store relies on', () => {
    const indexes = db.getAllSync<{ name: string }>(
      "select name from sqlite_master where type = 'index' and name = 'ssh_forwards_bind'",
      []
    );

    expect(indexes).toEqual([{ name: 'ssh_forwards_bind' }]);
  });

  it('refuses a second forward on the same address', () => {
    const target = host('target');
    createForward(db, forward(target.id, 18080));

    expect(() => createForward(db, forward(target.id, 18080))).toThrow(SshForwardConflictError);
    expect(listForwardsForHost(db, target.id)).toHaveLength(1);
  });

  it('refuses a second forward on the same port for the same direction only', () => {
    const target = host('target');
    createForward(db, forward(target.id, 18080));

    expect(() => createForward(db, forward(target.id, 18080, 'remote'))).not.toThrow();
    expect(listForwardsForHost(db, target.id)).toHaveLength(2);
  });

  it('lets one forward move to another port and leaves its own address available', () => {
    const target = host('target');
    const stored = createForward(db, forward(target.id, 18080));

    const moved = updateForward(db, stored.id, { ...forward(target.id, 18081) });

    expect(moved.bindPort).toBe(18081);
  });

  it('refuses an edit onto an address another forward holds', () => {
    const target = host('target');
    createForward(db, forward(target.id, 18080));
    const second = createForward(db, forward(target.id, 18081));

    expect(() => updateForward(db, second.id, forward(target.id, 18080))).toThrow(
      SshForwardConflictError
    );
    expect(getForward(db, second.id)?.bindPort).toBe(18081);
  });
});

describe('write round trips', () => {
  it('checks only key and jump existence and returns a created host without rereading it', () => {
    const key = createKey(db, {
      label: 'laptop',
      algorithm: 'ed25519',
      source: 'generated',
      privateKeyOpenssh: 'private',
      publicKeyOpenssh: 'public',
      fingerprintSha256: 'SHA256:laptop',
    });
    const outer = host('outer');
    const inner = host('inner', { jumpHostId: outer.id });
    const { db: recorded, statements } = recordStatements(db);

    const created = createHost(recorded, {
      label: 'target',
      hostname: 'target.test',
      username: 'igor',
      authMethod: 'key',
      keyId: key.id,
      jumpHostId: inner.id,
    });

    expect(created).toEqual(getHost(db, created.id));
    const selects = statements.filter(statement => statement.kind === 'select');
    const writes = statements.filter(statement => statement.kind === 'write');
    expect(writes).toHaveLength(1);
    expect(selects).toHaveLength(3);
    expect(selects.some(statement => statement.source.includes('private_key_openssh'))).toBe(false);
    expect(selects.some(statement => statement.source.includes('passphrase'))).toBe(false);
    expect(
      selects.filter(statement => statement.source.trim().startsWith('select jump_host_id'))
    ).toHaveLength(2);
    expect(selects.filter(statement => statement.params[0] === inner.id)).toHaveLength(1);
    expect(statements.at(-1)?.kind).toBe('write');
  });

  it('returns an updated host from one pre-write read and visits each jump link once', () => {
    const outer = host('outer');
    const inner = host('inner', { jumpHostId: outer.id });
    const target = host('target', { jumpHostId: inner.id });
    const other = host('other');
    const { db: recorded, statements } = recordStatements(db);

    const updated = updateHost(recorded, other.id, {
      label: 'renamed',
      jumpHostId: target.id,
    });

    expect(updated).toEqual(getHost(db, other.id));
    expect(updated).toMatchObject({ label: 'renamed', jumpHostId: target.id });
    const selects = statements.filter(statement => statement.kind === 'select');
    const writes = statements.filter(statement => statement.kind === 'write');
    expect(writes).toHaveLength(1);
    expect(selects).toHaveLength(4);
    expect(
      selects
        .filter(statement => statement.source.trim().startsWith('select jump_host_id'))
        .map(statement => statement.params[0])
    ).toEqual([target.id, inner.id, outer.id]);
    expect(statements.at(-1)?.kind).toBe('write');
  });

  it('returns null without writing when a host is missing from the account', () => {
    const { db: recorded, statements } = recordStatements(db);

    expect(updateHost(recorded, 'missing', { label: 'renamed' })).toBeNull();
    expect(statements.filter(statement => statement.kind === 'write')).toEqual([]);
  });

  it('checks lightweight host and bind rows without rereading a created forward', () => {
    const target = host('target');
    const { db: recorded, statements } = recordStatements(db);

    const created = createForward(recorded, {
      hostId: target.id,
      direction: 'local',
      bindPort: 18_080,
      destinationHost: 'localhost',
      destinationPort: 80,
      autoStart: true,
      label: 'web',
    });

    expect(created).toEqual(getForward(db, created.id));
    const selects = statements.filter(statement => statement.kind === 'select');
    const writes = statements.filter(statement => statement.kind === 'write');
    expect(writes).toHaveLength(1);
    expect(selects).toHaveLength(2);
    expect(selects.every(statement => statement.source.trim().startsWith('select id from'))).toBe(
      true
    );
    expect(statements.at(-1)?.kind).toBe('write');
  });

  it('returns an updated forward without a post-write select and refuses a missing row', () => {
    const target = host('target');
    const stored = createForward(db, {
      hostId: target.id,
      direction: 'local',
      bindPort: 18_080,
      destinationHost: 'localhost',
      destinationPort: 80,
      autoStart: false,
      label: null,
    });
    const { db: recorded, statements } = recordStatements(db);

    const updated = updateForward(recorded, stored.id, {
      hostId: target.id,
      direction: 'local',
      bindPort: 18_081,
      destinationHost: 'localhost',
      destinationPort: 81,
      autoStart: true,
      label: 'moved',
    });

    expect(updated).toEqual(getForward(db, stored.id));
    const selects = statements.filter(statement => statement.kind === 'select');
    expect(selects).toHaveLength(3);
    expect(selects.every(statement => statement.source.trim().startsWith('select id from'))).toBe(
      true
    );
    expect(statements.filter(statement => statement.kind === 'write')).toHaveLength(1);
    expect(statements.at(-1)?.kind).toBe('write');

    const missing = recordStatements(db);
    expect(() =>
      updateForward(missing.db, 'missing', {
        hostId: target.id,
        direction: 'local',
        bindPort: 18_082,
        destinationHost: 'localhost',
        destinationPort: 82,
        autoStart: false,
        label: null,
      })
    ).toThrow(/missing after its own update/);
    expect(missing.statements.filter(statement => statement.kind === 'write')).toEqual([]);
  });
});

describe('ssh config import', () => {
  const CONFIG = `
Host bastion
  User jump
Host internal
  User igor
  HostName internal.example.com
  Port 2222
  ProxyJump bastion
  LocalForward 8080 localhost:80
`;

  it('writes the hosts, their jump and their forwards in one call', () => {
    const result = importSshConfig(db, planSshConfigImport(CONFIG, []));

    expect(result.hosts.map(row => row.label)).toEqual(['bastion', 'internal']);
    expect(result.forwardCount).toBe(1);
    const [bastion, internal] = result.hosts;
    expect(internal).toMatchObject({ port: 2222, hostname: 'internal.example.com' });
    expect(internal?.jumpHostId).toBe(bastion?.id);
    expect(listForwards(db)).toMatchObject([{ hostId: internal?.id, bindPort: 8080 }]);
  });

  it('resolves a jump to a host that was already stored', () => {
    const stored = host('bastion');

    const result = importSshConfig(
      db,
      planSshConfigImport('Host internal\n  User igor\n  ProxyJump bastion\n', listHosts(db))
    );

    expect(result.hosts[0]?.jumpHostId).toBe(stored.id);
  });

  it('leaves the store untouched when a host in the batch is refused', () => {
    const plan = planSshConfigImport(CONFIG, []);
    const first = plan.hosts[0];
    if (first === undefined) {
      throw new Error('the fixture config produced no host');
    }
    const hosts = [...plan.hosts, { ...first, alias: 'broken', username: '' }];

    expect(() => importSshConfig(db, { ...plan, hosts })).toThrow();
    expect(listHosts(db)).toEqual([]);
    expect(listForwards(db)).toEqual([]);
  });

  it('inserts a jump target before the host that names it using bounded statements', () => {
    const { db: recorded, statements } = recordStatements(db);

    const result = importSshConfig(
      recorded,
      planSshConfigImport(
        `Host app
  User igor
  ProxyJump bastion
  LocalForward 8080 localhost:80
Host bastion
  User jump
`,
        []
      )
    );

    expect(result.hosts.map(row => row.label)).toEqual(['app', 'bastion']);
    const [app, bastion] = result.hosts;
    expect(app?.jumpHostId).toBe(bastion?.id);
    expect(result.forwardCount).toBe(1);
    expect(statements.filter(statement => statement.kind === 'select')).toEqual([]);
    const writes = statements.filter(statement => statement.kind === 'write');
    expect(writes).toHaveLength(2);
    expect(writes.every(statement => statement.source.startsWith('insert into '))).toBe(true);
  });

  it('drops the jump when the preview leaves the jump target unchecked', () => {
    host('bastion');
    const plan = planSshConfigImport(CONFIG, listHosts(db));
    const internal = plan.hosts[1];
    if (internal === undefined) {
      throw new Error('the fixture config produced no internal host');
    }

    const result = importSshConfig(db, { ...plan, hosts: [internal] });

    expect(result.hosts[0]?.jumpHostId).toBeNull();
  });

  it('imports a host whose jump target the config skipped', () => {
    const plan = planSshConfigImport(
      'Host bastion\n  HostName bastion.test\nHost app\n  User igor\n  ProxyJump bastion\n',
      []
    );
    expect(plan.skipped).toEqual([{ alias: 'bastion', reason: 'noUsername' }]);
    expect(plan.hosts[0]).toMatchObject({ alias: 'app', jumpTarget: null, jumpHostId: null });
    expect(importSshConfig(db, plan).hosts[0]?.jumpHostId).toBeNull();
  });

  it('chunks large inserts under the parameter limit and inserts jump targets first', () => {
    const forwardCount = 120;
    const forwards = Array.from(
      { length: forwardCount },
      (_, index) => `  LocalForward ${20_000 + index} localhost:${30_000 + index}\n`
    ).join('');
    const blocks = Array.from({ length: 130 }, (_, index) => `Host h${index}\n  User igor\n`);
    blocks[0] = 'Host h0\n  User igor\n  ProxyJump h129\n';
    blocks[1] = `Host h1\n  User igor\n${forwards}`;
    const { db: recorded, statements } = recordStatements(db);

    const result = importSshConfig(recorded, planSshConfigImport(blocks.join(''), []));

    expect(result.hosts).toHaveLength(130);
    expect(result.forwardCount).toBe(forwardCount);
    const writes = statements.filter(statement => statement.kind === 'write');
    const hostInserts = writes.filter(statement =>
      statement.source.startsWith('insert into ssh_hosts ')
    );
    const forwardInserts = writes.filter(statement =>
      statement.source.startsWith('insert into ssh_forwards ')
    );
    expect(hostInserts.map(statement => statement.params.length)).toEqual([992, 992, 96]);
    expect(forwardInserts.map(statement => statement.params.length)).toEqual([990, 210]);
    expect(writes.every(statement => statement.params.length <= 999)).toBe(true);
    const hostRows = hostInserts.flatMap(statement =>
      Array.from({ length: statement.params.length / HOST_COLUMNS.length }, (_, index) =>
        statement.params.slice(index * HOST_COLUMNS.length, (index + 1) * HOST_COLUMNS.length)
      )
    );
    const bastionId = result.hosts.find(row => row.label === 'h129')?.id;
    const bastionRow = hostRows.findIndex(row => row[0] === bastionId);
    const appRow = hostRows.findIndex(row => row[2] === 'h0');
    expect(hostRows[bastionRow]?.[2]).toBe('h129');
    expect(hostRows[appRow]?.[9]).toBe(bastionId);
    expect(bastionRow).toBeLessThan(appRow);
  });

  it('refuses a batch whose jump hosts form a cycle', () => {
    const plan = planSshConfigImport('Host a\n  User igor\nHost b\n  User igor\n', []);
    const [a, b] = plan.hosts;
    if (a === undefined || b === undefined) {
      throw new Error('the fixture config produced fewer than two hosts');
    }
    const hosts = [
      { ...a, jumpTarget: 'b', jumpHostId: null },
      { ...b, jumpTarget: 'a', jumpHostId: null },
    ];

    expect(() => importSshConfig(db, { ...plan, hosts })).toThrow(SshJumpHostCycleError);
    expect(listHosts(db)).toEqual([]);
  });

  it('refuses a jump to a stored host that is no longer there', () => {
    const stored = host('bastion');
    const plan = planSshConfigImport(
      'Host internal\n  User igor\n  ProxyJump bastion\n',
      listHosts(db)
    );
    deleteHost(db, stored.id);

    expect(() => importSshConfig(db, plan)).toThrow(/jump host/);
    expect(listHosts(db)).toEqual([]);
  });

  it('refuses duplicate forwards on one bind address and rolls the import back', () => {
    const plan = planSshConfigImport(
      `Host target
  User igor
  LocalForward 8080 localhost:80
  LocalForward 127.0.0.1:8080 localhost:81
`,
      []
    );

    expect(() => importSshConfig(db, plan)).toThrow(SshForwardConflictError);
    expect(listHosts(db)).toEqual([]);
    expect(listForwards(db)).toEqual([]);
  });

  it('reads the account once when the batch jumps through a stored host', () => {
    const stored = host('bastion');
    const plan = planSshConfigImport(
      `Host internal
  User igor
  ProxyJump bastion
  LocalForward 8080 localhost:80
`,
      listHosts(db)
    );
    const { db: recorded, statements } = recordStatements(db);

    const result = importSshConfig(recorded, plan);

    expect(result.hosts[0]?.jumpHostId).toBe(stored.id);
    const selects = statements.filter(statement => statement.kind === 'select');
    expect(selects).toHaveLength(1);
    expect(selects[0]?.source).toMatch(/from ssh_hosts where account_id = \?/);
    const writes = statements.filter(statement => statement.kind === 'write');
    expect(writes).toHaveLength(2);
    expect(writes.every(statement => statement.source.startsWith('insert into '))).toBe(true);
  });
});
