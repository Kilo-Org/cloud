import { Container } from '@cloudflare/containers';
import {
  BENCHMARK_CASE_HEADER,
  BENCHMARK_CASE_INFERENCE_PATH,
  BENCHMARK_CASE_PROTOCOL_ENV,
  BENCHMARK_CASE_STOP_HEADER,
  BENCHMARK_CASE_TTL_MS,
  BENCHMARK_CONTAINER_DELIVERY_WINDOW_MS,
  BENCHMARK_CONTROL_TOKEN_HEADER,
  BENCHMARK_DELIVERY_STATE_HEADER,
  BENCHMARK_MODEL_REQUEST_ID_HEADER,
  BENCHMARK_PROBE_BODY_MAX_BYTES,
  BENCHMARK_PROBE_RESPONSE_MAX_BYTES,
  BenchmarkInferenceApiSchema,
  DEFAULT_BENCHMARK_ORG_ID,
  benchmarkCaseProtocolConfig,
  exceedsUtf8ByteLimit,
} from '@kilocode/auto-routing-contracts';
import * as z from 'zod';
import { withCallerCancellation } from './caller-cancellation';
import {
  CONTAINER_NOT_REACHED_PREFIX,
  CONTAINER_SCOPE_HEADER,
  DECIDER_CLI_TIMEOUT_MS,
  PAID_GENERATION_HEADER,
  PROBE_RUNNER_HEADER,
  PaidCaseGenerationSchema,
  checkPaidCaseAdmission,
  containerScopeKey,
  decodeContainerScopeHeader,
  decodePaidGenerationHeader,
  isContainerNotReachedBody,
  paidGenerationKey,
  trustedCaseStop,
  type PaidAdmissionCheck,
  type PaidAdmissionRefusalReason,
  type PaidCaseGeneration,
} from './cli-runner';
import { formatError } from './error-log';

// A cancel outlives a Durable Object restart: the tombstone lives in object storage, so a
// late `/run` or `/probe` for that generation is refused even after the object is rebuilt.
const CANCELLED_GENERATION_TTL_MS = 15 * 60_000;
const CANCELLED_STORAGE_PREFIX = 'cancelled-generation:';
const PROBE_RESPONSE_MAX_BYTES = BENCHMARK_PROBE_RESPONSE_MAX_BYTES;
const CASE_PROTOCOL_ENV = JSON.stringify(benchmarkCaseProtocolConfig());
// The caller's own timeout is shorter, so a live caller classifies its timeout itself; this
// margin only bounds a request whose caller vanished before its signal fired.
const PROBE_TIMEOUT_MARGIN_MS = 5_000;
const INTERNAL_HOST = 'container';
const CONTAINER_PORT = 3000;
// A clean synchronous `/run` leaves no callback delivery pending in the container, so a short
// post-run grace replaces the full `sleepAfter` fallback for that case.
const POST_RUN_IDLE_STOP_DELAY_SECONDS = 30;
const POST_RUN_IDLE_STOP_CALLBACK = 'postRunIdleStop';
const RUN_DELIVERY_SETTLED = 'settled';
// The idle-stop generation lives in durable storage so a Durable Object eviction during the
// grace window cannot reset it to a colliding value and silently skip the prompt shutdown.
const IDLE_STOP_TOKEN_STORAGE_KEY = 'post-run-idle-stop-token';
const CONTROL_TOKEN_STORAGE_KEY = 'container-control-token';
const CONTAINER_SCOPE_STORAGE_KEY = 'container-isolation-scope';
const UNSCOPED_CONTAINER_SCOPE = 'unscoped';
// The shared delivery window bounds a background result delivery that is still retrying
// after `/run` answered. Work that started before a caller disappeared can also run for the
// CLI timeout plus that delivery window, so its recycle guard lasts at least that long.
const CONTAINER_ABORTED_WORK_WINDOW_MS =
  DECIDER_CLI_TIMEOUT_MS + BENCHMARK_CONTAINER_DELIVERY_WINDOW_MS;
const CONTAINER_WORK_UNTIL_STORAGE_KEY = 'container-work-until';
const PERSISTED_WORK_DEADLINE_ID = 0;
const BACKGROUND_WORK_DEADLINE_ID = 1;

function randomControlToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

const CaseInferenceSchema = z.object({
  url: z.string().regex(/^https?:\/\//),
  authorization: z.string().regex(/^Bearer \S+$/),
  invocation: z.string().regex(/^[A-Za-z0-9_-]+$/),
  invocationHeader: z
    .string()
    .regex(/^[a-z0-9!#$%&'*+.^_`|~-]+$/)
    .optional(),
});

const ProbeRequestSchema = z.object({
  execution: PaidCaseGenerationSchema,
  endpoint: BenchmarkInferenceApiSchema,
  inference: CaseInferenceSchema,
  body: z
    .string()
    .max(BENCHMARK_PROBE_BODY_MAX_BYTES)
    .refine(value => !exceedsUtf8ByteLimit(value, BENCHMARK_PROBE_BODY_MAX_BYTES)),
  timeoutMs: z
    .number()
    .int()
    .min(1_000)
    .max(15 * 60_000)
    .optional(),
});

const CancelRequestSchema = z.object({ execution: PaidCaseGenerationSchema });

function runnerState(state: string, status: number): Response {
  return Response.json(
    { error: state, cancelled: state === 'cancelled' },
    { status, headers: { [PROBE_RUNNER_HEADER]: state } }
  );
}

function cancelledRunResponse(): Response {
  return Response.json({ error: 'case cancelled', cancelled: true }, { status: 409 });
}

function notStartedRunResponse(reason: PaidAdmissionRefusalReason): Response {
  return Response.json(
    { error: 'case not live', started: false, cancelled: false, reason },
    { status: reason === 'ledger_unavailable' ? 503 : 409 }
  );
}

async function readJson(request: Request): Promise<unknown> {
  const text = await request.text();
  return JSON.parse(text);
}

type CappedBody = { bytes: Uint8Array } | { failure: 'too_large' | 'aborted' };

async function readCapped(response: Response, signal: AbortSignal): Promise<CappedBody> {
  if (response.body === null) return { bytes: new Uint8Array(0) };
  // workers-types types the response body reader loosely here; the bytes are always chunks.
  const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      received += chunk.value.byteLength;
      if (received > PROBE_RESPONSE_MAX_BYTES) {
        await reader.cancel().catch(() => {});
        return { failure: 'too_large' };
      }
      chunks.push(chunk.value);
    }
  } catch {
    return { failure: signal.aborted ? 'aborted' : 'too_large' };
  }
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes };
}

export class BenchRunnerContainer extends Container<Env> {
  defaultPort = CONTAINER_PORT;
  // Only requests into the container renew this timer; the container's own result posts do
  // not. It covers the CLI timeout plus the whole result-delivery schedule in server.mjs.
  sleepAfter = `${(DECIDER_CLI_TIMEOUT_MS + BENCHMARK_CONTAINER_DELIVERY_WINDOW_MS) / 1000}s`;
  // The CLI resolves every gateway endpoint from KILO_API_URL. Production
  // points at the real gateway; local dev overrides it via .dev.vars so the
  // benchmark runs against the local apps/web instance.
  envVars: Record<string, string> = {
    PORT: String(CONTAINER_PORT),
    KILO_CLI_API_URL: this.env.KILO_CLI_API_URL,
    KILO_BENCHMARK_CASE_TTL_MS: String(BENCHMARK_CASE_TTL_MS),
    KILO_BENCHMARK_DEFAULT_ORG_ID: DEFAULT_BENCHMARK_ORG_ID,
    [BENCHMARK_CASE_PROTOCOL_ENV]: CASE_PROTOCOL_ENV,
  };
  // Direct probe calls run in this object, not in the container, so the generation's abort
  // controller survives while another isolate asks to cancel it.
  private readonly probeRuns = new Map<string, AbortController>();
  private readonly activeResponseStreams = new Set<() => void>();
  private readonly containerWorkDeadlines = new Map<number, number>();
  private activeContainerRequests = 0;
  private nextContainerWorkDeadlineId = 2;
  private containerWorkBaselineLoaded = false;
  private storedWorkDeadlinePresent = false;
  private workDeadlineTransactions: Promise<void> = Promise.resolve();
  private idleStopTransactions: Promise<void> = Promise.resolve();
  private scopeTransactions: Promise<void> = Promise.resolve();
  private controlToken: string | null = null;
  private reusableIdleStopToken: { token: number; expiresAt: number } | null = null;

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.host !== INTERNAL_HOST) {
      return new Response('not found', { status: 404 });
    }
    if (request.method === 'POST' && url.pathname === '/admin/destroy') {
      await this.cancelScheduledIdleStop();
      return this.destroyContainerForAdmin();
    }
    if (request.method === 'POST' && url.pathname === '/probe') {
      // Handled here, before any container call: a probe must never start a CLI container.
      return this.runProbe(request);
    }
    if (request.method === 'POST' && url.pathname === '/cancel') {
      return this.trackContainerRequest(() => this.cancelPaidCase(request), {
        idleStopRequest: request,
        clearIdleStopBeforeRun: false,
      });
    }
    if (request.method === 'POST' && url.pathname === '/run') {
      return this.trackContainerRequest(() => this.forwardTrackedRun(request), {
        admission: () => this.refusedRun(request),
        prepare: () => this.prepareScopeForRun(request),
        idleStopRequest: request,
        trackResponseStream: true,
      });
    }
    if (request.method === 'POST' && url.pathname === '/warmup') {
      return this.trackContainerRequest(() => this.forwardToContainer(request), {
        prepare: () => this.prepareScopeForWarmup(request),
      });
    }
    return new Response('not found', { status: 404 });
  }

  private async trackContainerRequest(
    run: () => Promise<Response>,
    options: {
      admission?: () => Promise<Response | null>;
      prepare?: () => Promise<Response | null>;
      idleStopRequest?: Request;
      clearIdleStopBeforeRun?: boolean;
      trackResponseStream?: boolean;
    } = {}
  ): Promise<Response> {
    // Count the request synchronously, before any await, so a firing idle callback can never
    // observe an idle container while this request is still being accepted, including while
    // its admission check is still pending.
    this.activeContainerRequests += 1;
    let response: Response;
    try {
      const refused = options.admission === undefined ? null : await options.admission();
      if (refused !== null) return refused;
      const blocked = options.prepare === undefined ? null : await options.prepare();
      if (blocked !== null) return blocked;
      // Any forwarded container work cancels a pending prompt shutdown so back-to-back chunks
      // and empty-output retries keep a warm container. This runs only once work is certain to
      // be forwarded: a refused `/run` and an early `/cancel` return must not clear a pending
      // idle stop.
      if (options.clearIdleStopBeforeRun !== false) await this.cancelScheduledIdleStop();
      response = await run();
    } finally {
      this.activeContainerRequests -= 1;
    }
    if (options.trackResponseStream === true) response = this.trackResponseStream(response);
    if (options.idleStopRequest !== undefined) {
      await this.schedulePostRequestIdleStopIfEligible(options.idleStopRequest, response);
    }
    return response;
  }

  private trackResponseStream(response: Response): Response {
    if (response.body === null) return response;
    const release: () => void = () => {
      this.activeResponseStreams.delete(release);
    };
    this.activeResponseStreams.add(release);
    const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const chunk = await reader.read();
          if (chunk.done) {
            release();
            controller.close();
            return;
          }
          controller.enqueue(chunk.value);
        } catch (error) {
          release();
          controller.error(error);
        }
      },
      async cancel(reason) {
        release();
        await reader.cancel(reason).catch(() => {});
      },
    });
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  private runIsolationScope(request: Request): string | null {
    const paid = request.headers.get(PAID_GENERATION_HEADER);
    if (paid !== null) {
      const generation = decodePaidGenerationHeader(paid);
      if (generation === null) return null;
      return containerScopeKey({
        runId: generation.runId,
        model: generation.model,
        variant: generation.variant,
      });
    }
    return decodeContainerScopeHeader(request.headers.get(CONTAINER_SCOPE_HEADER));
  }

  private prepareScopeForRun(request: Request): Promise<Response | null> {
    const scope = this.runIsolationScope(request);
    if (scope === null) {
      return Promise.resolve(
        Response.json({ error: 'invalid container isolation scope' }, { status: 400 })
      );
    }
    return this.prepareContainerScope(scope);
  }

  private prepareScopeForWarmup(request: Request): Promise<Response | null> {
    const header = request.headers.get(CONTAINER_SCOPE_HEADER);
    const scope = header === null ? UNSCOPED_CONTAINER_SCOPE : decodeContainerScopeHeader(header);
    if (scope === null) {
      return Promise.resolve(
        Response.json({ error: 'invalid container isolation scope' }, { status: 400 })
      );
    }
    return this.prepareContainerScope(scope);
  }

  private prepareContainerScope(scope: string): Promise<Response | null> {
    return this.serializeScopeTransaction(async () => {
      try {
        const stored = await this.ctx.storage.get<string>(CONTAINER_SCOPE_STORAGE_KEY);
        if (stored === scope) return null;
        const busy = this.scopeBusyResponse();
        if (busy !== null) return busy;
        if (await this.containerWorkPending()) {
          return Response.json(
            { error: 'container busy with another isolation scope' },
            { status: 503 }
          );
        }
        // A request can arrive while the persisted work deadline is read, so re-check.
        const busyAfterRead = this.scopeBusyResponse();
        if (busyAfterRead !== null) return busyAfterRead;
        // An old object may own a warm container without a persisted scope yet; recycle it
        // instead of adopting a process whose isolation state predates this record.
        await this.destroy();
        await this.rotateControlToken();
        await this.ctx.storage.put(CONTAINER_SCOPE_STORAGE_KEY, scope);
        return null;
      } catch {
        return Response.json({ error: 'container isolation recycle failed' }, { status: 503 });
      }
    });
  }

  private scopeBusyResponse(): Response | null {
    if (this.activeContainerRequests > 1 || this.activeResponseStreams.size > 0) {
      return Response.json(
        { error: 'container busy with another isolation scope' },
        { status: 503 }
      );
    }
    return null;
  }

  private containerWorkPending(): Promise<boolean> {
    return this.serializeWorkDeadlineTransaction(async () => {
      try {
        await this.adoptStoredWorkDeadline();
      } catch {
        return true;
      }
      const now = Date.now();
      for (const [id, deadline] of this.containerWorkDeadlines) {
        if (deadline <= now) this.containerWorkDeadlines.delete(id);
      }
      if (this.currentContainerWorkDeadline() > now) return true;
      // An absent stored deadline needs no delete; a failed settle or a stale object may
      // still leave an expired value behind, which readers ignore by timestamp.
      if (this.storedWorkDeadlinePresent) {
        try {
          await this.ctx.storage.delete(CONTAINER_WORK_UNTIL_STORAGE_KEY);
          this.storedWorkDeadlinePresent = false;
        } catch {
          // The stored value is already expired; a later persist or clear will remove it.
        }
      }
      return false;
    });
  }

  private async adoptStoredWorkDeadline(): Promise<void> {
    if (this.containerWorkBaselineLoaded) return;
    const stored = await this.ctx.storage.get<number>(CONTAINER_WORK_UNTIL_STORAGE_KEY);
    this.containerWorkBaselineLoaded = true;
    this.storedWorkDeadlinePresent = stored !== undefined;
    if (typeof stored === 'number' && Number.isFinite(stored) && stored > 0) {
      this.containerWorkDeadlines.set(PERSISTED_WORK_DEADLINE_ID, stored);
    }
  }

  private currentContainerWorkDeadline(): number {
    let until = 0;
    for (const deadline of this.containerWorkDeadlines.values()) {
      if (deadline > until) until = deadline;
    }
    return until;
  }

  private async persistContainerWorkDeadline(): Promise<void> {
    const now = Date.now();
    for (const [id, deadline] of this.containerWorkDeadlines) {
      if (deadline <= now) this.containerWorkDeadlines.delete(id);
    }
    const until = this.currentContainerWorkDeadline();
    if (until > 0) {
      await this.ctx.storage.put(CONTAINER_WORK_UNTIL_STORAGE_KEY, until);
      this.storedWorkDeadlinePresent = true;
    } else if (this.storedWorkDeadlinePresent) {
      await this.ctx.storage.delete(CONTAINER_WORK_UNTIL_STORAGE_KEY);
      this.storedWorkDeadlinePresent = false;
    }
  }

  private async beginContainerWork(durationMs: number): Promise<number> {
    const leaseId = this.nextContainerWorkDeadlineId++;
    const until = Date.now() + durationMs;
    try {
      await this.serializeWorkDeadlineTransaction(async () => {
        await this.adoptStoredWorkDeadline();
        this.containerWorkDeadlines.set(leaseId, until);
        await this.persistContainerWorkDeadline();
      });
    } catch (error) {
      this.containerWorkDeadlines.delete(leaseId);
      throw error;
    }
    return leaseId;
  }

  private async settleContainerWork(leaseId: number, durationMs: number | null): Promise<void> {
    const until = durationMs === null ? 0 : Date.now() + durationMs;
    try {
      await this.serializeWorkDeadlineTransaction(async () => {
        await this.adoptStoredWorkDeadline();
        const previous = this.containerWorkDeadlines.get(leaseId);
        if (until > 0) {
          this.containerWorkDeadlines.set(leaseId, until);
        } else {
          this.containerWorkDeadlines.delete(leaseId);
        }
        try {
          await this.persistContainerWorkDeadline();
        } catch (error) {
          if (previous === undefined) {
            this.containerWorkDeadlines.delete(leaseId);
          } else {
            this.containerWorkDeadlines.set(leaseId, previous);
          }
          throw error;
        }
      });
    } catch {
      // Keep the provisional deadline in memory and storage; it expires on its own.
    }
  }

  private async markContainerWorkPending(durationMs: number): Promise<void> {
    const until = Date.now() + durationMs;
    const existing = this.containerWorkDeadlines.get(BACKGROUND_WORK_DEADLINE_ID) ?? 0;
    if (until > existing) this.containerWorkDeadlines.set(BACKGROUND_WORK_DEADLINE_ID, until);
    try {
      await this.serializeWorkDeadlineTransaction(async () => {
        await this.adoptStoredWorkDeadline();
        const current = this.containerWorkDeadlines.get(BACKGROUND_WORK_DEADLINE_ID) ?? 0;
        if (until > current) this.containerWorkDeadlines.set(BACKGROUND_WORK_DEADLINE_ID, until);
        await this.persistContainerWorkDeadline();
      });
    } catch {
      // The in-memory deadline still guards this live object; expiry unblocks the slot.
    }
  }

  private serializeWorkDeadlineTransaction<T>(run: () => Promise<T>): Promise<T> {
    const next = this.workDeadlineTransactions.then(run, run);
    this.workDeadlineTransactions = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  private serializeScopeTransaction<T>(run: () => Promise<T>): Promise<T> {
    const next = this.scopeTransactions.then(run, run);
    this.scopeTransactions = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  // Token loading shares the scope transaction queue with rotation and clearing so a stale
  // read can never overwrite a newly rotated or cleared token.
  private ensureControlToken(): Promise<string> {
    return this.serializeScopeTransaction(() => this.loadOrCreateControlToken());
  }

  private async loadOrCreateControlToken(): Promise<string> {
    if (this.controlToken !== null) return this.controlToken;
    const stored = await this.ctx.storage.get<string>(CONTROL_TOKEN_STORAGE_KEY);
    let token = typeof stored === 'string' && stored.length > 0 ? stored : null;
    if (token === null) {
      token = randomControlToken();
      await this.ctx.storage.put(CONTROL_TOKEN_STORAGE_KEY, token);
    }
    this.setControlToken(token);
    return token;
  }

  private async rotateControlToken(): Promise<void> {
    const token = randomControlToken();
    await this.ctx.storage.put(CONTROL_TOKEN_STORAGE_KEY, token);
    this.setControlToken(token);
  }

  private setControlToken(token: string): void {
    this.controlToken = token;
    this.envVars = { ...this.envVars, KILO_BENCHMARK_CONTROL_TOKEN: token };
  }

  private destroyContainerForAdmin(): Promise<Response> {
    return this.serializeScopeTransaction(async () => {
      if (this.activeContainerRequests > 0 || this.activeResponseStreams.size > 0) {
        return Response.json({ error: 'container busy with an active request' }, { status: 503 });
      }
      await this.destroy();
      await this.clearPersistedContainerStateLocked();
      return new Response('destroyed');
    });
  }

  // Must run inside a scope transaction so a concurrent request cannot recreate state while
  // the clear is in progress.
  private async clearPersistedContainerStateLocked(): Promise<void> {
    this.controlToken = null;
    this.reusableIdleStopToken = null;
    for (const release of [...this.activeResponseStreams]) release();
    this.envVars = {
      PORT: String(CONTAINER_PORT),
      KILO_CLI_API_URL: this.env.KILO_CLI_API_URL,
      KILO_BENCHMARK_CASE_TTL_MS: String(BENCHMARK_CASE_TTL_MS),
      KILO_BENCHMARK_DEFAULT_ORG_ID: DEFAULT_BENCHMARK_ORG_ID,
      [BENCHMARK_CASE_PROTOCOL_ENV]: CASE_PROTOCOL_ENV,
    };
    await Promise.all([
      this.serializeWorkDeadlineTransaction(async () => {
        this.containerWorkDeadlines.clear();
        this.containerWorkBaselineLoaded = false;
        await this.ctx.storage.delete(CONTAINER_WORK_UNTIL_STORAGE_KEY);
        this.storedWorkDeadlinePresent = false;
        this.containerWorkBaselineLoaded = true;
      }),
      this.ctx.storage.delete(CONTROL_TOKEN_STORAGE_KEY),
      this.ctx.storage.delete(CONTAINER_SCOPE_STORAGE_KEY),
    ]);
  }

  private async fetchContainer(request: Request): Promise<Response> {
    const token = await this.ensureControlToken();
    const headers = new Headers(request.headers);
    headers.set(BENCHMARK_CONTROL_TOKEN_HEADER, token);
    return super.fetch(withCallerCancellation(request, headers));
  }

  private async forwardTrackedRun(request: Request): Promise<Response> {
    const lease = await this.beginContainerWork(CONTAINER_ABORTED_WORK_WINDOW_MS);
    try {
      const response = await this.forwardToContainer(request);
      await this.recordRunResponse(lease, response, request.signal.aborted);
      return response;
    } catch (error) {
      const notReached = error instanceof Error && isContainerNotReachedBody(error.message);
      await this.settleContainerWork(
        lease,
        request.signal.aborted || !notReached ? CONTAINER_ABORTED_WORK_WINDOW_MS : null
      );
      throw error;
    }
  }

  private async recordRunResponse(
    lease: number,
    response: Response,
    callerGone: boolean
  ): Promise<void> {
    if (callerGone) {
      await this.settleContainerWork(lease, CONTAINER_ABORTED_WORK_WINDOW_MS);
      return;
    }
    await this.recordRunDeliveryWork(lease, response);
  }

  private async recordCancelResponse(response: Response): Promise<void> {
    if (this.deliveryWorkPending(response)) {
      await this.markContainerWorkPending(BENCHMARK_CONTAINER_DELIVERY_WINDOW_MS);
    }
  }

  private deliveryWorkPending(response: Response): boolean {
    const deliveryState = response.headers.get(BENCHMARK_DELIVERY_STATE_HEADER);
    if (deliveryState === RUN_DELIVERY_SETTLED) return false;
    return deliveryState === 'retrying' || response.ok || response.status === 409;
  }

  // A settled response only says this request has no pending delivery. Settling its lease
  // leaves any deadline from earlier work untouched.
  private async recordRunDeliveryWork(lease: number, response: Response): Promise<void> {
    if (this.deliveryWorkPending(response)) {
      await this.settleContainerWork(lease, BENCHMARK_CONTAINER_DELIVERY_WINDOW_MS);
    } else {
      await this.settleContainerWork(lease, null);
    }
  }

  private async forwardToContainer(request: Request): Promise<Response> {
    const response = await this.fetchContainer(request);
    if (response.status !== 500) return response;
    const body = await response.text();
    // A request that never reached the server cannot have started a paid call, so it
    // takes the same retryable 503 as a missing instance.
    if (isContainerNotReachedBody(body)) {
      return new Response(`${CONTAINER_NOT_REACHED_PREFIX}${body}`, { status: 503 });
    }
    // text() decoded the body, so the upstream encoding and length no longer describe it.
    const headers = new Headers(response.headers);
    headers.delete('content-encoding');
    headers.delete('content-length');
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  private async schedulePostRequestIdleStopIfEligible(
    request: Request,
    response: Response
  ): Promise<void> {
    try {
      await this.serializeIdleStopTransaction(async () => {
        const reusable = this.reusableIdleStopToken;
        this.reusableIdleStopToken = null;
        if (request.method !== 'POST') return;
        const path = new URL(request.url).pathname;
        if (path !== '/run' && path !== '/cancel') return;
        // A `/cancel` still reaches the container after its caller goes away, so only `/run`
        // gives up arming the idle stop when the caller's signal is already aborted.
        const callerGone = () => path === '/run' && request.signal.aborted;
        if (callerGone()) return;
        if (response.status !== 200 && response.status !== 409) return;
        // Responses without the settled marker come from an older container image during a
        // rolling deploy; keep the full `sleepAfter` fallback for them.
        if (response.headers.get(BENCHMARK_DELIVERY_STATE_HEADER) !== RUN_DELIVERY_SETTLED) return;
        if (this.activeContainerRequests !== 0) return;
        // Earlier work in this scope may still be delivering its result; keep the full
        // `sleepAfter` fallback instead of stopping the container under that delivery.
        if (await this.containerWorkPending()) return;
        const token = await this.nextIdleStopTokenForSchedule(reusable);
        // New work may have arrived while the token was persisted; that request cancels the
        // schedule, and arming one here would leave a live callback matching storage.
        if (callerGone() || this.activeContainerRequests !== 0) {
          return;
        }
        await this.schedule(POST_RUN_IDLE_STOP_DELAY_SECONDS, POST_RUN_IDLE_STOP_CALLBACK, token);
      });
    } catch {
      // Idle-stop bookkeeping must never alter an already completed container response.
    }
  }

  private async cancelScheduledIdleStop(): Promise<void> {
    await this.serializeIdleStopTransaction(async () => {
      this.reusableIdleStopToken = null;
      try {
        const token = await this.persistNextIdleStopToken();
        this.reusableIdleStopToken = {
          token,
          expiresAt: Date.now() + CONTAINER_ABORTED_WORK_WINDOW_MS,
        };
      } catch {
        // The `sleepAfter` fallback still bounds the container if the token cannot be persisted.
      }
      await this.clearIdleStopSchedule();
    });
  }

  private serializeIdleStopTransaction(run: () => Promise<void>): Promise<void> {
    const next = this.idleStopTransactions.then(run, run);
    this.idleStopTransactions = next.catch(() => {});
    return next;
  }

  private async clearIdleStopSchedule(): Promise<void> {
    try {
      const pending: unknown = this.deleteSchedules(POST_RUN_IDLE_STOP_CALLBACK);
      if (pending instanceof Promise) await pending.catch(() => {});
    } catch {
      // The `sleepAfter` fallback still bounds the container if clearing fails.
    }
  }

  private async nextIdleStopTokenForSchedule(
    reusable: { token: number; expiresAt: number } | null
  ): Promise<number> {
    if (reusable !== null && reusable.expiresAt > Date.now()) return reusable.token;
    return this.persistNextIdleStopToken();
  }

  private async persistNextIdleStopToken(): Promise<number> {
    const current = await this.currentIdleStopToken();
    const token = current + 1;
    await this.ctx.storage.put(IDLE_STOP_TOKEN_STORAGE_KEY, token);
    return token;
  }

  private async currentIdleStopToken(): Promise<number> {
    const stored = await this.ctx.storage.get<number>(IDLE_STOP_TOKEN_STORAGE_KEY);
    return typeof stored === 'number' ? stored : 0;
  }

  // Scheduled callback from the Container scheduler. The token makes a superseded or stale
  // schedule a no-op; an active request or a stopped container also leaves it alone.
  async postRunIdleStop(token?: unknown): Promise<void> {
    if (typeof token !== 'number') return;
    if (this.activeContainerRequests > 0 || this.activeResponseStreams.size > 0) return;
    try {
      await this.serializeScopeTransaction(async () => {
        if (this.activeContainerRequests > 0 || this.activeResponseStreams.size > 0) return;
        if (token !== (await this.currentIdleStopToken())) return;
        const state = await this.getState();
        if (
          token !== (await this.currentIdleStopToken()) ||
          this.activeContainerRequests > 0 ||
          this.activeResponseStreams.size > 0
        ) {
          return;
        }
        if (state.status !== 'running' && state.status !== 'healthy') return;
        if (await this.containerWorkPending()) return;
        await this.stop();
        await this.clearPersistedContainerStateLocked();
      });
    } catch {
      // A failed prompt shutdown leaves the normal `sleepAfter` fallback in place.
    }
  }

  // The paid generation of a `/run` is carried in a header so this guard never buffers the
  // case prompt. A generation cancelled while its request was in flight, or one that is no
  // longer the running canonical generation, is refused before the container is asked to
  // start; an unverifiable admission refuses too (fail closed).
  private async refusedRun(request: Request): Promise<Response | null> {
    const header = request.headers.get(PAID_GENERATION_HEADER);
    if (header === null) {
      // A debug run has no paid generation; it must still identify a per-run isolation scope
      // so it can never share a warm container with another run.
      const scope = request.headers.get(CONTAINER_SCOPE_HEADER);
      if (scope === null) {
        return Response.json(
          { error: 'paid generation or isolation scope header is required' },
          { status: 400 }
        );
      }
      if (decodeContainerScopeHeader(scope) === null) {
        return Response.json({ error: 'invalid container isolation scope' }, { status: 400 });
      }
      return null;
    }
    const generation = decodePaidGenerationHeader(header);
    if (generation === null) {
      return Response.json({ error: 'invalid paid generation header' }, { status: 400 });
    }
    if (await this.isGenerationCancelled(generation)) return cancelledRunResponse();
    const admission = await this.admission(generation);
    if (!admission.live) return notStartedRunResponse(admission.reason);
    return null;
  }

  private async cancelPaidCase(request: Request): Promise<Response> {
    let body: unknown;
    try {
      body = await readJson(request);
    } catch {
      return Response.json({ error: 'invalid JSON body' }, { status: 400 });
    }
    const parsed = CancelRequestSchema.safeParse(body);
    if (!parsed.success) {
      return Response.json(
        {
          error:
            'execution with runId, model, variant, rep, caseId and attemptStartedAt is required',
        },
        { status: 400 }
      );
    }
    const generation = parsed.data.execution;
    // Durable first: even if the rest of this handler fails or the object restarts, the
    // generation cannot start later.
    await this.recordCancellation(generation);

    const key = paidGenerationKey(generation);
    const probe = this.probeRuns.get(key);
    if (probe !== undefined) {
      this.probeRuns.delete(key);
      probe.abort('cancelled');
      return Response.json({ cancelled: true, state: 'killed' });
    }
    const state = await this.getState();
    if (state.status !== 'running' && state.status !== 'healthy') {
      return Response.json({ cancelled: false, state: 'not_running' });
    }
    // Only clear a pending prompt shutdown once this cancel will actually reach the
    // container; the early returns above leave any armed idle stop untouched.
    await this.cancelScheduledIdleStop();
    // The request is rebuilt without the caller's signal: a pause must stop the subprocess
    // even when the request that carries it ends. An instance with no running container has
    // no subprocess of any generation, and answering above keeps it asleep.
    try {
      const response = await this.fetchContainer(
        new Request(`http://${INTERNAL_HOST}/cancel`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ execution: generation }),
        })
      );
      await this.recordCancelResponse(response);
      return response;
    } catch (error) {
      const notReached = error instanceof Error && isContainerNotReachedBody(error.message);
      if (!notReached) await this.markContainerWorkPending(BENCHMARK_CONTAINER_DELIVERY_WINDOW_MS);
      throw error;
    }
  }

  private async runProbe(request: Request): Promise<Response> {
    let payload: unknown;
    try {
      payload = await readJson(request);
    } catch {
      return runnerState('invalid', 400);
    }
    const parsed = ProbeRequestSchema.safeParse(payload);
    if (!parsed.success) return runnerState('invalid', 400);
    const { execution, endpoint, inference, body, timeoutMs } = parsed.data;
    if (await this.isGenerationCancelled(execution)) return runnerState('cancelled', 409);
    const admission = await this.admission(execution);
    if (!admission.live) {
      return runnerState(admission.reason, admission.reason === 'ledger_unavailable' ? 503 : 409);
    }

    const key = paidGenerationKey(execution);
    if (this.probeRuns.has(key)) return runnerState('duplicate', 409);
    const controller = new AbortController();
    this.probeRuns.set(key, controller);
    const timer = setTimeout(
      () => controller.abort('timeout'),
      (timeoutMs ?? DECIDER_CLI_TIMEOUT_MS) + PROBE_TIMEOUT_MARGIN_MS
    );
    try {
      // The probe goes to the worker's case-inference route, never to a provider host: the
      // URL is built from the issued base and the fixed api, with the capability and the
      // signed invocation exactly as the CLI proxy sends them.
      const target = new URL(`${BENCHMARK_CASE_INFERENCE_PATH}/${endpoint}`, inference.url);
      // One id per actual probe model request. Repeated delivery of this same outbound
      // request keeps it, so a duplicated transport cannot admit twice; a new probe mints a
      // new one.
      const response = await fetch(target, {
        method: 'POST',
        headers: {
          authorization: inference.authorization,
          [inference.invocationHeader ?? BENCHMARK_CASE_HEADER]: inference.invocation,
          [BENCHMARK_MODEL_REQUEST_ID_HEADER]: crypto.randomUUID(),
          'content-type': 'application/json',
          accept: 'text/event-stream',
        },
        body,
        redirect: 'manual',
        signal: controller.signal,
      });
      const read = await readCapped(response, controller.signal);
      if ('failure' in read) {
        return controller.signal.aborted
          ? this.abortedProbe(controller)
          : runnerState('too_large', 502);
      }
      // A Worker refusal (no payer, paused, superseded) carries a trusted stop; an admitted
      // upstream reply never does, so a provider body cannot stop the case.
      const stop = trustedCaseStop(response);
      const headers: Record<string, string> = {
        'content-type': response.headers.get('content-type') ?? 'application/json',
      };
      if (stop !== null) headers[BENCHMARK_CASE_STOP_HEADER] = stop.reason;
      return new Response(read.bytes, { status: response.status, headers });
    } catch (error) {
      if (controller.signal.aborted) return this.abortedProbe(controller);
      this.logProbeFailure(execution, endpoint, error);
      return runnerState('gateway_error', 502);
    } finally {
      clearTimeout(timer);
      if (this.probeRuns.get(key) === controller) this.probeRuns.delete(key);
    }
  }

  private abortedProbe(controller: AbortController): Response {
    return controller.signal.reason === 'cancelled'
      ? runnerState('cancelled', 409)
      : runnerState('timeout', 504);
  }

  private async isGenerationCancelled(generation: PaidCaseGeneration): Promise<boolean> {
    const key = CANCELLED_STORAGE_PREFIX + paidGenerationKey(generation);
    try {
      const expiresAt = await this.ctx.storage.get<number>(key);
      if (expiresAt === undefined) return false;
      if (expiresAt > Date.now()) return true;
      await this.ctx.storage.delete(key);
      return false;
    } catch (error) {
      this.logStorageFailure('read', generation, error);
      return false;
    }
  }

  private async recordCancellation(generation: PaidCaseGeneration): Promise<void> {
    const now = Date.now();
    try {
      const stored = await this.ctx.storage.list<number>({ prefix: CANCELLED_STORAGE_PREFIX });
      for (const [key, expiresAt] of stored) {
        if (expiresAt <= now) await this.ctx.storage.delete(key);
      }
      await this.ctx.storage.put(
        CANCELLED_STORAGE_PREFIX + paidGenerationKey(generation),
        now + CANCELLED_GENERATION_TTL_MS
      );
    } catch (error) {
      // The cancellation still stops the call and the ledger recheck still applies; only
      // this restart-surviving note is lost, which the caller can re-send.
      this.logStorageFailure('write', generation, error);
    }
  }

  private logProbeFailure(generation: PaidCaseGeneration, endpoint: string, error: unknown): void {
    console.warn(
      JSON.stringify({
        event: 'benchmark_runner_probe_failed',
        runId: generation.runId,
        model: generation.model,
        rep: generation.rep,
        caseId: generation.caseId,
        attemptStartedAt: generation.attemptStartedAt,
        endpoint,
        error: formatError(error).error,
      })
    );
  }

  private logStorageFailure(
    operation: 'read' | 'write',
    generation: PaidCaseGeneration,
    error: unknown
  ): void {
    console.warn(
      JSON.stringify({
        event: 'benchmark_runner_tombstone_failed',
        operation,
        runId: generation.runId,
        model: generation.model,
        rep: generation.rep,
        caseId: generation.caseId,
        attemptStartedAt: generation.attemptStartedAt,
        error: formatError(error).error,
      })
    );
  }

  private async admission(generation: PaidCaseGeneration): Promise<PaidAdmissionCheck> {
    if (this.env.BENCH_DB === undefined) {
      return { live: false, reason: 'ledger_unavailable' };
    }
    return checkPaidCaseAdmission(this.env.BENCH_DB, generation);
  }
}
