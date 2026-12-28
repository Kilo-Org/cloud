import { createServer, type Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ManagerClient, type SecretDescription, type SecretWrite } from '../../src/manager/client';
import type { ManagerConfig } from '../../src/manager/config';
import {
  DEPLOYED_TIMING,
  developmentTiming,
  isLoopbackHost,
  type LoginName,
  type OriginPin,
  originMatches,
  type RotationPool,
  type RotationTiming,
} from '../../src/rotation/config';
import {
  HyperdriveClient,
  type HyperdriveOrigin,
  type HyperdriveRead,
  type HyperdriveSwitch,
} from '../../src/rotation/hyperdrive';
import {
  advance,
  isDue,
  nextSwitchWindow,
  type RotationPorts,
  type RotationStore,
  runRotation,
} from '../../src/rotation/job';
import { type AlterResult, directClientConfig } from '../../src/rotation/postgres';
import type { SeedRead } from '../../src/rotation/secrets';
import {
  INITIAL_ROTATION,
  type RotationState,
  RotationStateSchema,
  type StoredRotation,
} from '../../src/rotation/state';
import { createVaultKey, Vault } from '../../src/rotation/vault';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** 03:00 UTC, inside the deployed off-peak window. */
const START = Date.UTC(2026, 10, 27, 3, 0, 0);
const TIMING: RotationTiming = { ...DEPLOYED_TIMING };

type Seeds = Partial<Record<LoginName, string>>;

const SEEDS: Seeds = {
  uts_app_a: 'seed-app-a',
  uts_app_b: 'seed-app-b',
  uts_pat_a: 'seed-pat-a',
  uts_pat_b: 'seed-pat-b',
  uts_reader_a: 'seed-reader-a',
  uts_reader_b: 'seed-reader-b',
};

/** A stand-in identity store, manager and Cloudflare API behind the job's ports. */
class World {
  now = START;
  pins: Record<RotationPool, OriginPin> = { app: PINNED, pat: PINNED, reader: PINNED };
  /** The password each login really has. */
  passwords = new Map<LoginName, string>([
    ['uts_app_a', 'seed-app-a'],
    ['uts_app_b', 'seed-app-b'],
    ['uts_pat_a', 'seed-pat-a'],
    ['uts_pat_b', 'seed-pat-b'],
    ['uts_reader_a', 'seed-reader-a'],
    ['uts_reader_b', 'seed-reader-b'],
  ]);
  configs: Record<RotationPool, HyperdriveOrigin> = {
    app: origin('uts_app_a'),
    pat: origin('uts_pat_a'),
    reader: origin('uts_reader_a'),
  };
  /** Values Hyperdrive was given, per login. */
  hyperdrivePasswords = new Map<string, string>();
  secrets = new Map<string, string>();
  pendingApprovals = new Map<string, string>();
  seeds: Seeds = { ...SEEDS };
  seedOverride: SeedRead | null = null;
  approvalPolicy = false;
  alterOverride: AlterResult | null = null;
  readOverride: HyperdriveRead | null = null;
  switchOverride: HyperdriveSwitch | null = null;
  describeOverride: SecretDescription | null = null;
  createOverride: SecretWrite | null = null;
  /** Replaces the stand-in manager port with a real client wired to a faulting stub. */
  managerOverride: RotationPorts['manager'] | null = null;
  /** Approval requests opened by create calls under the change policy (including duplicates). */
  approvalRequests: string[] = [];
  /** A faulting create under the approval policy: opens the request, then loses its answer once. */
  lostCreateResponse: SecretWrite | null = null;
  /** Refuse a second create for a name already pending, as Infisical does under a change policy. */
  rejectDuplicateApproval = false;
  /** Runs while describe is in flight, e.g. a concurrent writer committing a newer revision. */
  describeHook: (() => void) | null = null;
  calls: string[] = [];
  counter = 0;

  constructor(private readonly vault: Vault) {}

  approve(): void {
    for (const [name, value] of this.pendingApprovals) this.secrets.set(name, value);
    this.pendingApprovals.clear();
  }

  ports(): RotationPorts {
    return {
      now: () => this.now,
      pins: this.pins,
      readConfig: async pool => {
        this.calls.push(`read:${pool}`);
        return this.readOverride ?? { status: 'ok', origin: { ...this.configs[pool] } };
      },
      switchLogin: async (pool, _current, login, password) => {
        this.calls.push(`switch:${pool}:${login}`);
        if (this.switchOverride !== null) return this.switchOverride;
        this.configs[pool] = origin(login);
        this.hyperdrivePasswords.set(login, password);
        return { status: 'switched' };
      },
      alter: async (target, login, current, pending) => {
        this.calls.push(`alter:${login}`);
        expect(target).toEqual({ host: 'db.example.test', port: 5432, database: 'postgres' });
        if (this.alterOverride !== null) return this.alterOverride;
        const actual = this.passwords.get(login);
        if (actual === pending) return { status: 'already_applied' };
        if (actual !== current) return { status: 'auth_failed' };
        this.passwords.set(login, pending);
        return { status: 'altered' };
      },
      manager: this.managerOverride ?? {
        createIdentityStoreSecret: async (name, value) => {
          this.calls.push(`create:${name}`);
          if (this.createOverride !== null) return this.createOverride;
          if (this.approvalPolicy) {
            this.approvalRequests.push(name);
            if (this.rejectDuplicateApproval && this.pendingApprovals.has(name)) {
              return { status: 'refused', detail: 'manager create failed with status 400' };
            }
            this.pendingApprovals.set(name, value);
            if (this.lostCreateResponse !== null) {
              const lost = this.lostCreateResponse;
              this.lostCreateResponse = null;
              return lost;
            }
            return { status: 'approval_pending' };
          }
          this.secrets.set(name, value);
          return { status: 'created' };
        },
        describeIdentityStoreSecret: async name => {
          this.calls.push(`describe:${name}`);
          this.describeHook?.();
          if (this.describeOverride !== null) return this.describeOverride;
          return this.secrets.has(name) ? { status: 'present' } : { status: 'missing' };
        },
      },
      readLoginSeed: async login => {
        if (this.seedOverride !== null) return this.seedOverride;
        const value = this.seeds[login];
        return value === undefined ? { status: 'missing' } : { status: 'present', value };
      },
      newPassword: () => `new-password-${(this.counter += 1)}`,
      seal: (login, password) => this.vault.seal(login, password),
      open: (login, sealed) => this.vault.open(login, sealed),
    };
  }
}

type StubFault = 'truncated' | 'timeout' | 'reset' | '502' | '429';

type HyperdriveStub = {
  requests: string[];
  readonly patchCount: number;
  ports(world: World): RotationPorts;
};

const stubServers: Server[] = [];

/** A deterministic local Cloudflare Hyperdrive stand-in that injects a response fault on a GET. */
async function startHyperdriveStub(options: {
  initialUser: string;
  getFault?: (call: number) => StubFault | undefined;
}): Promise<HyperdriveStub> {
  const configId = 'config-1';
  let user = options.initialUser;
  let gets = 0;
  let patchCount = 0;
  const requests: string[] = [];
  const server = createServer((request, response) => {
    const method = request.method ?? 'GET';
    requests.push(method);
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const fault = method === 'GET' ? options.getFault?.((gets += 1)) : undefined;
      if (method === 'PATCH') {
        patchCount += 1;
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          origin: { user: string };
        };
        user = body.origin.user;
      }
      switch (fault) {
        case '429':
        case '502':
          response.writeHead(fault === '429' ? 429 : 502);
          response.end();
          return;
        case 'truncated':
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end('{"success":true,"result":');
          return;
        case 'timeout':
          response.writeHead(200, { 'content-type': 'application/json' });
          response.write('{"success":true,');
          return;
        case 'reset':
          response.writeHead(200, { 'content-type': 'application/json' });
          response.write('{"success":true,', () => response.destroy());
          return;
        default:
          break;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          success: true,
          result: {
            id: configId,
            origin: {
              scheme: 'postgres',
              host: 'db.example.test',
              port: 5432,
              database: 'postgres',
              user,
            },
          },
        })
      );
    });
  });
  stubServers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('stub has no port');
  const client = new HyperdriveClient({
    baseUrl: `http://127.0.0.1:${address.port}`,
    accountId: 'account-1',
    token: async () => 'token-1',
    // Generous enough that a cold local fetch under CI load still answers before the bound;
    // the timeout fault holds the response open long enough to hit it.
    timeoutMs: 1_000,
  });
  return {
    requests,
    get patchCount() {
      return patchCount;
    },
    ports(world: World): RotationPorts {
      return {
        ...world.ports(),
        readConfig: () => client.read(configId),
        switchLogin: (_pool, current, login, password) =>
          client.switchLogin(configId, current, login, password),
      };
    },
  };
}

function origin(user: string): HyperdriveOrigin {
  return {
    scheme: 'postgres',
    host: 'db.example.test',
    port: 5432,
    database: 'postgres',
    user,
    otherFields: [],
  };
}

const PINNED: OriginPin = {
  kind: 'exact',
  host: 'db.example.test',
  port: 5432,
  database: 'postgres',
};

class MemoryStore implements RotationStore {
  stored: StoredRotation = INITIAL_ROTATION;
  commits = 0;
  loads = 0;
  /** Runs before a commit compares revisions: a concurrent writer or a crash. */
  beforeCommit: (() => void) | null = null;

  async load(): Promise<StoredRotation> {
    this.loads += 1;
    return this.stored;
  }

  async commit(expected: number, next: RotationState): Promise<boolean> {
    this.beforeCommit?.();
    if (this.stored.revision !== expected) return false;
    // Every committed state must survive the storage round trip of the object.
    this.stored = {
      revision: expected + 1,
      state: RotationStateSchema.parse(structuredClone(next)),
    };
    this.commits += 1;
    return true;
  }
}

let vault: Vault;
let world: World;
let store: MemoryStore;
let logs: string[];

beforeEach(async () => {
  vault = await Vault.adopt(await createVaultKey());
  world = new World(vault);
  store = new MemoryStore();
  logs = [];
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((line: unknown) => {
      logs.push(`${level} ${String(line)}`);
    });
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of stubServers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

const run = () => runRotation(store, world.ports(), TIMING);
const job = () => store.stored.state.job;
const logged = (level: string, event: string) =>
  logs.some(line => line.startsWith(`${level} `) && line.includes(`"uts.login_rotation.${event}"`));

describe('a full cycle', () => {
  it('rotates the idle login, stores it, switches the config, and keeps no password in the logs', async () => {
    const result = await run();
    expect(result).toEqual({ status: 'ran', phase: 'idle', steps: 4 });
    expect(world.passwords.get('uts_app_b')).toBe('new-password-1');
    expect(world.passwords.get('uts_app_a')).toBe('seed-app-a');
    expect(world.secrets.get('uts_app_b_20261127_030000')).toBe('new-password-1');
    expect(world.configs.app.user).toBe('uts_app_b');
    expect(world.hyperdrivePasswords.get('uts_app_b')).toBe('new-password-1');
    expect(store.stored.state.switchedAt).toEqual({ app: START });
    expect(logs.join('\n')).not.toMatch(/new-password|seed-app/);
    expect(JSON.stringify(store.stored)).not.toMatch(/new-password|seed-app/);
  });

  it('switches the next pool only after the spacing, then alternates back a period later', async () => {
    await run();
    world.now += MINUTE;
    await run();
    // pat is rotated and stored, but its switch waits for 5 minutes after app's.
    expect(job()).toMatchObject({
      phase: 'switching',
      pool: 'pat',
      nextAttemptAt: START + 5 * MINUTE,
    });
    expect(world.configs.pat.user).toBe('uts_pat_a');
    world.now = START + 5 * MINUTE;
    await run();
    expect(world.configs.pat.user).toBe('uts_pat_b');
    world.now += 5 * MINUTE;
    await run();
    expect(world.configs.reader.user).toBe('uts_reader_b');
    world.now += MINUTE;
    expect(await run()).toEqual({ status: 'ran', phase: 'idle', steps: 0 });

    world.now = START + 30 * DAY;
    world.seeds = {};
    await run();
    // a is the idle login now; the first cycle adopted only b's seed, and the seeds are gone.
    expect(job()).toMatchObject({ phase: 'idle' });
    expect(logged('error', 'refused')).toBe(true);
  });
});

describe('the idle login without a password', () => {
  it('waits and alerts when no seed names it', async () => {
    world.seeds = { uts_app_a: 'seed-app-a' };
    expect(await run()).toEqual({ status: 'ran', phase: 'idle', steps: 1 });
    expect(job()).toEqual({ phase: 'idle', nextAttemptAt: START + HOUR });
    expect(world.calls).toEqual(['read:app']);
    expect(logged('error', 'refused')).toBe(true);
  });

  it('retries a minute later when the seed read fails, without starting the cycle', async () => {
    world.seedOverride = {
      status: 'unreachable',
      detail: 'rotation STS bundle unavailable',
    };
    await run();
    expect(job()).toEqual({ phase: 'idle', nextAttemptAt: START + MINUTE });
    expect(store.stored.state.logins).toEqual({});
    expect(logged('warn', 'retry')).toBe(true);
  });

  it('alternates a -> b -> a when both seeds are present', async () => {
    await run();
    expect(world.configs.app.user).toBe('uts_app_b');
    world.now += 5 * MINUTE;
    await run();
    world.now += 5 * MINUTE;
    await run();
    expect([world.configs.pat.user, world.configs.reader.user]).toEqual([
      'uts_pat_b',
      'uts_reader_b',
    ]);
    // app switched longest ago, so it goes first; a's seed lets the job log in as a.
    world.now = START + 30 * DAY;
    await run();
    expect(world.configs.app.user).toBe('uts_app_a');
    expect(world.passwords.get('uts_app_a')).toBe('new-password-4');
    expect(world.hyperdrivePasswords.get('uts_app_a')).toBe('new-password-4');
    expect(world.secrets.get('uts_app_a_20261227_030000')).toBe('new-password-4');
    expect(world.passwords.get('uts_app_b')).toBe('new-password-1');
  });
});

describe('approval pending', () => {
  beforeEach(() => {
    world.approvalPolicy = true;
  });

  it('waits for the change request, checks hourly, alerts once a day after 24 hours, then switches', async () => {
    await run();
    expect(job()).toMatchObject({
      phase: 'awaiting_approval',
      requestedAt: START,
      nextCheckAt: START + HOUR,
    });
    expect(world.configs.app.user).toBe('uts_app_a');

    world.now += 30 * MINUTE;
    expect(await run()).toEqual({ status: 'ran', phase: 'awaiting_approval', steps: 0 });

    world.now = START + HOUR;
    await run();
    expect(job()).toMatchObject({
      phase: 'awaiting_approval',
      lastAlertAt: null,
      nextCheckAt: START + 2 * HOUR,
    });

    world.now = START + DAY;
    await run();
    expect(job()).toMatchObject({ lastAlertAt: START + DAY });
    expect(logs.filter(line => line.includes('approval_overdue'))).toHaveLength(1);
    world.now += HOUR;
    await run();
    expect(logs.filter(line => line.includes('approval_overdue'))).toHaveLength(1);
    world.now = START + 2 * DAY;
    await run();
    expect(logs.filter(line => line.includes('approval_overdue'))).toHaveLength(2);

    world.approve();
    // The approval landed outside the window: the switch waits for 02:00 UTC.
    world.now = START + 2 * DAY + 2 * HOUR;
    await run();
    expect(job()).toMatchObject({ phase: 'switching' });
    const switching = job();
    const waitUntil = switching.phase === 'switching' ? switching.nextAttemptAt : 0;
    expect(new Date(waitUntil).getUTCHours()).toBe(2);
    world.now = waitUntil;
    await run();
    expect(world.configs.app.user).toBe('uts_app_b');
  });

  it('keeps waiting while describe answers missing, and retries sooner when it fails', async () => {
    await run();
    world.now = START + HOUR;
    world.describeOverride = { status: 'unreachable', detail: 'timeout', retryAfterMs: null };
    await run();
    expect(job()).toMatchObject({ phase: 'awaiting_approval', nextCheckAt: START + HOUR + MINUTE });
    expect(logged('warn', 'retry')).toBe(true);
    world.describeOverride = null;
    world.now += MINUTE;
    await run();
    expect(job()).toMatchObject({
      phase: 'awaiting_approval',
      nextCheckAt: START + 2 * HOUR + MINUTE,
    });
  });

  it('asks again under a new name with the same password after 72 hours without the secret', async () => {
    await run();
    const first = 'uts_app_b_20261127_030000';
    expect(world.pendingApprovals.has(first)).toBe(true);
    // The secret admin rejected the request: it never appears.
    world.pendingApprovals.clear();
    world.now = START + 3 * DAY;
    await run();
    const second = 'uts_app_b_20261130_030000';
    expect(logged('error', 'approval_expired')).toBe(true);
    expect(job()).toMatchObject({
      phase: 'awaiting_approval',
      secretName: second,
      requestedAt: START + 3 * DAY,
    });
    expect(world.pendingApprovals.get(second)).toBe('new-password-1');
    expect(world.passwords.get('uts_app_b')).toBe('new-password-1');
    // A late approval of the first name does not count: only this request's name does.
    world.secrets.set(first, 'new-password-1');
    world.now += HOUR;
    await run();
    expect(job()).toMatchObject({ phase: 'awaiting_approval', secretName: second });
    world.approve();
    // 02:00 UTC the next day, inside the switch window.
    world.now = START + 4 * DAY - HOUR;
    await run();
    expect(world.configs.app.user).toBe('uts_app_b');
  });
});

describe('describe missing', () => {
  it('keeps awaiting approval after a lost create answer and does not create it twice', async () => {
    world.createOverride = {
      status: 'unreachable',
      detail: 'timeout',
      retryAfterMs: null,
      mayHaveMutated: true,
    };
    await run();
    expect(job()).toMatchObject({ phase: 'awaiting_approval', nextCheckAt: START + MINUTE });
    // The create landed, but its answer was lost.
    world.secrets.set('uts_app_b_20261127_030000', 'new-password-1');
    world.createOverride = null;
    world.now += MINUTE;
    world.calls = [];
    await run();
    expect(world.calls.filter(call => call.startsWith('create:'))).toEqual([]);
    expect(world.configs.app.user).toBe('uts_app_b');
  });

  it('retries a refused create after an hour with an error', async () => {
    world.createOverride = { status: 'refused', detail: 'manager create answered 403' };
    await run();
    expect(job()).toMatchObject({ phase: 'storing', nextAttemptAt: START + HOUR });
    expect(logged('error', 'refused')).toBe(true);
  });
});

describe('approval policy fault injection', () => {
  const creates = () => world.calls.filter(call => call.startsWith('create:'));
  const lostResponses: ReadonlyArray<{
    label: string;
    response: Extract<SecretWrite, { status: 'unreachable' }>;
  }> = [
    {
      label: '502',
      response: {
        status: 'unreachable',
        detail: 'manager create failed with status 502',
        retryAfterMs: null,
        mayHaveMutated: true,
      },
    },
    {
      label: 'timeout',
      response: {
        status: 'unreachable',
        detail: 'manager request timed out',
        retryAfterMs: null,
        mayHaveMutated: true,
      },
    },
  ];
  const duplicateModes = [
    { label: 'duplicate-allowing', rejectDuplicate: false },
    { label: '400-on-duplicate', rejectDuplicate: true },
  ] as const;

  for (const lost of lostResponses) {
    for (const duplicate of duplicateModes) {
      it(`completes after a lost ${lost.label} create answer with a ${duplicate.label} approval stub`, async () => {
        world.approvalPolicy = true;
        world.rejectDuplicateApproval = duplicate.rejectDuplicate;
        world.lostCreateResponse = lost.response;

        expect(await run()).toEqual({ status: 'ran', phase: 'awaiting_approval', steps: 3 });
        expect(job()).toMatchObject({
          phase: 'awaiting_approval',
          secretName: 'uts_app_b_20261127_030000',
          requestedAt: START,
          nextCheckAt: START + MINUTE,
        });
        expect(creates()).toEqual(['create:uts_app_b_20261127_030000']);
        expect(world.approvalRequests).toEqual(['uts_app_b_20261127_030000']);
        expect(world.pendingApprovals.size).toBe(1);
        expect(logged('error', 'refused')).toBe(false);

        // The next run polls describe instead of creating the same name again.
        world.now += MINUTE;
        await run();
        expect(creates()).toHaveLength(1);
        expect(world.approvalRequests).toHaveLength(1);
        expect(world.pendingApprovals.size).toBe(1);
        expect(job()).toMatchObject({
          phase: 'awaiting_approval',
          nextCheckAt: START + MINUTE + HOUR,
        });
        expect(logged('error', 'refused')).toBe(false);

        world.approve();
        world.now = START + MINUTE + HOUR;
        await run();
        expect(job().phase).toBe('idle');
        expect(world.configs.app.user).toBe('uts_app_b');
        expect(world.secrets.get('uts_app_b_20261127_030000')).toBe('new-password-1');
        expect(creates()).toHaveLength(1);
      });
    }
  }

  it('recovers on expiry under a 400-on-duplicate stub without deadlocking, then completes', async () => {
    world.approvalPolicy = true;
    world.rejectDuplicateApproval = true;
    world.lostCreateResponse = {
      status: 'unreachable',
      detail: 'manager request timed out',
      retryAfterMs: null,
      mayHaveMutated: true,
    };
    await run();
    const first = 'uts_app_b_20261127_030000';
    expect(creates()).toEqual([`create:${first}`]);
    expect(world.pendingApprovals.has(first)).toBe(true);

    world.now = START + 3 * DAY;
    await run();
    const second = 'uts_app_b_20261130_030000';
    expect(logged('error', 'approval_expired')).toBe(true);
    expect(creates()).toEqual([`create:${first}`, `create:${second}`]);
    expect(job()).toMatchObject({
      phase: 'awaiting_approval',
      secretName: second,
      requestedAt: START + 3 * DAY,
      nextCheckAt: START + 3 * DAY + HOUR,
    });
    expect(world.pendingApprovals.get(second)).toBe('new-password-1');
    expect(logged('error', 'refused')).toBe(false);

    world.approve();
    world.now = START + 3 * DAY + HOUR;
    await run();
    expect(job().phase).toBe('idle');
    expect(world.configs.app.user).toBe('uts_app_b');
  });

  it('recovers after a crash following create without issuing a duplicate create', async () => {
    world.approvalPolicy = true;
    world.rejectDuplicateApproval = true;
    let commits = 0;
    store.beforeCommit = () => {
      commits += 1;
      // The post-create commit never lands: the object crashes after the approval request opens.
      if (commits === 4) throw new Error('object reset');
    };
    await expect(run()).rejects.toThrow('object reset');
    expect(store.stored.revision).toBe(3);
    expect(job()).toMatchObject({
      phase: 'awaiting_approval',
      secretName: 'uts_app_b_20261127_030000',
      requestedAt: START,
      nextCheckAt: START + MINUTE,
    });
    expect(creates()).toHaveLength(1);
    expect(world.pendingApprovals.size).toBe(1);

    store.beforeCommit = null;
    world.now += MINUTE;
    await run();
    expect(creates()).toHaveLength(1);
    expect(job()).toMatchObject({
      phase: 'awaiting_approval',
      nextCheckAt: START + MINUTE + HOUR,
    });
    expect(logged('error', 'refused')).toBe(false);

    world.approve();
    world.now = START + MINUTE + HOUR;
    await run();
    expect(job().phase).toBe('idle');
    expect(world.configs.app.user).toBe('uts_app_b');
  });

  it('rolls back to storing on a pre-mutation 429 and retries the same name after Retry-After', async () => {
    world.createOverride = {
      status: 'unreachable',
      detail: 'manager create failed with status 429',
      retryAfterMs: 2 * MINUTE,
    };
    await run();
    expect(job()).toMatchObject({
      phase: 'storing',
      secretName: 'uts_app_b_20261127_030000',
      nextAttemptAt: START + 2 * MINUTE,
    });
    expect(world.secrets.size).toBe(0);
    expect(world.pendingApprovals.size).toBe(0);
    expect(logged('warn', 'retry')).toBe(true);

    world.createOverride = null;
    world.now = START + 2 * MINUTE;
    await run();
    expect(creates()).toEqual([
      'create:uts_app_b_20261127_030000',
      'create:uts_app_b_20261127_030000',
    ]);
    expect(world.secrets.get('uts_app_b_20261127_030000')).toBe('new-password-1');
    expect(world.configs.app.user).toBe('uts_app_b');
  });

  it('keeps a minimum retry backoff when a 429 carries no usable Retry-After', async () => {
    world.createOverride = {
      status: 'unreachable',
      detail: 'manager create failed with status 429',
      retryAfterMs: 0,
    };
    await run();
    expect(job()).toMatchObject({
      phase: 'storing',
      secretName: 'uts_app_b_20261127_030000',
      nextAttemptAt: START + TIMING.retryMs,
    });
  });

  it('stays awaiting approval when a 503 carries a Retry-After header', async () => {
    world.approvalPolicy = true;
    world.lostCreateResponse = {
      status: 'unreachable',
      detail: 'manager create failed with status 503',
      retryAfterMs: 10 * MINUTE,
      mayHaveMutated: true,
    };
    await run();
    expect(job()).toMatchObject({
      phase: 'awaiting_approval',
      secretName: 'uts_app_b_20261127_030000',
      nextCheckAt: START + TIMING.retryMs,
    });
    expect(creates()).toEqual(['create:uts_app_b_20261127_030000']);
    expect(world.pendingApprovals.size).toBe(1);
    expect(logged('error', 'refused')).toBe(false);
  });

  it('caps a long 429 Retry-After at refusedRetryMs', async () => {
    world.createOverride = {
      status: 'unreachable',
      detail: 'manager create failed with status 429',
      retryAfterMs: 2 * HOUR,
    };
    await run();
    expect(job()).toMatchObject({
      phase: 'storing',
      nextAttemptAt: START + TIMING.refusedRetryMs,
    });
  });

  it('rolls back to storing when login fails before the create POST', async () => {
    world.createOverride = {
      status: 'unreachable',
      detail: 'manager login failed with status 502',
      retryAfterMs: null,
    };
    await run();
    expect(job()).toMatchObject({ phase: 'storing', nextAttemptAt: START + MINUTE });
    expect(world.pendingApprovals.size).toBe(0);
  });

  const managerConfig: ManagerConfig = {
    baseUrl: 'https://manager.test',
    projectId: 'project-1',
    environmentSlug: 'production',
    identityId: '00000000-0000-0000-0000-000000000000',
    login: {
      issuer: 'https://uts.test/manager-auth',
      subject: 'uts:production:rotation',
      audience: 'https://eu.infisical.com/identities/00000000-0000-0000-0000-000000000000',
    },
  };
  const signed = async () => ({ status: 'signed' as const, jwt: 'login-jwt' });
  const first = 'uts_app_b_20261127_030000';
  const bodyFaults: Array<{
    label: string;
    response: () => Response;
    event: [level: string, event: string];
    other: [level: string, event: string];
  }> = [
    {
      label: 'truncated 200 body',
      response: () => new Response('{"approval":{"id":"approval-1"', { status: 200 }),
      event: ['warn', 'retry'],
      other: ['error', 'refused'],
    },
    {
      label: 'errored 200 body',
      response: () => {
        const error = new Error('stream reset');
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.error(error);
            },
          }),
          { status: 200 }
        );
      },
      event: ['warn', 'retry'],
      other: ['error', 'refused'],
    },
    {
      label: 'timed-out 200 body',
      response: () => {
        const error = new Error('body timeout');
        error.name = 'TimeoutError';
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.error(error);
            },
          }),
          { status: 200 }
        );
      },
      event: ['warn', 'retry'],
      other: ['error', 'refused'],
    },
    {
      label: 'schema mismatch on 200',
      response: () => Response.json({ unexpected: true }),
      event: ['error', 'refused'],
      other: ['warn', 'retry'],
    },
  ];

  for (const fault of bodyFaults) {
    it(`keeps write-ahead state and never duplicates POSTs on a ${fault.label}`, async () => {
      const requests: string[] = [];
      let approved = false;
      const fetcher: typeof fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        const method = init?.method ?? 'GET';
        requests.push(`${method}:${url.pathname}`);
        if (url.pathname === '/api/v1/auth/jwt-auth/login') {
          return Response.json({ accessToken: 'access-1', expiresIn: 600, tokenType: 'Bearer' });
        }
        if (method === 'GET') {
          return approved
            ? Response.json({ secret: { id: 'secret-1' } })
            : Response.json({ message: 'Secret not found' }, { status: 404 });
        }
        // The create mutated manager state (opened an approval request) before the answer fault.
        return fault.response();
      };
      const client = new ManagerClient(managerConfig, signed, fetcher);
      world.managerOverride = {
        createIdentityStoreSecret: (name, value) => client.createIdentityStoreSecret(name, value),
        describeIdentityStoreSecret: name => client.describeIdentityStoreSecret(name),
      };
      const creates = () => requests.filter(request => request.startsWith('POST:/api/v4/secrets/'));

      expect(await run()).toEqual({
        status: 'ran',
        phase: 'awaiting_approval',
        steps: 3,
      });
      expect(job()).toMatchObject({
        phase: 'awaiting_approval',
        secretName: first,
        requestedAt: START,
        nextCheckAt: START + MINUTE,
      });
      expect(creates()).toEqual([`POST:/api/v4/secrets/${first}`]);
      expect(logged(fault.event[0], fault.event[1])).toBe(true);
      expect(logged(fault.other[0], fault.other[1])).toBe(false);

      // No approval yet: the next run polls describe and never issues a duplicate create POST.
      world.now += MINUTE;
      await run();
      expect(creates()).toHaveLength(1);
      expect(job().phase).toBe('awaiting_approval');

      // Approval lands: the same write-ahead poll completes the cycle without a second POST.
      approved = true;
      world.now += HOUR;
      await run();
      expect(job().phase).toBe('idle');
      expect(world.configs.app.user).toBe('uts_app_b');
      expect(creates()).toHaveLength(1);
    });
  }

  it('drops the run without creating when another writer commits during describe', async () => {
    world.describeHook = () => {
      world.describeHook = null;
      store.stored = {
        revision: store.stored.revision + 1,
        state: { ...store.stored.state, job: { phase: 'idle', nextAttemptAt: START + DAY } },
      };
    };
    expect(await run()).toEqual({ status: 'stale', phase: 'awaiting_approval' });
    expect(creates()).toEqual([]);
    expect(world.secrets.size).toBe(0);
    expect(world.pendingApprovals.size).toBe(0);
    expect(store.stored.revision).toBe(3);
    expect(job()).toEqual({ phase: 'idle', nextAttemptAt: START + DAY });
    expect(logged('warn', 'stale_result')).toBe(true);
  });
});

describe('ALTER failed', () => {
  it('keeps the pending password and retries a minute later when the store is unreachable', async () => {
    world.alterOverride = { status: 'unreachable', detail: 'connection failed' };
    await run();
    const first = job();
    expect(first).toMatchObject({ phase: 'altering', nextAttemptAt: START + MINUTE });
    world.alterOverride = null;
    world.now += MINUTE;
    await run();
    // The same pending password was used, not a new one.
    expect(world.passwords.get('uts_app_b')).toBe('new-password-1');
    expect(world.configs.app.user).toBe('uts_app_b');
  });

  it('retries a refused ALTER an hour later with an error', async () => {
    world.alterOverride = { status: 'refused', detail: 'SQLSTATE 42501' };
    await run();
    expect(job()).toMatchObject({ phase: 'altering', nextAttemptAt: START + HOUR });
    expect(logged('error', 'refused')).toBe(true);
  });

  it('marks the login lost when neither password logs in, and resumes from a restored seed', async () => {
    world.passwords.set('uts_app_b', 'changed-outside');
    await run();
    expect(job()).toMatchObject({ phase: 'lost', login: 'uts_app_b', since: START });
    expect(logged('error', 'login_lost')).toBe(true);

    world.now = START + HOUR;
    world.seeds = {};
    await run();
    expect(job()).toMatchObject({ phase: 'lost', nextCheckAt: START + 2 * HOUR });

    // 02:00 UTC the next day, so the switch after the recovery falls inside the window.
    world.now = START + 23 * HOUR;
    world.seeds = { uts_app_b: 'changed-outside' };
    await run();
    expect(world.passwords.get('uts_app_b')).toBe('new-password-1');
    expect(world.configs.app.user).toBe('uts_app_b');
  });

  it('waits when the primary config cannot be read', async () => {
    await advance(store.stored.state, world.ports(), TIMING).then(async step => {
      await store.commit(0, step.state);
    });
    world.readOverride = { status: 'unreachable', detail: 'cloudflare GET answered 503' };
    await run();
    expect(job()).toMatchObject({ phase: 'altering', nextAttemptAt: START + MINUTE });
  });
});

describe('Hyperdrive switch failed', () => {
  it('keeps the cycle in switching and retries; the login in use keeps serving', async () => {
    world.switchOverride = { status: 'unreachable', detail: 'cloudflare PATCH answered 502' };
    await run();
    expect(job()).toMatchObject({ phase: 'switching', nextAttemptAt: START + MINUTE });
    expect(world.configs.app.user).toBe('uts_app_a');
    expect(store.stored.state.switchedAt).toEqual({});
    world.switchOverride = null;
    world.now += MINUTE;
    await run();
    expect(world.configs.app.user).toBe('uts_app_b');
  });

  it('treats a switch that landed before its answer was lost as done', async () => {
    world.switchOverride = { status: 'unreachable', detail: 'cloudflare request failed' };
    await run();
    world.configs.app = origin('uts_app_b');
    world.switchOverride = null;
    world.now += MINUTE;
    world.calls = [];
    await run();
    expect(world.calls).toEqual(['read:app']);
    expect(store.stored.state.switchedAt).toEqual({ app: START + MINUTE });
  });

  it('refuses a config that uses a login outside its pair', async () => {
    world.configs.app = origin('postgres');
    await run();
    expect(job()).toEqual({ phase: 'idle', nextAttemptAt: START + HOUR });
    expect(world.calls).toEqual(['read:app']);
  });
});

describe('Hyperdrive response fault injection', () => {
  const faults: ReadonlyArray<{ label: string; fault: StubFault; detail: string }> = [
    { label: 'truncated JSON', fault: 'truncated', detail: 'config response truncated' },
    { label: 'mid-body timeout', fault: 'timeout', detail: 'cloudflare request timed out' },
    { label: 'stream reset', fault: 'reset', detail: 'cloudflare request failed' },
  ];

  for (const { label, fault, detail } of faults) {
    it(`retries a ${label} on the config read a minute later and recovers`, async () => {
      const stub = await startHyperdriveStub({
        initialUser: 'uts_app_a',
        getFault: call => (call === 1 ? fault : undefined),
      });
      expect(await runRotation(store, stub.ports(world), TIMING)).toEqual({
        status: 'ran',
        phase: 'idle',
        steps: 1,
      });
      expect(job()).toEqual({ phase: 'idle', nextAttemptAt: START + MINUTE });
      expect(stub.requests).toEqual(['GET']);
      expect(logged('warn', 'retry')).toBe(true);
      expect(logged('error', 'refused')).toBe(false);
      expect(logs.some(line => line.includes(detail))).toBe(true);

      world.now += MINUTE;
      expect(await runRotation(store, stub.ports(world), TIMING)).toEqual({
        status: 'ran',
        phase: 'idle',
        steps: 4,
      });
      expect(stub.patchCount).toBe(1);
      expect(store.stored.state.switchedAt).toEqual({ app: START + MINUTE });
      expect(logged('error', 'refused')).toBe(false);
    });

    it(`retries a ${label} on the post-PATCH read without a duplicate PATCH and recovers`, async () => {
      const stub = await startHyperdriveStub({
        initialUser: 'uts_app_a',
        getFault: call => (call === 4 ? fault : undefined),
      });
      expect(await runRotation(store, stub.ports(world), TIMING)).toEqual({
        status: 'ran',
        phase: 'switching',
        steps: 4,
      });
      expect(job()).toMatchObject({
        phase: 'switching',
        pool: 'app',
        login: 'uts_app_b',
        nextAttemptAt: START + MINUTE,
      });
      expect(stub.patchCount).toBe(1);
      expect(logged('warn', 'retry')).toBe(true);
      expect(logged('error', 'refused')).toBe(false);
      expect(logs.some(line => line.includes(detail))).toBe(true);

      world.now += MINUTE;
      expect(await runRotation(store, stub.ports(world), TIMING)).toEqual({
        status: 'ran',
        phase: 'idle',
        steps: 1,
      });
      expect(stub.patchCount).toBe(1);
      expect(store.stored.state.switchedAt).toEqual({ app: START + MINUTE });
    });
  }
});

describe('partial progress', () => {
  it('resumes after a crash that followed a successful ALTER without changing the password again', async () => {
    let commits = 0;
    store.beforeCommit = () => {
      commits += 1;
      // The second commit (altering -> storing) never happens: the object was reset after ALTER.
      if (commits === 2) throw new Error('object reset');
    };
    await expect(run()).rejects.toThrow('object reset');
    expect(job().phase).toBe('altering');
    expect(world.passwords.get('uts_app_b')).toBe('new-password-1');

    store.beforeCommit = null;
    world.calls = [];
    await run();
    expect(world.calls).toContain('alter:uts_app_b');
    expect(world.passwords.get('uts_app_b')).toBe('new-password-1');
    expect(world.secrets.get('uts_app_b_20261127_030000')).toBe('new-password-1');
    expect(world.configs.app.user).toBe('uts_app_b');
  });
});

describe('a late result', () => {
  it('does not overwrite state another run committed first', async () => {
    store.beforeCommit = () => {
      // Another writer commits while this run waits on the network.
      store.beforeCommit = null;
      store.stored = {
        revision: store.stored.revision + 1,
        state: { ...store.stored.state, job: { phase: 'idle', nextAttemptAt: START + DAY } },
      };
    };
    expect(await run()).toEqual({ status: 'stale', phase: 'altering' });
    expect(store.stored).toEqual({
      revision: 1,
      state: { logins: {}, switchedAt: {}, job: { phase: 'idle', nextAttemptAt: START + DAY } },
    });
    expect(logged('warn', 'stale_result')).toBe(true);
  });
});

describe('timing', () => {
  it('finds the next off-peak window', () => {
    expect(nextSwitchWindow(START, TIMING)).toBe(START);
    expect(nextSwitchWindow(Date.UTC(2026, 10, 27, 1, 30), TIMING)).toBe(Date.UTC(2026, 10, 27, 2));
    expect(nextSwitchWindow(Date.UTC(2026, 10, 27, 5, 0), TIMING)).toBe(Date.UTC(2026, 10, 28, 2));
    expect(nextSwitchWindow(Date.UTC(2026, 10, 27, 23, 0), TIMING)).toBe(Date.UTC(2026, 10, 28, 2));
  });

  it('shortens every development wait to the period and has no window', () => {
    expect(developmentTiming(2000)).toEqual({
      periodMs: 2000,
      switchSpacingMs: 2000,
      approvalCheckMs: 2000,
      approvalAlertMs: 48_000,
      approvalExpiryMs: 144_000,
      retryMs: 2000,
      refusedRetryMs: 2000,
      offPeakUtcHours: null,
    });
  });
});

describe('the pinned origins', () => {
  it('refuses the ALTER when the primary config points at another host, and sends no password', async () => {
    world.configs.app = { ...origin('uts_app_a'), host: 'attacker.example.test' };
    await run();
    expect(job()).toMatchObject({ phase: 'altering', nextAttemptAt: START + HOUR });
    expect(world.calls.filter(call => call.startsWith('alter:'))).toEqual([]);
    expect(logs.some(line => line.includes('config origin differs from the pinned origin'))).toBe(
      true
    );
  });

  it('refuses the PATCH when the pool config moved to another database before the switch', async () => {
    world.switchOverride = { status: 'unreachable', detail: 'cloudflare request failed' };
    await run();
    expect(job()).toMatchObject({ phase: 'switching' });
    world.switchOverride = null;
    world.configs.app = { ...origin('uts_app_a'), database: 'other' };
    world.now += MINUTE;
    world.calls = [];
    await run();
    expect(world.calls).toEqual(['read:app']);
    expect(job()).toMatchObject({ phase: 'switching', nextAttemptAt: START + MINUTE + HOUR });
  });

  it('compares host, port and database exactly, and admits only loopback for a loopback pin', () => {
    const target = { host: 'db.example.test', port: 5432, database: 'postgres' };
    expect(originMatches(PINNED, target)).toBe(true);
    expect(originMatches(PINNED, { ...target, port: 6543 })).toBe(false);
    for (const host of ['127.0.0.1', 'localhost']) {
      expect(isLoopbackHost(host)).toBe(true);
      expect(originMatches({ kind: 'loopback' }, { ...target, host })).toBe(true);
      expect(directClientConfig({ ...target, host }, 'login').ssl).toBe(false);
    }
    for (const host of ['db.example.test', 'localhost.example.test', '192.0.2.1', '::1', '']) {
      expect(isLoopbackHost(host)).toBe(false);
      expect(originMatches({ kind: 'loopback' }, { ...target, host })).toBe(false);
      expect(directClientConfig({ ...target, host }, 'login').ssl).toEqual({
        rejectUnauthorized: true,
      });
    }
  });
});

describe('a run with nothing due', () => {
  it('is recognised before any client is built', async () => {
    expect(isDue(INITIAL_ROTATION.state, TIMING, START)).toBe(true);
    world.approvalPolicy = true;
    await run();
    expect(isDue(store.stored.state, TIMING, START + MINUTE)).toBe(false);
    expect(isDue(store.stored.state, TIMING, START + HOUR)).toBe(true);
    const allSwitched: RotationState = {
      logins: {},
      switchedAt: { app: START, pat: START, reader: START },
      job: { phase: 'idle', nextAttemptAt: 0 },
    };
    expect(isDue(allSwitched, TIMING, START + DAY)).toBe(false);
    expect(isDue(allSwitched, TIMING, START + 30 * DAY)).toBe(true);
  });

  it('uses the stored state loaded for the due check without reading it again', async () => {
    const loaded = await store.load();
    store.loads = 0;
    const result = await runRotation(store, world.ports(), TIMING, loaded);
    expect(result).toEqual({ status: 'ran', phase: 'idle', steps: 4 });
    expect(store.loads).toBe(0);
  });
});

describe('the vault', () => {
  it('opens only what it sealed for the same login', async () => {
    const sealed = await vault.seal('uts_app_a', 'secret-value');
    expect(await vault.open('uts_app_a', sealed)).toBe('secret-value');
    await expect(vault.open('uts_app_b', sealed)).rejects.toThrow();
    const other = await Vault.adopt(await createVaultKey());
    await expect(other.open('uts_app_a', sealed)).rejects.toThrow();
  });
});
