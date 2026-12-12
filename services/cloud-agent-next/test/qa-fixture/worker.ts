/**
 * QA-only Worker entry for the T-230 publication replay.
 *
 * It is never deployed: the QA `wrangler` config uses this file only, and the
 * production `wrangler.jsonc` main stays `src/index.ts`. The subclass replaces
 * the credential broker, sandbox provider and Session peer with in-memory fakes
 * so one real wrapper turn can reach a live Sandbox DO without Docker, Postgres
 * or a GitHub App installation.
 */
import { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import type { ProviderAdapter, ProviderCreateIntent } from '../../src/sandbox-control/provider.js';
import type { ControlPlanePrepareInput } from '../../src/shared/control-plane-protocol.js';
import type { Env } from '../../src/types.js';
import {
  createFakeCredentialBroker,
  FAKE_SANDBOX_CONTAINERS_NAMESPACE,
  FAKE_DOWNLOADED_RUNTIME_ENV,
} from '../integration/helpers/fake-credentials.js';
import {
  createRuntimeProxyMintingPeer,
  FakeSessionPeer,
} from '../integration/helpers/fake-session-peer.js';
import { installFakeProvider } from '../integration/helpers/sandbox-control.js';

type QaLaunchEnv = Record<string, string>;

function createQaProvider(): {
  adapter: ProviderAdapter;
  launchEnvs: QaLaunchEnv[];
  calls: string[];
} {
  const launchEnvs: QaLaunchEnv[] = [];
  const calls: string[] = [];
  const adapter: ProviderAdapter = {
    async ensureBillingAdmission() {},
    async create(intent: ProviderCreateIntent) {
      calls.push('create');
      return { providerRef: `qa_${intent.intentId}` };
    },
    async launch(_ref, { env }) {
      calls.push('launch');
      launchEnvs.push({ ...env });
      return { startSource: 'image' as const };
    },
    async observe(ref) {
      return { status: 'active', ...(ref === null ? {} : { providerRef: ref }) };
    },
    async stop() {
      return 'terminal';
    },
    async ensureLeaseAtLeast() {},
    async logs() {
      return '';
    },
  };
  return { adapter, launchEnvs, calls };
}

export class QaSandboxControl extends SandboxControlV2 {
  private readonly qaProvider = createQaProvider();
  private readonly qaPeer = new FakeSessionPeer();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const broker = createFakeCredentialBroker('standard');
    Object.assign(this.env as unknown as Record<string, unknown>, {
      GIT_TOKEN_SERVICE: broker,
      SANDBOX_CONTAINERS: FAKE_SANDBOX_CONTAINERS_NAMESPACE,
      ...FAKE_DOWNLOADED_RUNTIME_ENV,
      GITHUB_APP_SLUG: 'qa-review',
      GITHUB_APP_BOT_USER_ID: '9001',
      WORKER_URL: 'https://worker.example.com',
      KILOCODE_BACKEND_BASE_URL: 'https://api.kilo.ai',
      KILO_OPENROUTER_BASE: 'https://api.kilo.ai',
      KILO_SESSION_INGEST_URL: 'https://ingest.kilosessions.ai',
    });
    this.qaPeer.runtimeProxyForSession = createRuntimeProxyMintingPeer(this.env, () => ({
      userId: 'user_qa',
      kiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
    }));
    installFakeProvider(this, this.qaProvider.adapter);
    Object.assign(this, {
      sessionPeerFor: (_ownerId: string, sessionId: string) => this.qaPeer.forSession(sessionId),
      organizationMembershipFor: async () => true,
    });
  }

  async qaSnapshot() {
    return { calls: this.qaProvider.calls, launchEnv: this.qaProvider.launchEnvs.at(-1) ?? null };
  }

  async qaEvents(sessionId: string) {
    return this.qaPeer.events
      .filter(entry => entry.sessionId === sessionId)
      .flatMap(entry => entry.notification.events);
  }

  /** The QA driver calls this with a synthetic prepare input. */
  async qaPrepare(input: ControlPlanePrepareInput) {
    const view = await this.prepare(input);
    for (let attempt = 0; attempt < 200 && this.qaProvider.launchEnvs.length === 0; attempt += 1)
      await new Promise(resolve => setTimeout(resolve, 50));
    return { view, launchEnv: this.qaProvider.launchEnvs.at(-1) ?? null };
  }
}

export { SandboxSessionV2 as SandboxSession };

type QaStub = {
  qaPrepare(input: ControlPlanePrepareInput): Promise<{
    view: unknown;
    launchEnv: Record<string, string> | null;
  }>;
  qaSnapshot(): Promise<{ calls: string[]; launchEnv: Record<string, string> | null }>;
  qaEvents(
    sessionId: string
  ): Promise<Array<{ type: string; properties: Record<string, unknown> }>>;
};

function qaStub(env: Env, sandboxId: string): QaStub {
  return env.SANDBOX_CONTROL.getByName(sandboxId) as unknown as QaStub;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/qa/health') return Response.json({ fixture: 't230-publication-replay' });
    if (url.pathname === '/qa/events') {
      const sandboxId = url.searchParams.get('sandboxId') ?? '';
      const sessionId = url.searchParams.get('sessionId') ?? '';
      return Response.json({ events: await qaStub(env, sandboxId).qaEvents(sessionId) });
    }
    if (url.pathname === '/qa/snapshot') {
      const sandboxId = url.searchParams.get('sandboxId') ?? '';
      return Response.json(await qaStub(env, sandboxId).qaSnapshot());
    }
    if (url.pathname === '/qa/prepare') {
      const body = (await request.json()) as {
        sandboxId?: string;
        input: ControlPlanePrepareInput;
      };
      if (body.sandboxId === undefined) return new Response('sandboxId required', { status: 400 });
      return Response.json(await qaStub(env, body.sandboxId).qaPrepare(body.input));
    }
    if (url.pathname.startsWith('/sandbox-control-v2/')) {
      const sandboxId = decodeURIComponent(url.pathname.slice('/sandbox-control-v2/'.length));
      const stub = env.SANDBOX_CONTROL.getByName(sandboxId);
      return stub.fetch(request);
    }
    return new Response('Not found', { status: 404 });
  },
};
