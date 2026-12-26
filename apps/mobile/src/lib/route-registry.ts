// Route-scoped registry that replaces the process-global navigation bridges.
//
// Each bridge value is stored under a `routeKey` — a stable id for the flow
// that produced it: a session id for the agent-chat pickers or the PR
// owner/repo/number for the review bridges. A route reads a slot through the
// exported slot accessors for that key; the `useRouteRegistry` hook registers
// the key for the route's lifetime so unmount cleanup can drop its slots.

import { useEffect } from 'react';

import { providerPrLegacyKey } from '@kilocode/app-shared/provider-review';

import { type DiffSelection } from './pr-review/diff-selection-bridge';
import {
  type BranchPickerBridge,
  type ContextPickerBridge,
  type FolderPickerBridge,
  type InstancePickerBridge,
  type ModelPickerBridge,
  type ModePickerBridge,
  type ProfilePickerBridge,
  type RepoPickerBridge,
} from './picker-bridge';

export type RouteKey = string;

/**
 * Route key for pickers opened outside a live session (new-session and the
 * unfenced code-reviewer/security selectors). Mirrors the
 * `sessionId: 'unscoped'` default in the model-picker selection scope.
 */
export const UNFENCED_ROUTE_KEY = 'unscoped';

/** A file-navigator "scroll to file" listener. */
type FileNavigatorListener = (request: {
  owner: string;
  repo: string;
  number: number;
  path: string;
}) => void;

type SlotValue = {
  modelPicker: ModelPickerBridge;
  modePicker: ModePickerBridge;
  contextPicker: ContextPickerBridge;
  repoPicker: RepoPickerBridge;
  branchPicker: BranchPickerBridge;
  instancePicker: InstancePickerBridge;
  folderPicker: FolderPickerBridge;
  profilePicker: ProfilePickerBridge;
  prFileNav: Set<FileNavigatorListener>;
  prDiffSelection: DiffSelection;
};

type SlotKind = keyof SlotValue;

type RegistrySlots = { [K in SlotKind]: Map<RouteKey, SlotValue[K]> };

const slots: RegistrySlots = {
  modelPicker: new Map<RouteKey, ModelPickerBridge>(),
  modePicker: new Map<RouteKey, ModePickerBridge>(),
  contextPicker: new Map<RouteKey, ContextPickerBridge>(),
  repoPicker: new Map<RouteKey, RepoPickerBridge>(),
  branchPicker: new Map<RouteKey, BranchPickerBridge>(),
  instancePicker: new Map<RouteKey, InstancePickerBridge>(),
  folderPicker: new Map<RouteKey, FolderPickerBridge>(),
  profilePicker: new Map<RouteKey, ProfilePickerBridge>(),
  prFileNav: new Map<RouteKey, Set<FileNavigatorListener>>(),
  prDiffSelection: new Map<RouteKey, DiffSelection>(),
};

const slotListeners = {
  modelPicker: new Set<() => void>(),
  modePicker: new Set<() => void>(),
  contextPicker: new Set<() => void>(),
  repoPicker: new Set<() => void>(),
  branchPicker: new Set<() => void>(),
  instancePicker: new Set<() => void>(),
  folderPicker: new Set<() => void>(),
  profilePicker: new Set<() => void>(),
  prFileNav: new Set<() => void>(),
  prDiffSelection: new Set<() => void>(),
} satisfies Record<SlotKind, Set<() => void>>;

export type RouteSlot<K extends SlotKind> = {
  get: (routeKey: RouteKey) => SlotValue[K] | undefined;
  set: (routeKey: RouteKey, value: SlotValue[K]) => void;
  clear: (routeKey: RouteKey) => void;
  clearAll: () => void;
  subscribe: (listener: () => void) => () => void;
};

function createSlot<K extends SlotKind>(kind: K): RouteSlot<K> {
  const map = slots[kind];
  const listeners = slotListeners[kind];
  const emit = () => {
    for (const listener of listeners) {
      listener();
    }
  };
  return {
    get: routeKey => map.get(routeKey),
    set: (routeKey, value) => {
      map.set(routeKey, value);
      emit();
    },
    clear: routeKey => {
      map.delete(routeKey);
      emit();
    },
    clearAll: () => {
      map.clear();
      emit();
    },
    subscribe: listener => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export const modelPickerSlot = createSlot('modelPicker');
export const modePickerSlot = createSlot('modePicker');
export const contextPickerSlot = createSlot('contextPicker');
export const repoPickerSlot = createSlot('repoPicker');
export const branchPickerSlot = createSlot('branchPicker');
export const instancePickerSlot = createSlot('instancePicker');
export const folderPickerSlot = createSlot('folderPicker');
export const profilePickerSlot = createSlot('profilePicker');
export const prFileNavSlot = createSlot('prFileNav');
export const prDiffSelectionSlot = createSlot('prDiffSelection');

/**
 * Canonical route key for a PR review flow. Owner and repo are lowercased so
 * a selection or request made for one casing is never lost to another.
 */
export function prRouteKey(pr: { owner: string; repo: string; number: number }): RouteKey {
  return providerPrLegacyKey(pr);
}

/** Drop every route slot, e.g. at an account boundary. */
export function clearAllRouteSlots(): void {
  for (const slotMap of Object.values(slots)) {
    slotMap.clear();
  }
  for (const listeners of Object.values(slotListeners)) {
    for (const listener of listeners) {
      listener();
    }
  }
}

/**
 * Registers `routeKey` for the lifetime of the calling route. On unmount the
 * hook clears every slot stored under that key.
 */
export function useRouteRegistry(routeKey: RouteKey): void {
  useEffect(
    () => () => {
      for (const slotMap of Object.values(slots)) {
        slotMap.delete(routeKey);
      }
      for (const listeners of Object.values(slotListeners)) {
        for (const listener of listeners) {
          listener();
        }
      }
    },
    [routeKey]
  );
}
