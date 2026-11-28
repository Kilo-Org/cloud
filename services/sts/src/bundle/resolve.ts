import {
  isSettingName,
  isSettingValue,
  type SettingName,
  type SettingRefusalReason,
} from '@kilocode/sts-contracts';
import { z } from 'zod';
import type { ManagerEntry } from '../infisical/client';
import type { BundleSecrets, BundleSettings } from '../types';

export type RefusedReference = { path: string; name: string; version: number };

/** What the refresher keeps of one folder: the entries it will serve and the refused references. */
export type FolderCopy = { entries: ManagerEntry[]; refused: RefusedReference[] };

export const FolderCopySchema: z.ZodType<FolderCopy> = z.strictObject({
  entries: z.array(
    z.strictObject({
      path: z.string(),
      name: z.string(),
      id: z.string(),
      version: z.number().int().nonnegative(),
      value: z.string(),
    })
  ),
  refused: z.array(
    z.strictObject({ path: z.string(), name: z.string(), version: z.number().int().nonnegative() })
  ),
});

/** The kilo project uses no secret references, so a value in reference syntax is refused (design 4.2). */
const REFERENCE_PREFIX = '${';

function entryKey(entry: { path: string; name: string }): string {
  return `${entry.path}\n${entry.name}`;
}

/**
 * Applies the reference rule to a fresh folder read. A refused value keeps the last good copy of
 * that one secret, or drops the secret when there is none. `newlyRefused` lists refusals the
 * previous copy did not already report, so each one alerts once.
 */
export function acceptFolderRead(
  fresh: ManagerEntry[],
  previous: FolderCopy | null
): { copy: FolderCopy; newlyRefused: Array<RefusedReference & { keptLastGood: boolean }> } {
  const previousEntries = new Map(previous?.entries.map(entry => [entryKey(entry), entry]));
  const previousRefused = new Set(
    previous?.refused.map(entry => `${entryKey(entry)}\n${entry.version}`)
  );
  const entries: ManagerEntry[] = [];
  const refused: RefusedReference[] = [];
  const newlyRefused: Array<RefusedReference & { keptLastGood: boolean }> = [];
  for (const entry of fresh) {
    if (!entry.value.startsWith(REFERENCE_PREFIX)) {
      entries.push(entry);
      continue;
    }
    const reference = { path: entry.path, name: entry.name, version: entry.version };
    refused.push(reference);
    const lastGood = previousEntries.get(entryKey(entry));
    if (lastGood !== undefined) entries.push(lastGood);
    if (!previousRefused.has(`${entryKey(entry)}\n${entry.version}`)) {
      newlyRefused.push({ ...reference, keptLastGood: lastGood !== undefined });
    }
  }
  return { copy: { entries, refused }, newlyRefused };
}

/**
 * Resolves each name a workload's policy grants: its own folder first (`/workloads/<workload>`, or
 * `/ci/<workload>` for a GitHub policy), then `/shared` (design 4.2). Secrets in deeper folders are
 * never served. `own` is the copy of the root folder that holds `ownPath`.
 */
export function resolveWorkloadSecrets(
  ownPath: string,
  names: readonly string[],
  own: FolderCopy,
  shared: FolderCopy
): { secrets: BundleSecrets; missing: string[] } {
  const ownEntries = new Map<string, ManagerEntry>();
  for (const entry of own.entries) {
    if (entry.path === ownPath) ownEntries.set(entry.name, entry);
  }
  const common = new Map<string, ManagerEntry>();
  for (const entry of shared.entries) {
    if (entry.path === '/shared') common.set(entry.name, entry);
  }
  const secrets: BundleSecrets = {};
  const missing: string[] = [];
  for (const name of names) {
    const entry = ownEntries.get(name) ?? common.get(name);
    if (entry === undefined) missing.push(name);
    else secrets[name] = { value: entry.value, version: entry.version, id: entry.id };
  }
  return { secrets, missing };
}

/** The folder of one workload's settings (`/workloads/<workload>/settings/<NAME>`). */
export function settingsPath(workload: string): string {
  return `/workloads/${workload}/settings`;
}

type SettingVerdict =
  | { kind: 'valid'; name: SettingName }
  | { kind: 'refused'; reason: SettingRefusalReason };

/** Whether STS delivers one settings entry to a workload whose policy lists `listed`. */
function settingVerdict(entry: ManagerEntry, listed: readonly SettingName[]): SettingVerdict {
  const name = entry.name;
  if (!isSettingName(name)) return { kind: 'refused', reason: 'unknown_name' };
  if (!listed.includes(name)) return { kind: 'refused', reason: 'not_in_policy' };
  if (!isSettingValue(name, entry.value)) return { kind: 'refused', reason: 'invalid_value' };
  return { kind: 'valid', name };
}

/**
 * The settings a workload's policy lists that its settings folder holds with a value of that name.
 * Every other entry is dropped; `settingChanges` reports it. Settings never come from `/shared`,
 * and no settings entry is ever a secret: `resolveWorkloadSecrets` reads the workload folder only.
 */
export function resolveWorkloadSettings(
  workload: string,
  listed: readonly SettingName[],
  own: FolderCopy
): BundleSettings {
  const settings: BundleSettings = {};
  if (listed.length === 0) return settings;
  const path = settingsPath(workload);
  for (const entry of own.entries) {
    if (entry.path !== path) continue;
    const verdict = settingVerdict(entry, listed);
    if (verdict.kind === 'valid') {
      settings[verdict.name] = { value: entry.value, version: entry.version, id: entry.id };
    }
  }
  return settings;
}

/** `absent` stands for a setting the workload is not delivered. */
export const ABSENT_SETTING = 'absent';

export type SettingChange =
  | { kind: 'changed'; workload: string; name: string; old: string; new: string; version: number }
  | {
      kind: 'refused';
      workload: string;
      name: string;
      version: number;
      reason: SettingRefusalReason;
    };

function settingsEntries(copy: FolderCopy | null, path: string): Map<string, ManagerEntry> {
  const entries = new Map<string, ManagerEntry>();
  for (const entry of copy?.entries ?? []) {
    if (entry.path === path) entries.set(entry.name, entry);
  }
  return entries;
}

/**
 * What changed in each workload's settings folder between two copies of `/workloads`: a delivered
 * value that is new, different or gone (`changed`), and an entry STS drops (`refused`). An entry
 * whose id, version and value are unchanged reports nothing, so each change or refused version is
 * reported once, by the read that first sees it, and never by a bundle read.
 */
export function settingChanges(
  workloads: ReadonlyArray<{ workload: string; settings: readonly SettingName[] }>,
  previous: FolderCopy | null,
  current: FolderCopy
): SettingChange[] {
  const changes: SettingChange[] = [];
  for (const { workload, settings: listed } of workloads) {
    const path = settingsPath(workload);
    const before = settingsEntries(previous, path);
    const after = settingsEntries(current, path);
    const delivered = (entry: ManagerEntry | undefined) =>
      entry !== undefined && settingVerdict(entry, listed).kind === 'valid';
    for (const [name, entry] of after) {
      const prior = before.get(name);
      if (
        prior !== undefined &&
        prior.id === entry.id &&
        prior.version === entry.version &&
        prior.value === entry.value
      ) {
        continue;
      }
      const verdict = settingVerdict(entry, listed);
      if (verdict.kind === 'refused') {
        changes.push({
          kind: 'refused',
          workload,
          name,
          version: entry.version,
          reason: verdict.reason,
        });
        continue;
      }
      changes.push({
        kind: 'changed',
        workload,
        name,
        old: prior !== undefined && delivered(prior) ? prior.value : ABSENT_SETTING,
        new: entry.value,
        version: entry.version,
      });
    }
    for (const [name, prior] of before) {
      if (after.has(name) || !delivered(prior)) continue;
      changes.push({
        kind: 'changed',
        workload,
        name,
        old: prior.value,
        new: ABSENT_SETTING,
        version: prior.version,
      });
    }
  }
  return changes;
}
