import { SELF, env, reset, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it } from 'vitest';

import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import { readNativeLiveOperation } from '../../src/kilo-facade/native-live.js';
import { generateSandboxId } from '../../src/sandbox-id.js';
import { sessionDoName } from '../../src/session-identity.js';
import { createMessageId } from '../../src/session/message-id.js';
import { parseSessionMetadata } from '../../src/persistence/session-metadata.js';
import type {
  ControlPlaneNativeOperation,
  ControlPlanePromptPayload,
} from '../../src/shared/control-plane-protocol.js';
import { FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN } from './helpers/fake-credentials.js';
import { createFakeProvider, type FakeProvider } from './helpers/fake-provider.js';
import type { FakeWrapper } from './helpers/fake-wrapper.js';
import { connectAndHello, installSandbox, startWrapperPump } from './helpers/sandbox-fixture.js';
import {
  clearTestSessionIngestState,
  writeTestSessionIngestState,
  type TestSessionIngestRoot,
} from './helpers/session-ingest-double.js';
import { waitFor } from './wait-for.js';
import { createRecordingMeter } from './helpers/recording-meter.js';

// `cloudflare:test` types the binding namespaces loosely; the workers pool
// provides the same DO namespaces the Worker binds.
const sessions = (env as unknown as { SANDBOX_SESSION: DurableObjectNamespace<SandboxSessionV2> })
  .SANDBOX_SESSION;

const USER_ID = 'user_native_read_binding';
const ORG_ID = 'org_native_read_binding';
const KILO_TOKEN = FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN;

const userId = USER_ID;
// `containedKiloSessionIdSchema` requires exactly 26 alphanumerics after the prefix.
const kiloSessionId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
const cloudAgentSessionId = `workspace_${crypto.randomUUID()}`;
const publicDirectory = `/cloud-agent/sessions/${kiloSessionId}`;

/**
 * The transcript rows and status map a case wants the live runtime to answer
 * with, keyed by the native operation the facade asked for. A case scripts an
 * entry before it calls the route; the wrapper answers the real control-plane
 * `kilo.request` frame with whatever is scripted for that operation.
 */
type ScriptedAnswers = {
  'session.status'?: unknown;
  'session.messages'?: unknown;
};

const answers: ScriptedAnswers = {};

function scriptedAnswer(operation: ControlPlaneNativeOperation): unknown {
  switch (operation.name) {
    case 'session.status':
      return answers['session.status'];
    case 'session.messages':
      return answers['session.messages'];
    default:
      return undefined;
  }
}

function metadata(input: { sessionId: string; kiloSessionId: string; sandboxId: string }) {
  return parseSessionMetadata({
    metadataSchemaVersion: 2,
    identity: {
      sessionId: input.sessionId,
      userId: USER_ID,
      orgId: ORG_ID,
      createdOnPlatform: 'desktop',
    },
    auth: { kiloSessionId: input.kiloSessionId, kilocodeToken: KILO_TOKEN },
    agent: { mode: 'code', model: 'test/model' },
    repository: { type: 'git', url: 'https://github.com/acme/widgets.git', platform: 'github' },
    workspace: {
      branchName: 'kilo/native-read-binding',
      sandboxId: input.sandboxId,
      sandboxProvider: 'cloudflare-containers',
    },
    lifecycle: { version: 1, timestamp: 1 },
  });
}

function promptPayload(prompt: string, messageId = createMessageId()): ControlPlanePromptPayload {
  return {
    messageId,
    turn: { type: 'prompt', prompt },
    agent: { mode: 'code', model: 'test/model' },
  };
}

function seedRoot(root: TestSessionIngestRoot): Promise<void> {
  const facade = env.USER_KILO_FACADE.get(env.USER_KILO_FACADE.idFromName(userId));
  return runInDurableObject(facade, async (_instance, state) => {
    await writeTestSessionIngestState(state.storage, { roots: [root] });
  });
}

function clearRoots(): Promise<void> {
  const facade = env.USER_KILO_FACADE.get(env.USER_KILO_FACADE.idFromName(userId));
  return runInDurableObject(facade, async (_instance, state) => {
    await clearTestSessionIngestState(state.storage);
  });
}

function facadeRequestWithQuery(path: string, query: string): Promise<Response> {
  return SELF.fetch(`http://worker.test/kilo-test${path}?userId=${userId}&${query}`);
}

type LiveSession = {
  sandboxId: string;
  stub: DurableObjectStub<SandboxSessionV2>;
  provider: FakeProvider;
  wrapper: FakeWrapper;
  answers: ScriptedAnswers;
  stopPump: () => void;
};

/**
 * A hosted session whose runtime is live: the Session DO route is ready and a
 * wrapper socket is bound, so a native read reaches the wrapper and comes back
 * through the Session DO and Sandbox DO exactly as it does in production.
 */
async function openLiveSession(): Promise<LiveSession> {
  const sandboxId = await generateSandboxId(cloudAgentSessionId);
  const provider = createFakeProvider();
  const meter = createRecordingMeter();
  await installSandbox(sandboxId, provider, { meter });
  const stub = sessions.getByName(sessionDoName(USER_ID, cloudAgentSessionId));

  await stub.createSessionWithInitialAdmission({
    metadata: metadata({ sessionId: cloudAgentSessionId, kiloSessionId, sandboxId }),
    message: promptPayload('go'),
    sandboxSelection: { provider: 'cloudflare-containers' },
  });

  await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
  const wrapper = await connectAndHello(provider, sandboxId, 'wr_native_read_binding');
  const stopPump = startWrapperPump(wrapper);
  wrapper.onFrame(frame => {
    if (frame.type !== 'kilo.request') return;
    wrapper.send({
      type: 'kilo.result',
      requestId: frame.requestId,
      ok: true,
      result: scriptedAnswer(frame.operation),
    });
  });

  await seedRoot({ kiloSessionId, cloudAgentSessionId, title: 'live read binding' });
  await waitFor(async () => {
    const session = await runInDurableObject(stub, instance => instance.getSession());
    expect(session.type === 'found' ? session.route.state : null).toBe('ready');
  });

  return { sandboxId, stub, provider, wrapper, answers, stopPump };
}

function liveRead(operation: ControlPlaneNativeOperation) {
  return readNativeLiveOperation({
    env: env as unknown as Env,
    userId,
    cloudAgentSessionId,
    kiloSessionId,
    operation,
  });
}

afterEach(async () => {
  for (const key of Object.keys(answers) as (keyof ScriptedAnswers)[]) delete answers[key];
  await clearRoots().catch(() => undefined);
  await reset();
});

describe('native live read binding', { timeout: 30_000 }, () => {
  it('returns only the session the live status read resolved from the request directory', async () => {
    const live = await openLiveSession();
    try {
      const siblingKiloSessionId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
      live.answers['session.status'] = {
        [kiloSessionId]: { type: 'busy' },
        [siblingKiloSessionId]: { type: 'idle', directory: '/workspace/sibling' },
      };

      const response = await facadeRequestWithQuery(
        '/kilo/session/status',
        `directory=${encodeURIComponent(publicDirectory)}`
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ [kiloSessionId]: { type: 'busy' } });
    } finally {
      live.stopPump();
      live.wrapper.close();
    }
  });

  it('keeps the transcript of the session the read resolved and refuses a row without an identity', async () => {
    const live = await openLiveSession();
    try {
      const siblingKiloSessionId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
      const ownMessage = {
        info: { id: 'msg_own', sessionID: kiloSessionId },
        parts: [{ type: 'text', text: 'own', sessionID: kiloSessionId }],
      };
      const siblingMessage = {
        info: { id: 'msg_sibling', sessionID: siblingKiloSessionId },
        parts: [{ type: 'text', text: 'sibling', sessionID: siblingKiloSessionId }],
      };
      const ownMessageWithSiblingPart = {
        info: { id: 'msg_mixed', sessionID: kiloSessionId },
        parts: [{ type: 'text', text: 'foreign', sessionID: siblingKiloSessionId }],
      };
      live.answers['session.messages'] = [ownMessage, siblingMessage, ownMessageWithSiblingPart];

      const outcome = await liveRead({ name: 'session.messages' });

      expect(outcome.kind).toBe('ok');
      if (outcome.kind !== 'ok') throw new Error('expected an answered transcript read');
      // Only the resolved session's row survives; the sibling row and the row
      // whose part names the sibling session are not part of the window.
      expect(outcome.body).toEqual([ownMessage]);
      expect(JSON.stringify(outcome.body)).not.toContain(siblingKiloSessionId);

      live.answers['session.messages'] = [{ info: { id: 'msg_anonymous' }, parts: [] }];
      const refused = await liveRead({ name: 'session.messages' });
      expect(refused).toMatchObject({
        kind: 'failed',
        code: 'KILO_UPSTREAM_RESPONSE_INVALID',
        retryable: false,
      });

      expect(live.wrapper.unparsedFrames()).toEqual([]);
    } finally {
      live.stopPump();
      live.wrapper.close();
    }
  });
});
