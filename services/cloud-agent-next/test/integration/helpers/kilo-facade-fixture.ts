import { env, runInDurableObject } from 'cloudflare:test';
import { parseSessionMetadata } from '../../../src/persistence/session-metadata.js';
import type { ControlPlanePromptPayload } from '../../../src/shared/control-plane-protocol.js';
import {
  clearTestSessionIngestState,
  writeTestSessionIngestState,
  type TestSessionIngestRoot,
} from './session-ingest-double.js';

type FacadeFetchScope = {
  fetch: typeof fetch;
  __kiloFacadeOriginalFetch?: typeof fetch;
  __kiloFacadeRequests?: string[];
  __kiloFacadeBalanceArrivals?: number;
  __kiloFacadeBalanceGate?: { promise: Promise<void>; resolve: () => void };
};

export function facadeStubFor(userId: string) {
  return env.USER_KILO_FACADE.get(env.USER_KILO_FACADE.idFromName(userId));
}

export async function installFacadeBackendResponder(
  facadeStub: ReturnType<typeof facadeStubFor>,
  options: { holdBalance?: boolean } = {}
): Promise<{
  balanceArrivals: () => Promise<number>;
  requests: () => Promise<string[]>;
  releaseBalance: () => Promise<void>;
  release: () => Promise<void>;
}> {
  const holdBalance = options.holdBalance ?? false;
  await runInDurableObject(facadeStub, () => {
    const scope = globalThis as unknown as FacadeFetchScope;
    scope.__kiloFacadeOriginalFetch ??= scope.fetch;
    scope.__kiloFacadeRequests = [];
    scope.__kiloFacadeBalanceArrivals = 0;
    if (holdBalance) {
      scope.__kiloFacadeBalanceGate = Promise.withResolvers<void>();
    } else {
      delete scope.__kiloFacadeBalanceGate;
    }
    const gate = scope.__kiloFacadeBalanceGate;
    scope.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(request.url);
      scope.__kiloFacadeRequests?.push(url.pathname);
      // A balance read answers here so a leaked gate call shows up as a
      // recorded request, not as an opaque fetch failure.
      if (url.pathname.endsWith('/balance')) {
        scope.__kiloFacadeBalanceArrivals = (scope.__kiloFacadeBalanceArrivals ?? 0) + 1;
        if (gate) await gate.promise;
        return Response.json({ balance: 20, isDepleted: false });
      }
      if (url.pathname.endsWith('/models/validate')) return Response.json({ valid: true });
      throw new Error(`unexpected outbound fetch ${url.origin}${url.pathname}`);
    };
  });
  const inFacade = <T>(read: (scope: FacadeFetchScope) => T): Promise<T> =>
    runInDurableObject(facadeStub, () => read(globalThis as unknown as FacadeFetchScope));
  return {
    balanceArrivals: () => inFacade(scope => scope.__kiloFacadeBalanceArrivals ?? 0),
    requests: () => inFacade(scope => [...(scope.__kiloFacadeRequests ?? [])]),
    releaseBalance: async () => {
      await inFacade(scope => scope.__kiloFacadeBalanceGate?.resolve());
    },
    release: async () => {
      await inFacade(scope => {
        scope.__kiloFacadeBalanceGate?.resolve();
        if (scope.__kiloFacadeOriginalFetch !== undefined) {
          scope.fetch = scope.__kiloFacadeOriginalFetch;
          delete scope.__kiloFacadeOriginalFetch;
        }
        delete scope.__kiloFacadeRequests;
        delete scope.__kiloFacadeBalanceArrivals;
        delete scope.__kiloFacadeBalanceGate;
      });
    },
  };
}

export function buildFacadeSessionMetadata(input: {
  sessionId: string;
  userId: string;
  orgId: string;
  createdOnPlatform: string;
  kiloSessionId: string;
  kiloToken: string;
  branchName: string;
  sandboxId: string;
}) {
  return parseSessionMetadata({
    metadataSchemaVersion: 2,
    identity: {
      sessionId: input.sessionId,
      userId: input.userId,
      orgId: input.orgId,
      createdOnPlatform: input.createdOnPlatform,
    },
    auth: { kiloSessionId: input.kiloSessionId, kilocodeToken: input.kiloToken },
    agent: { mode: 'code', model: 'test/model' },
    repository: { type: 'git', url: 'https://github.com/acme/widgets.git', platform: 'github' },
    workspace: {
      branchName: input.branchName,
      sandboxId: input.sandboxId,
      sandboxProvider: 'cloudflare-containers',
    },
    lifecycle: { version: 1, timestamp: 1 },
  });
}

export function buildFacadePromptPayload(
  messageId: string,
  prompt: string,
  model = 'test/model'
): ControlPlanePromptPayload {
  return {
    messageId,
    turn: { type: 'prompt', prompt },
    agent: { mode: 'code', model },
  };
}

export function seedFacadeRoots(userId: string, roots: TestSessionIngestRoot[]): Promise<void> {
  return runInDurableObject(facadeStubFor(userId), async (_instance, state) => {
    await writeTestSessionIngestState(state.storage, { roots });
  });
}

export function clearFacadeRoots(userId: string): Promise<void> {
  return runInDurableObject(facadeStubFor(userId), async (_instance, state) => {
    await clearTestSessionIngestState(state.storage);
  });
}
