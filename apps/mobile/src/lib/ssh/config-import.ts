import { type SSH_AUTH_METHODS } from '@/lib/persist/schema';

import {
  type ExistingJumpHost,
  FORWARD_COLUMNS,
  HOST_COLUMNS,
  insertRows,
  jumpOrderOf,
  type ParsedHost,
  prepareForwards,
} from './config-import-write';
import { requireAccountId, type SqlValue, type SshDatabase } from './database';
import { SshForwardConflictError } from './forwards';
import { hostInputSchema, type SshHost, SshJumpHostCycleError } from './hosts';
import { newId } from './id';
import { jumpChainsEnd, MAX_IMPORT_ROWS } from './import-limits';
import {
  forwardsOf,
  isRepeatableDirective,
  type SshConfigForwardDraft,
} from './ssh-config-forward';
import { parseSshConfig, type SshConfigBlock, type SshConfigEntry } from './ssh-config-parse';

type SshAuthMethod = (typeof SSH_AUTH_METHODS)[number];

/** Something the preview says about a host before it is imported. */
export type SshConfigWarning =
  | { kind: 'needsKey'; identityFile: string }
  | { kind: 'jumpHostMissing'; target: string }
  | { kind: 'jumpHostMultiHop' }
  | { kind: 'jumpHostCycle'; target: string }
  | { kind: 'forwardUnsupported'; directive: string };

export type SshConfigHostDraft = Readonly<{
  alias: string;
  hostname: string;
  port: number;
  username: string;
  authMethod: SshAuthMethod;
  /** The `IdentityFile` the config names, which the app cannot import. */
  identityFile: string | null;
  /** The jump target: an alias of this batch, or a label of an existing host. */
  jumpTarget: string | null;
  /** The existing host a jump target already names, when it names one. */
  jumpHostId: string | null;
  forwards: readonly SshConfigForwardDraft[];
  warnings: readonly SshConfigWarning[];
}>;

type SshConfigSkipReason = 'noUsername' | 'invalidPort';

export type SshConfigSkippedHost = Readonly<{ alias: string; reason: SshConfigSkipReason }>;

export type SshConfigPlan = Readonly<{
  hosts: readonly SshConfigHostDraft[];
  skipped: readonly SshConfigSkippedHost[];
  /** The order the first imported host takes, after every host already stored. */
  startSortOrder: number;
}>;

const WILDCARD_PATTERN = /[*?[]/;

/** The longest config text the importer reads, in characters. */
export const MAX_SSH_CONFIG_CHARACTERS = 256 * 1024;
/** The directives a config may spread over its hosts. */
const MAX_HOST_DIRECTIVES = 20_000;

/** A config past the limits of an import. */
export class SshConfigTooLargeError extends Error {
  override readonly name = 'SshConfigTooLargeError';
}

type MergedHost = { alias: string; entries: SshConfigEntry[]; keys: Set<string> };

function firstValue(entries: readonly SshConfigEntry[], key: string): string | null {
  return entries.find(entry => entry.key === key)?.value ?? null;
}

function portOf(text: string): number | null {
  const value = Number(text.trim());
  return Number.isInteger(value) && value >= 1 && value <= 65535 ? value : null;
}

/**
 * Adds the block's directives to one alias, keeping every repeatable line and
 * the first value of every other directive.
 */
function mergeEntriesInto(target: MergedHost, entries: readonly SshConfigEntry[]): void {
  for (const entry of entries) {
    if (isRepeatableDirective(entry.key) || !target.keys.has(entry.key)) {
      target.keys.add(entry.key);
      target.entries.push(entry);
    }
  }
}

/**
 * One `Host` line per pattern that is not a wildcard, with the directives of
 * every later block naming the same alias folded in. OpenSSH resolves a host's
 * own blocks by the first value each directive has, so the first one wins;
 * directives a block may repeat keep every line.
 */
function mergeHostBlocks(blocks: readonly SshConfigBlock[]): Map<string, MergedHost> {
  const merged = new Map<string, MergedHost>();
  let directives = 0;
  for (const block of blocks) {
    const patterns = block.kind === 'host' ? block.patterns : [];
    for (const pattern of patterns) {
      if (!WILDCARD_PATTERN.test(pattern)) {
        const key = pattern.toLowerCase();
        const target = merged.get(key) ?? { alias: pattern, entries: [], keys: new Set() };
        merged.set(key, target);
        const before = target.entries.length;
        mergeEntriesInto(target, block.entries);
        directives += target.entries.length - before;
        if (merged.size > MAX_IMPORT_ROWS || directives > MAX_HOST_DIRECTIVES) {
          throw new SshConfigTooLargeError();
        }
      }
    }
  }
  return merged;
}

/** The host part of a ProxyJump target, without its `user@` or `:port`. */
function jumpHostKey(target: string): string {
  const hostPart = target.slice(target.lastIndexOf('@') + 1);
  const bracketed = /^\[([^\]]+)]/.exec(hostPart);
  return (bracketed?.[1] ?? hostPart.split(':')[0] ?? '').toLowerCase();
}

type JumpResolution = Readonly<{
  target: string | null;
  hostId: string | null;
  warnings: readonly SshConfigWarning[];
}>;

function resolveJump(
  value: string | null,
  batch: ReadonlyMap<string, string>,
  existingByLabel: ReadonlyMap<string, SshHost>
): JumpResolution {
  const trimmed = value?.trim() ?? '';
  if (trimmed.length === 0 || trimmed.toLowerCase() === 'none') {
    return { target: null, hostId: null, warnings: [] };
  }
  const hops = trimmed
    .split(',')
    .map(hop => hop.trim())
    .filter(hop => hop.length > 0);
  const target = hops[0] ?? '';
  const warnings: SshConfigWarning[] = hops.length > 1 ? [{ kind: 'jumpHostMultiHop' }] : [];
  const key = jumpHostKey(target);
  const batchAlias = batch.get(key);
  if (batchAlias !== undefined) {
    return { target: batchAlias, hostId: null, warnings };
  }
  const existing = existingByLabel.get(key);
  if (existing) {
    return { target: existing.label, hostId: existing.id, warnings };
  }
  return {
    target: null,
    hostId: null,
    warnings: [...warnings, { kind: 'jumpHostMissing', target }],
  };
}

/** Whether `kept`'s chain of accepted jumps already walks from `start` to `goal`. */
function chainReaches(kept: ReadonlyMap<string, string>, start: string, goal: string): boolean {
  const seen = new Set<string>();
  let current: string | null = start;
  while (current !== null && !seen.has(current)) {
    if (current === goal) {
      return true;
    }
    seen.add(current);
    current = kept.get(current) ?? null;
  }
  return false;
}

/**
 * Drops a jump that would loop inside this batch. Drafts are read in file order
 * and a jump is kept only while the jumps already kept do not walk back to the
 * host that names it, so one side of a mutual jump keeps its route and the
 * other is reported instead of failing the whole import in the store.
 */
function withResolvedJumps(drafts: readonly SshConfigHostDraft[]): SshConfigHostDraft[] {
  const kept = new Map<string, string>();
  const resolved: SshConfigHostDraft[] = [];
  for (const draft of drafts) {
    const target = draft.jumpTarget?.toLowerCase() ?? null;
    const own = draft.alias.toLowerCase();
    if (target !== null && chainReaches(kept, target, own)) {
      resolved.push({
        ...draft,
        jumpTarget: null,
        jumpHostId: null,
        warnings: [...draft.warnings, { kind: 'jumpHostCycle', target: draft.jumpTarget ?? '' }],
      });
    } else {
      if (target !== null) {
        kept.set(own, target);
      }
      resolved.push(draft);
    }
  }
  return resolved;
}

/**
 * Whether every draft's route ends inside the depth a stored host may have. A
 * route can leave the config for a host already stored, so that host's own jumps
 * count too.
 */
function draftRoutesEnd(
  drafts: readonly SshConfigHostDraft[],
  existing: readonly SshHost[]
): boolean {
  const drafted = new Set(drafts.map(draft => draft.alias.toLowerCase()));
  const jumps = new Map(existing.map(host => [host.id, host.jumpHostId]));
  const starts: string[] = [];
  for (const draft of drafts) {
    const target = draft.jumpTarget?.toLowerCase();
    const start = `draft:${draft.alias.toLowerCase()}`;
    starts.push(start);
    jumps.set(
      start,
      target !== undefined && drafted.has(target) ? `draft:${target}` : draft.jumpHostId
    );
  }
  return jumpChainsEnd(jumps, starts);
}

/**
 * The hosts a config file describes, in file order, with everything the
 * preview needs to explain what it will and will not import.
 *
 * A `Host` line naming several patterns stores each pattern that is not a
 * wildcard; a wildcard names a rule for many hosts rather than one host to
 * keep. Directives before the first `Host` line are defaults for every host.
 *
 * Throws {@link SshConfigTooLargeError} for a config past the import's limits.
 */
export function planSshConfigImport(text: string, existing: readonly SshHost[]): SshConfigPlan {
  if (text.length > MAX_SSH_CONFIG_CHARACTERS) {
    throw new SshConfigTooLargeError();
  }
  const blocks = parseSshConfig(text);
  const globals = blocks.flatMap(block => (block.kind === 'global' ? block.entries : []));
  const merged = mergeHostBlocks(blocks);
  const existingByLabel = new Map(existing.map(host => [host.label.toLowerCase(), host]));
  const batch = new Map([...merged].map(([key, host]) => [key, host.alias]));
  const drafts: SshConfigHostDraft[] = [];
  const skipped: SshConfigSkippedHost[] = [];

  function draftOf(alias: string, entries: readonly SshConfigEntry[]): SshConfigHostDraft | null {
    const username = (firstValue(entries, 'user') ?? firstValue(globals, 'user') ?? '').trim();
    if (username.length === 0) {
      skipped.push({ alias, reason: 'noUsername' });
      return null;
    }
    const port = portOf(firstValue(entries, 'port') ?? firstValue(globals, 'port') ?? '22');
    if (port === null) {
      skipped.push({ alias, reason: 'invalidPort' });
      return null;
    }
    const identityFile = firstValue(entries, 'identityfile') ?? firstValue(globals, 'identityfile');
    const jump = resolveJump(firstValue(entries, 'proxyjump'), batch, existingByLabel);
    const { forwards, failed } = forwardsOf(entries);
    const warnings: SshConfigWarning[] = [...jump.warnings];
    if (identityFile !== null) {
      warnings.push({ kind: 'needsKey', identityFile });
    }
    for (const directive of failed) {
      warnings.push({ kind: 'forwardUnsupported', directive });
    }
    return {
      alias,
      hostname: (firstValue(entries, 'hostname') ?? alias).trim(),
      port,
      username,
      authMethod: identityFile === null ? 'password' : 'key',
      identityFile,
      jumpTarget: jump.target,
      jumpHostId: jump.hostId,
      forwards,
      warnings,
    };
  }

  for (const { alias, entries } of merged.values()) {
    const draft = draftOf(alias, entries);
    if (draft !== null) {
      drafts.push(draft);
    }
  }

  if (drafts.reduce((count, draft) => count + draft.forwards.length, 0) > MAX_IMPORT_ROWS) {
    throw new SshConfigTooLargeError();
  }

  const hosts = withResolvedJumps(drafts);
  if (!draftRoutesEnd(hosts, existing)) {
    throw new SshConfigTooLargeError();
  }

  let startSortOrder = 0;
  for (const host of existing) {
    startSortOrder = Math.max(startSortOrder, host.sortOrder + 1);
  }

  return { hosts, skipped, startSortOrder };
}

export type SshConfigImportResult = Readonly<{ hosts: SshHost[]; forwardCount: number }>;

type PreparedHost = Readonly<{
  id: string;
  draft: SshConfigHostDraft;
  index: number;
  parsed: ParsedHost;
  jumpHostId: string | null;
}>;

/**
 * Writes the checked hosts, their jumps and their forwards as one transaction:
 * a config that fails partway leaves the store exactly as it was. Hosts are
 * validated and resolved first, then inserted in jump order with chunked
 * multi-row inserts, so the returned rows describe what was stored without
 * reading each row back.
 */
export function importSshConfig(
  db: SshDatabase,
  plan: SshConfigPlan,
  at: number = Date.now()
): SshConfigImportResult {
  const results: SshConfigImportResult[] = [];
  db.withTransactionSync(() => {
    const accountId = requireAccountId(db);
    const parsedHosts = plan.hosts.map((draft, index) => {
      const parsed = hostInputSchema.parse({
        label: draft.alias,
        hostname: draft.hostname,
        port: draft.port,
        username: draft.username,
        authMethod: draft.authMethod,
        sortOrder: plan.startSortOrder + index,
      });
      return { id: newId(), draft, index, parsed };
    });

    const batchIds = new Map<string, string>();
    for (const host of parsedHosts) {
      batchIds.set(host.draft.alias.toLowerCase(), host.id);
    }

    const needsExistingHosts = parsedHosts.some(host => {
      const target = host.draft.jumpTarget;
      if (target === null) {
        return host.draft.jumpHostId !== null;
      }
      return !batchIds.has(target.toLowerCase());
    });
    const existingRows = needsExistingHosts
      ? db.getAllSync<ExistingJumpHost>(
          'select id, label, jump_host_id as jumpHostId from ssh_hosts where account_id = ?',
          [accountId]
        )
      : [];
    const existingById = new Map(existingRows.map(host => [host.id, host]));
    const existingByLabel = new Map(existingRows.map(host => [host.label.toLowerCase(), host]));

    const preparedHosts: PreparedHost[] = parsedHosts.map(host => {
      const target = host.draft.jumpTarget;
      let jumpHostId: string | null = null;
      if (target !== null) {
        const batchId = batchIds.get(target.toLowerCase());
        if (batchId !== undefined) {
          jumpHostId = batchId;
        } else if (host.draft.jumpHostId !== null) {
          if (!existingById.has(host.draft.jumpHostId)) {
            throw new Error(
              `ssh_hosts: jump host ${host.draft.jumpHostId} is not stored for this account`
            );
          }
          jumpHostId = host.draft.jumpHostId;
        } else {
          const existing = existingByLabel.get(target.toLowerCase());
          if (existing === undefined) {
            throw new Error(`ssh_hosts: jump host ${target} is not stored for this account`);
          }
          jumpHostId = existing.id;
        }
      } else if (host.draft.jumpHostId !== null) {
        if (!existingById.has(host.draft.jumpHostId)) {
          throw new Error(
            `ssh_hosts: jump host ${host.draft.jumpHostId} is not stored for this account`
          );
        }
        jumpHostId = host.draft.jumpHostId;
      }
      return { id: host.id, draft: host.draft, index: host.index, parsed: host.parsed, jumpHostId };
    });

    const batchJumps = new Map(preparedHosts.map(host => [host.id, host.jumpHostId]));
    const existingJumps = new Map(existingRows.map(host => [host.id, host.jumpHostId]));
    for (const host of preparedHosts) {
      const seen = new Set<string>();
      let current = host.jumpHostId;
      while (current !== null && !seen.has(current)) {
        if (current === host.id) {
          throw new SshJumpHostCycleError(`ssh_hosts: ${host.id} cannot jump through itself`);
        }
        seen.add(current);
        current = batchJumps.has(current)
          ? (batchJumps.get(current) ?? null)
          : (existingJumps.get(current) ?? null);
      }
    }

    const insertionOrder = jumpOrderOf(preparedHosts);
    if (insertionOrder.length !== preparedHosts.length) {
      throw new SshJumpHostCycleError('ssh_hosts: imported jump hosts form a cycle');
    }

    const preparedForwards = prepareForwards(preparedHosts);

    const hostRows: SqlValue[][] = insertionOrder.map(host => [
      host.id,
      accountId,
      host.parsed.label,
      host.parsed.hostname,
      host.parsed.port,
      host.parsed.username,
      host.parsed.authMethod,
      host.parsed.password,
      host.parsed.keyId,
      host.jumpHostId,
      Number(host.parsed.tmuxAttach),
      host.parsed.tmuxSessionName,
      host.parsed.sortOrder,
      at,
      at,
      host.parsed.lastConnectedAt,
    ]);
    insertRows(db, { table: 'ssh_hosts', columns: HOST_COLUMNS, rows: hostRows });

    const forwardRows: SqlValue[][] = preparedForwards.map(forward => [
      forward.id,
      accountId,
      forward.hostId,
      forward.direction,
      forward.bindHost,
      forward.bindPort,
      forward.destinationHost,
      forward.destinationPort,
      Number(forward.autoStart),
      forward.label,
    ]);
    try {
      insertRows(db, { table: 'ssh_forwards', columns: FORWARD_COLUMNS, rows: forwardRows });
    } catch (error) {
      if (error instanceof Error && error.message.includes('UNIQUE constraint failed')) {
        throw new SshForwardConflictError(error.message);
      }
      throw error;
    }

    const hosts: SshHost[] = preparedHosts.map(host => ({
      id: host.id,
      label: host.parsed.label,
      hostname: host.parsed.hostname,
      port: host.parsed.port,
      username: host.parsed.username,
      authMethod: host.parsed.authMethod,
      password: host.parsed.password,
      keyId: host.parsed.keyId,
      jumpHostId: host.jumpHostId,
      tmuxAttach: host.parsed.tmuxAttach,
      tmuxSessionName: host.parsed.tmuxSessionName,
      sortOrder: host.parsed.sortOrder,
      createdAt: at,
      updatedAt: at,
      lastConnectedAt: host.parsed.lastConnectedAt,
    }));
    results.push({ hosts, forwardCount: preparedForwards.length });
  });
  const result = results[0];
  if (result === undefined) {
    throw new Error('ssh import: the transaction produced no result');
  }
  return result;
}
