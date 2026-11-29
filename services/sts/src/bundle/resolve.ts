import {
  isSettingName,
  isSettingValue,
  type BundleSetting,
  type SettingName,
  type SettingRefusalReason,
} from '@kilocode/sts-contracts';
import { z } from 'zod';
import type { ManagerEntry } from '../infisical/client';
import { StoredSettingSchema, type BundleSecrets, type BundleSettings } from '../types';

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
 * previous copy did not already report, so each one alerts once. Settings entries are kept raw:
 * the settings validator refuses a reference-shaped value itself, so no previous setting value
 * stands in for it.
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
    if (!entry.value.startsWith(REFERENCE_PREFIX) || isSettingsPath(entry.path)) {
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

const SETTINGS_PATH = /^\/workloads\/[a-z0-9][a-z0-9-]{0,62}\/settings$/;

export function isSettingsPath(path: string): boolean {
  return SETTINGS_PATH.test(path);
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

/** A pending policy grant is unavailable even if the manager already holds its setting. */
export function resolveWorkloadSettings(
  workload: string,
  listed: readonly SettingName[],
  audited: readonly string[],
  own: FolderCopy
): BundleSettings {
  const settings: BundleSettings = {};
  for (const name of listed) {
    settings[name] = { state: audited.includes(name) ? 'absent' : 'unavailable' };
  }
  const path = settingsPath(workload);
  for (const entry of own.entries) {
    if (
      entry.path !== path ||
      !isSettingName(entry.name) ||
      settings[entry.name] === undefined ||
      !audited.includes(entry.name)
    ) {
      continue;
    }
    settings[entry.name] = isSettingValue(entry.name, entry.value)
      ? { state: 'delivered', value: entry.value, version: entry.version, id: entry.id }
      : { state: 'refused', version: entry.version, id: entry.id };
  }
  return settings;
}

export function servedSettings(
  values: Record<string, unknown> | null,
  listed: readonly SettingName[],
  admitted: readonly SettingName[] = listed
): { served: Partial<Record<SettingName, BundleSetting>>; corrupt: boolean } {
  const served: Partial<Record<SettingName, BundleSetting>> = {};
  let corrupt = false;
  for (const name of listed) {
    if (values === null || !admitted.includes(name) || !Object.hasOwn(values, name)) {
      served[name] = { state: 'unavailable' };
      continue;
    }
    const parsed = StoredSettingSchema.safeParse(values[name]);
    if (parsed.success) {
      const entry = parsed.data;
      if (entry.state === 'absent' || entry.state === 'unavailable') {
        served[name] = entry;
        continue;
      }
      if (entry.state === 'refused') {
        served[name] = { state: 'unavailable' };
        continue;
      }
      if (isSettingValue(name, entry.value)) {
        served[name] = { state: 'delivered', value: entry.value, version: entry.version };
        continue;
      }
    }
    corrupt = true;
    served[name] = { state: 'unavailable' };
  }
  return { served, corrupt };
}

/** Labels of a setting's effect in a change event; never a refused value. */
export const ABSENT_SETTING = 'absent';
export const REFUSED_SETTING = 'refused';

export type SettingChange =
  | { kind: 'changed'; workload: string; name: string; old: string; new: string; version: number }
  | {
      kind: 'refused';
      workload: string;
      name: SettingName | 'unregistered';
      version: number;
      reason: SettingRefusalReason;
    };

function settingsEntries(copy: FolderCopy | null): Map<string, Map<string, ManagerEntry>> {
  const folders = new Map<string, Map<string, ManagerEntry>>();
  for (const entry of copy?.entries ?? []) {
    if (!isSettingsPath(entry.path)) continue;
    let entries = folders.get(entry.path);
    if (entries === undefined) {
      entries = new Map();
      folders.set(entry.path, entries);
    }
    entries.set(entry.name, entry);
  }
  return folders;
}

/** What a reader of the workload gets for one entry: its value, a refusal, or nothing. */
function effectLabel(entry: ManagerEntry | undefined, listed: readonly SettingName[]): string {
  if (entry === undefined) return ABSENT_SETTING;
  const verdict = settingVerdict(entry, listed);
  if (verdict.kind === 'valid') return entry.value;
  return verdict.reason === 'invalid_value' ? REFUSED_SETTING : ABSENT_SETTING;
}

/**
 * What changed in each workload's settings folder between two copies of `/workloads`:
 * - `changed`: what a reader gets moved, with `old` and `new` each a delivered value, `refused`
 *   (a listed setting whose value the name does not accept: readers refuse) or `absent`; a new
 *   version of a delivered setting is a change too;
 * - `refused`: an entry STS does not deliver (`unknown_name`, `not_in_policy`, `invalid_value`).
 * An entry whose id, version and value are unchanged reports nothing, so each change or refused
 * version is reported once, by the read that first sees it, and never by a bundle read.
 */
export function settingChanges(
  workloads: ReadonlyArray<{ workload: string; settings: readonly SettingName[] }>,
  previous: FolderCopy | null,
  current: FolderCopy
): SettingChange[] {
  const changes: SettingChange[] = [];
  const previousFolders = settingsEntries(previous);
  const currentFolders = settingsEntries(current);
  for (const { workload, settings: listed } of workloads) {
    const path = settingsPath(workload);
    const before = previousFolders.get(path);
    const after = currentFolders.get(path);
    if (before === undefined && after === undefined) continue;
    for (const name of new Set([...(before?.keys() ?? []), ...(after?.keys() ?? [])])) {
      const prior = before?.get(name);
      const entry = after?.get(name);
      if (
        prior !== undefined &&
        entry !== undefined &&
        prior.id === entry.id &&
        prior.version === entry.version &&
        prior.value === entry.value
      ) {
        continue;
      }
      if (entry !== undefined) {
        const verdict = settingVerdict(entry, listed);
        if (
          verdict.kind === 'refused' &&
          (prior === undefined ||
            prior.id !== entry.id ||
            prior.version !== entry.version ||
            settingVerdict(prior, listed).kind !== 'refused')
        ) {
          changes.push({
            kind: 'refused',
            workload,
            name: isSettingName(name) ? name : 'unregistered',
            version: entry.version,
            reason: verdict.reason,
          });
        }
      }
      const old = effectLabel(prior, listed);
      const now = effectLabel(entry, listed);
      const deliveredNow = entry !== undefined && settingVerdict(entry, listed).kind === 'valid';
      if (!deliveredNow && old === now) continue;
      changes.push({
        kind: 'changed',
        workload,
        name,
        old,
        new: now,
        version: entry?.version ?? prior?.version ?? 0,
      });
    }
  }
  return changes;
}
