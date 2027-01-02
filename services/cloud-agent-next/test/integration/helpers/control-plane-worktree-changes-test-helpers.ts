import { env, reset, runInDurableObject } from 'cloudflare:test';

import { afterEach, expect } from 'vitest';
import type { SandboxControlV2 } from '../../../src/control-plane/sandbox/sandbox-do.js';
import type { SandboxSessionV2 } from '../../../src/control-plane/session/session-do.js';

import { sessionDoName } from '../../../src/session-identity.js';
import { parseSessionMetadata } from '../../../src/persistence/session-metadata.js';
import type {
  ControlPlanePromptPayload,
  ControlPlaneWrapperFrame,
} from '../../../src/shared/control-plane-protocol.js';
import { FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN } from './fake-credentials.js';
import { type FakeProvider } from './fake-provider.js';
import type { FakeWrapper } from './fake-wrapper.js';
import { installSandbox } from './sandbox-fixture.js';
import {
  WORKTREE_CHANGES_KEY,
  WORKTREE_FILE_PREFIX,
} from '../../../src/sandbox-session/worktree-changes.js';
import { waitFor } from '../wait-for.js';

type SandboxControlNamespace = DurableObjectNamespace<SandboxControlV2>;
type SessionNamespace = DurableObjectNamespace<SandboxSessionV2>;
const sandboxes = (env as unknown as { SANDBOX_CONTROL: SandboxControlNamespace }).SANDBOX_CONTROL;
const sessions = (env as unknown as { SANDBOX_SESSION: SessionNamespace }).SANDBOX_SESSION;

const USER_ID = 'user_b10';
const ORG_ID = 'org_b10';

/** A minimal but schema-valid full snapshot capture (baseRef filled per reply). */
const SNAPSHOT_SUMMARY = {
  revision: 1,
  comparison: {
    baseRef: 'refs/remotes/origin/main',
    mergeBase: 'a'.repeat(40),
    head: 'b'.repeat(40),
  },
  files: [],
  truncated: false,
};
const SNAPSHOT = { summary: SNAPSHOT_SUMMARY, files: [] };

function newSessionId(): string {
  return `workspace_${crypto.randomUUID()}`;
}

function kiloSessionId(): string {
  return `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
}

function messageId(): string {
  const hex = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
  const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 14);
  return `msg_${hex}${suffix}`;
}

function metadata(input: {
  sessionId: string;
  kiloSessionId: string;
  sandboxId: string;
  worktreeId?: string;
}) {
  return parseSessionMetadata({
    metadataSchemaVersion: 2,
    identity: {
      sessionId: input.sessionId,
      userId: USER_ID,
      orgId: ORG_ID,
      createdOnPlatform: 'cloud-agent-web',
    },
    auth: { kiloSessionId: input.kiloSessionId, kilocodeToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN },
    agent: { mode: 'code', model: 'test/model' },
    repository: { type: 'github', repo: 'acme/widgets', upstreamBranch: 'main' },
    workspace: {
      branchName: 'kilo/b10',
      sandboxId: input.sandboxId,
      sandboxProvider: 'cloudflare-containers',
      ...(input.worktreeId ? { worktreeId: input.worktreeId } : {}),
    },
    lifecycle: { version: 1, timestamp: 1 },
  });
}

function promptPayload(id: string): ControlPlanePromptPayload {
  return {
    messageId: id,
    turn: { type: 'prompt', prompt: 'hello' },
    agent: { mode: 'code', model: 'test/model' },
  };
}

/** Drains interleaved route/prompt frames so later counts are stable. */
async function drain(wrapper: FakeWrapper): Promise<void> {
  while ((await wrapper.next(150)) !== null) {
    // Skip.
  }
}

async function startSessionWithSandbox(input: {
  sessionId: string;
  sandboxId: string;
  provider: FakeProvider;
  savedPatch?: string;
  savedRevision?: number;
  savedCapturedAt?: string;
  worktreeId?: string;
  seed?: (storage: DurableObjectStorage) => void;
}): Promise<DurableObjectStub<SandboxSessionV2>> {
  await installSandbox(input.sandboxId, input.provider);
  const sessionStub = sessions.getByName(sessionDoName(USER_ID, input.sessionId));
  if (input.savedPatch) {
    await sessionStub.getSession();
    const patch = input.savedPatch;
    const revision = input.savedRevision ?? 1;
    await runInDurableObject(sessionStub, async (_instance, state) => {
      state.storage.kv.put(WORKTREE_CHANGES_KEY, {
        ...SNAPSHOT_SUMMARY,
        revision,
        schemaVersion: 2,
        capturedAt: input.savedCapturedAt ?? new Date().toISOString(),
        files: [
          {
            path: 'lost.txt',
            status: 'added',
            additions: 1,
            deletions: 0,
            tracked: false,
            binary: false,
            countsComplete: true,
            revision,
          },
        ],
      });
      state.storage.kv.put(`${WORKTREE_FILE_PREFIX}lost.txt`, {
        schemaVersion: 1,
        revision,
        path: 'lost.txt',
        diff: { status: 'available', patch },
        content: { status: 'available', source: 'current', text: 'lost\n' },
      });
    });
  }
  if (input.seed) {
    await sessionStub.getSession();
    await runInDurableObject(sessionStub, async (_instance, state) => {
      input.seed?.(state.storage);
    });
  }
  await sessionStub.createSessionWithInitialAdmission({
    metadata: metadata({
      sessionId: input.sessionId,
      kiloSessionId: kiloSessionId(),
      sandboxId: input.sandboxId,
      worktreeId: input.worktreeId,
    }),
    message: promptPayload(messageId()),
    sandboxSelection: { provider: 'cloudflare-containers' },
  });
  await waitFor(() => expect(input.provider.launchEnvs).toHaveLength(1));
  return sessionStub;
}

/**
 * Drives the sandbox route to `ready` the way the wrapper does: send
 * `session.ready`, then wait for the Session DO to observe the ready view.
 */
async function markRouteReady(
  sessionStub: DurableObjectStub<SandboxSessionV2>,
  wrapper: FakeWrapper,
  sessionId: string
): Promise<void> {
  wrapper.send({ type: 'session.ready', sessionId });
  await waitFor(async () => {
    const snapshot = await sessionStub.getSession();
    expect(snapshot.type === 'found' && snapshot.route.state === 'ready').toBe(true);
  });
}

function snapshotReply(revision: number, baseRef: string) {
  return {
    ...SNAPSHOT,
    summary: {
      ...SNAPSHOT_SUMMARY,
      revision,
      comparison: { ...SNAPSHOT_SUMMARY.comparison, baseRef },
    },
  };
}

function replySnapshot(
  wrapper: FakeWrapper,
  frame: Extract<ControlPlaneWrapperFrame, { type: 'worktree.snapshot' }>
): void {
  wrapper.send({
    type: 'worktree.result',
    requestId: frame.requestId,
    ok: true,
    result: snapshotReply(
      frame.payload.revision,
      frame.payload.baseRef ?? SNAPSHOT_SUMMARY.comparison.baseRef
    ),
  });
}

/**
 * Drains interleaved route/prompt frames and answers any capture a route-ready
 * transition started, so the manager's in-flight capture finishes.
 */
async function settleCaptures(wrapper: FakeWrapper): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const frame = await wrapper.next(200);
    if (frame === null) return;
    if (frame.type === 'worktree.snapshot') replySnapshot(wrapper, frame);
  }
}

afterEach(async () => {
  await reset();
});

export {
  ORG_ID,
  SNAPSHOT,
  SNAPSHOT_SUMMARY,
  USER_ID,
  drain,
  kiloSessionId,
  markRouteReady,
  messageId,
  metadata,
  newSessionId,
  promptPayload,
  replySnapshot,
  sandboxes,
  sessions,
  settleCaptures,
  snapshotReply,
  startSessionWithSandbox,
};
