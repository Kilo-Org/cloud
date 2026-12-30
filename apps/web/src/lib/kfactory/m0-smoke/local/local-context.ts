import type { SmokeManifest, SmokeScope } from '../types';
import type { RecordingProxy } from './local-recorder';
import type { DeviceCredential, LocalIdentities } from './local-identities';
import type { LocalEnvironment } from './local-environment';
import type { SmokeRunner } from '../runner';

export type LocalTokenSet = {
  a: DeviceCredential;
  b: DeviceCredential;
  c: DeviceCredential;
  admin: DeviceCredential;
  superadmin: DeviceCredential;
  d: DeviceCredential | null;
};

export type LocalSentinel = {
  workspace: 'personal' | 'x' | 'y';
  configurationId: string;
  configurationRevisionId: string;
  configurationReplayKey: string;
  configurationReplayBody: unknown;
  taskId: string;
  taskPrompt: string;
  documentId: string;
  documentRevisionId: string;
  documentContent: string;
};

export type LocalRevocationState = {
  preReplayKey: string;
  preReplayBody: unknown;
  personalDocument: { taskId: string; documentId: string; revisionId: string; content: string };
  xDocument: { taskId: string; documentId: string; revisionId: string; content: string };
  freshTokenAfterRevoke: string;
  oldToken: string;
};

export type LocalFlowContext = {
  env: LocalEnvironment;
  identities: LocalIdentities;
  runner: SmokeRunner;
  manifest: SmokeManifest;
  tokens: LocalTokenSet;
  superadminCookie: string;
  proxy: RecordingProxy;
  sentinels?: { personal: LocalSentinel; x: LocalSentinel; y: LocalSentinel };
  sentinelTask?: { taskId: string; configId: string; configRevisionId: string; prompt: string };
  revocation?: LocalRevocationState;
  checkpoint?: (name: string, detail?: string) => Promise<void> | void;
  clearScreen?: () => void;
  agent?: {
    personal?: { taskId: string; configId: string; configRevisionId: string };
    x?: { taskId: string; configId: string; configRevisionId: string };
  };
};

export const personalScope: SmokeScope = { kind: 'personal' };
