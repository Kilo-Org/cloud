import { Container } from '@cloudflare/containers';
import { BENCHMARK_MODEL_REQUEST_ID_HEADER } from '@kilocode/auto-routing-contracts';
import * as z from 'zod';
import { withCallerCancellation } from './caller-cancellation';
import { BENCHMARK_CASE_HEADER } from './case-inference-capability';
import {
  BENCHMARK_CASE_STOP_HEADER,
  CONTAINER_NOT_REACHED_PREFIX,
  DECIDER_CLI_TIMEOUT_MS,
  PAID_GENERATION_HEADER,
  PROBE_BODY_MAX_BYTES,
  PROBE_GATEWAY_ENDPOINTS,
  PROBE_RUNNER_HEADER,
  checkPaidCaseAdmission,
  decodePaidGenerationHeader,
  isContainerNotReachedBody,
  paidGenerationKey,
  trustedCaseStop,
  type PaidAdmissionCheck,
  type PaidAdmissionRefusalReason,
  type PaidCaseGeneration,
} from './cli-runner';

// A cancel outlives a Durable Object restart: the tombstone lives in object storage, so a
// late `/run` or `/probe` for that generation is refused even after the object is rebuilt.
const CANCELLED_GENERATION_TTL_MS = 15 * 60_000;
const CANCELLED_STORAGE_PREFIX = 'cancelled-generation:';
const PROBE_RESPONSE_MAX_BYTES = 8 * 1024 * 1024;
// The caller's own timeout is shorter, so a live caller classifies its timeout itself; this
// margin only bounds a request whose caller vanished before its signal fired.
const PROBE_TIMEOUT_MARGIN_MS = 5_000;
const INTERNAL_HOST = 'container';
const CONTROL_TOKEN_HEADER = 'x-benchmark-control-token';
const CONTROL_TOKEN_STORAGE_KEY = 'bench-control-token';
const CONTAINER_DIRTY_STORAGE_KEY = 'bench-container-dirty';
const DELIVERY_UNKNOWN_STORAGE_KEY = 'bench-delivery-unknown-until';
// server.mjs retries a result post for up to ~5.5 minutes after answering early.
const RESULT_DELIVERY_WINDOW_MS = 6 * 60_000;
// Legacy alarm callback name kept for rolling-deploy alarms that still fire after this code
// ships; the callback destroys the container instead of stopping it.
const POST_RUN_IDLE_STOP_CALLBACK = 'postRunIdleStop';
const RUN_DELIVERY_STATE_HEADER = 'x-kilo-benchmark-delivery-state';
const RUN_DELIVERY_SETTLED = 'settled';
// The idle-stop generation lives in durable storage so a Durable Object eviction during the
// grace window cannot reset it to a colliding value and silently skip the prompt shutdown.
const IDLE_STOP_TOKEN_STORAGE_KEY = 'post-run-idle-stop-token';

const PaidGenerationSchema = z.object({
  runId: z.string().min(1),
  token: z.string().min(1),
  model: z.string().min(1),
  variant: z.string(),
  rep: z.number().int(),
  caseId: z.string().min(1),
  attemptStartedAt: z.number().int().nonnegative(),
  canonicalGeneration: z.number().int().nonnegative().optional(),
  engineIdentity: z.string().min(1).optional(),
});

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
  execution: PaidGenerationSchema,
  endpoint: z.enum(PROBE_GATEWAY_ENDPOINTS),
  inference: CaseInferenceSchema,
  body: z.string().max(PROBE_BODY_MAX_BYTES),
  timeoutMs: z
    .number()
    .int()
    .min(1_000)
    .max(15 * 60_000)
    .optional(),
});

const CancelRequestSchema = z.object({ execution: PaidGenerationSchema });

const CASE_INFERENCE_PATH = '/case-inference';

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

function containerNotReached(message: string): Response {
  return new Response(`${CONTAINER_NOT_REACHED_PREFIX}${message}`, { status: 503 });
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
  defaultPort = 3000;
  // Only requests into the container renew this timer; the container's own result posts do
  // not. It covers the CLI timeout plus the whole result-delivery schedule in server.mjs.
  sleepAfter = '10m';
  // The CLI resolves every gateway endpoint from KILO_API_URL. Production
  // points at the real gateway; local dev overrides it via .dev.vars so the
  // benchmark runs against the local apps/web instance.
  envVars: Record<string, string> = { KILO_CLI_API_URL: this.env.KILO_CLI_API_URL };
  // Direct probe calls run in this object, not in the container, so the generation's abort
  // controller survives while another isolate asks to cancel it.
  private readonly probeRuns = new Map<string, AbortController>();
  private activeContainerRequests = 0;
  private pendingRecycle = false;
  private idleStopTransactions: Promise<void> = Promise.resolve();

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.host !== INTERNAL_HOST) {
      return new Response('not found', { status: 404 });
    }
    if (request.method === 'POST' && url.pathname === '/admin/destroy') {
      await this.cancelScheduledIdleStop();
      await this.serializeIdleStopTransaction(() => this.recycleContainerUnlocked());
      return new Response('destroyed');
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
      return this.trackContainerRequest(() => this.forwardToContainer(request), {
        admission: () => this.refusedRun(request),
        idleStopRequest: request,
        prepare: { isRun: true },
      });
    }
    if (request.method === 'POST' && url.pathname === '/warmup') {
      return this.trackContainerRequest(() => this.forwardToContainer(request), {
        prepare: { isRun: false },
      });
    }
    return new Response('not found', { status: 404 });
  }

  private async trackContainerRequest(
    run: () => Promise<Response>,
    options: {
      admission?: () => Promise<Response | null>;
      idleStopRequest?: Request;
      clearIdleStopBeforeRun?: boolean;
      prepare?: { isRun: boolean };
    } = {}
  ): Promise<Response> {
    // Count the request synchronously, before any await, so a firing idle callback can never
    // observe an idle container while this request is still being accepted, including while
    // its admission check is still pending.
    this.activeContainerRequests += 1;
    let response: Response | undefined;
    try {
      const refused = options.admission === undefined ? null : await options.admission();
      if (refused !== null) return refused;
      if (options.prepare !== undefined) {
        const blocked = await this.prepareContainerForUse(options.prepare.isRun);
        if (blocked !== null) return blocked;
      } else if (options.clearIdleStopBeforeRun !== false) {
        await this.cancelScheduledIdleStop();
      }
      response = await run();
      if (options.idleStopRequest !== undefined) {
        response = await this.preserveSettledResponse(options.idleStopRequest, response);
      }
      return response;
    } finally {
      this.activeContainerRequests -= 1;
      if (
        response !== undefined &&
        options.idleStopRequest !== undefined &&
        this.shouldRecycleSettledResponse(options.idleStopRequest, response)
      ) {
        // Another request may be active (for example awaiting admission). Keep the recycle
        // pending for this boot and run it as soon as the last request exits, including
        // refusal and error paths.
        this.pendingRecycle = true;
      }
      await this.drainPendingRecycle();
    }
  }

  // A dirty pooled container must never serve another case. Recycle it (destroy + rotate
  // the control token) before any new `/run` or `/warmup`; fail closed when another
  // container-bound request is still using it, while a result delivery is still retrying,
  // or when the destroy fails. `/run` marks the container dirty first so the marker survives
  // a Durable Object restart between requests.
  private async prepareContainerForUse(isRun: boolean): Promise<Response | null> {
    let blocked: Response | null = null;
    try {
      await this.serializeIdleStopTransaction(async () => {
        if (!(await this.containerNeedsRecycle())) {
          this.pendingRecycle = false;
          if (isRun) await this.markContainerDirty();
          await this.clearIdleStopSchedule();
          return;
        }
        if (this.activeContainerRequests > 1) {
          blocked = containerNotReached('container is busy with another request');
          return;
        }
        if (await this.containerHasPendingDelivery()) {
          blocked = containerNotReached('container is still delivering a result');
          return;
        }
        await this.clearIdleStopSchedule();
        if (this.activeContainerRequests > 1) {
          blocked = containerNotReached('container is busy with another request');
          return;
        }
        await this.recycleContainerUnlocked();
        if (isRun) await this.markContainerDirty();
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return containerNotReached(`dirty container could not be recycled: ${message}`);
    }
    return blocked;
  }

  // A missing marker means this slot predates durable recycling and may still hold an old
  // image or filesystem even when stopped. Destroy it before its first use regardless of the
  // reported state so a stopped legacy container can never resume with old state.
  private async containerNeedsRecycle(): Promise<boolean> {
    const stored = await this.ctx.storage.get<boolean>(CONTAINER_DIRTY_STORAGE_KEY);
    if (typeof stored === 'boolean') return stored;
    return true;
  }

  // A running container may still be retrying a result callback after the `/run` response.
  // Ask its health route before destroying it so the retry loop can persist the paid result.
  private async containerHasPendingDelivery(): Promise<boolean> {
    const state = await this.getState();
    if (state.status !== 'running' && state.status !== 'healthy') return false;
    try {
      const response = await super.fetch(
        new Request(`http://${INTERNAL_HOST}/health`, { method: 'GET' })
      );
      const deliveryState = response.headers.get(RUN_DELIVERY_STATE_HEADER);
      await response.body?.cancel().catch(() => {});
      if (response.status !== 200) return true;
      if (deliveryState === RUN_DELIVERY_SETTLED) {
        await this.ctx.storage.delete(DELIVERY_UNKNOWN_STORAGE_KEY);
        return false;
      }
      if (deliveryState === 'retrying') return true;
      // An older image does not report delivery state on /health; keep the container for
      // one delivery window before recycling it.
      const unknownUntil = await this.ctx.storage.get<number>(DELIVERY_UNKNOWN_STORAGE_KEY);
      if (typeof unknownUntil === 'number') return unknownUntil > Date.now();
      await this.ctx.storage.put(
        DELIVERY_UNKNOWN_STORAGE_KEY,
        Date.now() + RESULT_DELIVERY_WINDOW_MS
      );
      return true;
    } catch {
      return true;
    }
  }

  private async isContainerDirty(): Promise<boolean> {
    return (await this.ctx.storage.get<boolean>(CONTAINER_DIRTY_STORAGE_KEY)) === true;
  }

  private async markContainerDirty(): Promise<void> {
    await this.ctx.storage.put(CONTAINER_DIRTY_STORAGE_KEY, true);
  }

  private newControlToken(): string {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  }

  private async controlToken(): Promise<string> {
    let token = '';
    await this.serializeIdleStopTransaction(async () => {
      const stored = await this.ctx.storage.get<string>(CONTROL_TOKEN_STORAGE_KEY);
      if (typeof stored === 'string' && stored.length > 0) {
        token = stored;
        return;
      }
      token = this.newControlToken();
      await this.ctx.storage.put(CONTROL_TOKEN_STORAGE_KEY, token);
    });
    return token;
  }

  private async recycleContainerUnlocked(): Promise<void> {
    await this.destroy();
    await this.ctx.storage.put(CONTROL_TOKEN_STORAGE_KEY, this.newControlToken());
    await this.ctx.storage.put(CONTAINER_DIRTY_STORAGE_KEY, false);
    await this.ctx.storage.delete(DELIVERY_UNKNOWN_STORAGE_KEY);
    this.pendingRecycle = false;
  }

  private async prepareForwardedRequest(request: Request): Promise<Request> {
    const token = await this.controlToken();
    this.envVars = {
      KILO_CLI_API_URL: this.env.KILO_CLI_API_URL,
      BENCH_CONTROL_TOKEN: token,
    };
    const headers = new Headers(request.headers);
    headers.set(CONTROL_TOKEN_HEADER, token);
    return new Request(request, { headers });
  }

  private async forwardToContainer(request: Request): Promise<Response> {
    let forwarded: Request;
    try {
      forwarded = await this.prepareForwardedRequest(request);
    } catch (error) {
      return containerNotReached(
        `control token unavailable: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    const response = await super.fetch(withCallerCancellation(forwarded));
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

  // Once a settled `/run` (or `/cancel` on a dirty container) leaves the container idle,
  // destroy it immediately and rotate its control token so no later case can reuse its
  // filesystem, SQLite state or credentials.
  private shouldRecycleSettledResponse(request: Request, response: Response): boolean {
    if (request.method !== 'POST') return false;
    const path = new URL(request.url).pathname;
    if (path !== '/run' && path !== '/cancel') return false;
    // A `/cancel` still reaches the container after its caller goes away, so only `/run`
    // gives up recycling when the caller's signal is already aborted.
    if (path === '/run' && request.signal.aborted) return false;
    if (response.status !== 200 && response.status !== 409) return false;
    // Responses without the settled marker come from an older container image during a
    // rolling deploy; the pre-use dirty check still recycles before the next case.
    return response.headers.get(RUN_DELIVERY_STATE_HEADER) === RUN_DELIVERY_SETTLED;
  }

  // Fetch resolves when headers arrive, so a settled response's body may still be streaming
  // from the container. Read it into memory before any recycle destroys the producer.
  private async preserveSettledResponse(request: Request, response: Response): Promise<Response> {
    if (!this.shouldRecycleSettledResponse(request, response)) return response;
    try {
      const body = await response.arrayBuffer();
      const headers = new Headers(response.headers);
      headers.delete('content-encoding');
      headers.delete('content-length');
      return new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    } catch {
      // The stream is already failed or closed; let the caller observe the original response.
      return response;
    }
  }

  private async drainPendingRecycle(): Promise<void> {
    if (!this.pendingRecycle || this.activeContainerRequests !== 0) {
      return;
    }
    try {
      await this.serializeIdleStopTransaction(async () => {
        if (!this.pendingRecycle || this.activeContainerRequests !== 0) {
          return;
        }
        this.pendingRecycle = false;
        if (!(await this.isContainerDirty())) return;
        try {
          await this.recycleContainerUnlocked();
        } catch {
          // Leave the dirty marker in place so the next request retries or fails closed;
          // `sleepAfter` still bounds the container.
        }
      });
    } catch {
      // Recycle bookkeeping must never alter an already completed container response.
    }
  }

  private async cancelScheduledIdleStop(): Promise<void> {
    await this.serializeIdleStopTransaction(async () => {
      try {
        await this.nextIdleStopToken();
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

  private async nextIdleStopToken(): Promise<number> {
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
    if (this.activeContainerRequests > 0) return;
    try {
      if (token !== (await this.currentIdleStopToken())) return;
      const state = await this.getState();
      if (token !== (await this.currentIdleStopToken()) || this.activeContainerRequests > 0) {
        return;
      }
      if (state.status !== 'running' && state.status !== 'healthy') return;
      await this.serializeIdleStopTransaction(async () => {
        if (token !== (await this.currentIdleStopToken()) || this.activeContainerRequests > 0) {
          return;
        }
        await this.recycleContainerUnlocked();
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
    if (header === null) return null;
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
    // Another request may have recycled the container while this cancel waited; never start
    // a fresh container just to answer a cancel.
    const current = await this.getState();
    if (current.status !== 'running' && current.status !== 'healthy') {
      return Response.json({ cancelled: false, state: 'not_running' });
    }
    // The request is rebuilt without the caller's signal: a pause must stop the subprocess
    // even when the request that carries it ends. An instance with no running container has
    // no subprocess of any generation, and answering above keeps it asleep.
    const forwarded = await this.prepareForwardedRequest(
      new Request(`http://${INTERNAL_HOST}/cancel`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ execution: generation }),
      })
    );
    return super.fetch(forwarded);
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
      const target = new URL(`${CASE_INFERENCE_PATH}/${endpoint}`, inference.url);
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
    } catch {
      if (controller.signal.aborted) return this.abortedProbe(controller);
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
        error: error instanceof Error ? error.message : String(error),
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
