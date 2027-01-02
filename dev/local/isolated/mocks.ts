import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { z } from 'zod';

type JsonValue = Record<string, unknown>;
const jsonObject = z.record(z.string(), z.unknown());
const MAX_BODY_BYTES = 1024 * 1024;

export type CapturedMail = {
  to: string;
  from: string;
  subject: string;
  text: string;
  html: string;
  createdAt: string;
};

export type BoundaryMocks = {
  origins: {
    mailgun: string;
    turnstile: string;
    stytch: string;
    stripe: string;
  };
  mail: {
    messages: CapturedMail[];
    waitForCode(to: string, timeoutMs?: number): Promise<string>;
  };
  stripe: {
    sessions: Array<JsonValue & { id: string; metadata: Record<string, string> }>;
    signWebhook(payload: string): string;
    completeCheckoutPayment(sessionId: string): {
      payload: string;
      signature: string;
      chargeId: string;
      paymentIntentId: string;
    };
  };
  close(): Promise<void>;
};

async function readBody(req: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  // Keep the socket writable long enough to send a 413 on early return.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size).toString('utf8');
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(data),
  });
  res.end(data);
}

function createMockServer(
  handle: (req: IncomingMessage, res: ServerResponse, body: string, contentType: string) => void,
  tls?: { key: string; cert: string }
): Server {
  const listener = async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const body = await readBody(req);
      if (body === undefined) {
        res.setHeader('connection', 'close');
        req.resume();
        sendJson(res, 413, { message: 'Request body too large' });
        return;
      }
      handle(req, res, body, req.headers['content-type'] ?? '');
    } catch (error) {
      if (res.destroyed || res.headersSent) {
        res.destroy();
      } else if (error instanceof SyntaxError || error instanceof z.ZodError) {
        sendJson(res, 400, { message: 'Invalid request body' });
      } else {
        sendJson(res, 500, { message: 'Mock request failed' });
      }
    }
  };
  return tls ? createHttpsServer(tls, listener) : createServer(listener);
}

function parseParams(body: string, contentType: string): JsonValue {
  return /application\/json/i.test(contentType)
    ? jsonObject.parse(JSON.parse(body))
    : Object.fromEntries(new URLSearchParams(body));
}

function setFormPath(target: Record<string, unknown>, key: string, value: string): void {
  const segments: Array<string | number> = [];
  let cursor = 0;
  const head = /^[^[]+/.exec(key);
  if (!head) {
    target[key] = value;
    return;
  }
  segments.push(head[0]);
  cursor = head[0].length;
  while (cursor < key.length) {
    const match = /^\[([^\]]*)\]/.exec(key.slice(cursor));
    if (!match) {
      target[key] = value;
      return;
    }
    const segment = match[1] ?? '';
    segments.push(/^\d+$/.test(segment) ? Number(segment) : segment);
    cursor += match[0].length;
  }
  const forbidden = new Set(['__proto__', 'prototype', 'constructor']);
  if (segments.some(segment => forbidden.has(String(segment)))) return;
  let current: Record<string | number, unknown> = target;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment === undefined) return;
    if (index === segments.length - 1) {
      current[segment] = value;
      return;
    }
    const next = segments[index + 1];
    if (next === undefined) return;
    const existing = Object.hasOwn(current, segment) ? current[segment] : undefined;
    if (existing === undefined || typeof existing !== 'object' || existing === null) {
      current[segment] = typeof next === 'number' ? [] : {};
    }
    current = current[segment] as Record<string | number, unknown>;
  }
}

function parseStripeParams(body: string, contentType: string): JsonValue {
  if (/application\/json/i.test(contentType)) {
    return jsonObject.parse(JSON.parse(body));
  }
  const parsed: Record<string, unknown> = {};
  for (const [key, value] of new URLSearchParams(body)) setFormPath(parsed, key, value);
  return parsed;
}

function compactObject(value: unknown): Record<string, string> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [
      key,
      typeof child === 'string' ? child : String(child),
    ])
  );
}

function stripeLineItems(params: JsonValue): JsonValue[] {
  const rawItems = params.line_items;
  if (!Array.isArray(rawItems)) return [];
  return rawItems.map((item, index) => {
    const record = typeof item === 'object' && item !== null ? (item as JsonValue) : {};
    const priceData =
      typeof record.price_data === 'object' && record.price_data !== null
        ? (record.price_data as JsonValue)
        : {};
    const productData =
      typeof priceData.product_data === 'object' && priceData.product_data !== null
        ? (priceData.product_data as JsonValue)
        : {};
    const metadata = compactObject(productData.metadata);
    const quantity = Number(record.quantity ?? 1) || 1;
    const unitAmount = Number(priceData.unit_amount ?? 0) || 0;
    const currency = typeof priceData.currency === 'string' ? priceData.currency : 'usd';
    const productId = `prod_test_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const priceId = `price_test_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    return {
      id: `li_test_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
      object: 'line_item',
      amount_subtotal: unitAmount * quantity,
      amount_total: unitAmount * quantity,
      currency,
      description: typeof productData.name === 'string' ? productData.name : null,
      metadata,
      quantity,
      price: {
        id: priceId,
        object: 'price',
        active: true,
        currency,
        metadata,
        product: {
          id: productId,
          object: 'product',
          active: true,
          metadata,
          name: typeof productData.name === 'string' ? productData.name : 'Local product',
        },
        type: 'one_time',
        unit_amount: unitAmount,
      },
      type: 'one_time',
      sequence: index + 1,
    };
  });
}

async function listen(server: Server, port: number, protocol = 'http'): Promise<string> {
  await once(server.listen(port, '127.0.0.1'), 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing mock server address');
  return `${protocol}://localhost:${address.port}`;
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  const closed = server[Symbol.asyncDispose]();
  server.closeAllConnections();
  await closed;
}

function decodeQuotedPrintable(value: string): string {
  return value
    .replace(/=\r?\n/g, '')
    .replace(/=([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

const mailBody = z.object({
  to: z.string().optional(),
  from: z.string().optional(),
  subject: z.string().optional(),
  text: z.string().optional(),
  html: z.string().optional(),
});
type ParsedMailBody = z.infer<typeof mailBody>;

function parseMailgunBody(body: string, contentType: string): ParsedMailBody {
  if (/multipart\/form-data/i.test(contentType)) {
    const boundary = /boundary="?([^";]+)"?/i.exec(contentType)?.[1];
    if (!boundary) return {};
    const result: ParsedMailBody = {};
    for (const part of body.split(`--${boundary}`)) {
      const match = /content-disposition: form-data; name="([^"]+)"/i.exec(part);
      if (!match) continue;
      const valueStart = part.indexOf('\r\n\r\n');
      if (valueStart === -1) continue;
      let value = part.slice(valueStart + 4).replace(/\r\n$/, '');
      if (contentType.includes('quoted-printable') || /=([0-9A-Fa-f]{2})/.test(value)) {
        value = decodeQuotedPrintable(value);
      }
      const name = match[1];
      if (
        name === 'to' ||
        name === 'from' ||
        name === 'subject' ||
        name === 'text' ||
        name === 'html'
      ) {
        result[name] = value;
      }
    }
    return result;
  }
  return mailBody.parse(parseParams(body, contentType));
}

export async function startBoundaryMocks(input: {
  ports: { mailgun: number; turnstile: number; stytch: number; stripe: number };
  apiToken: string;
  stripeWebhookSecret: string;
  stytchTls?: { key: string; cert: string };
}): Promise<BoundaryMocks> {
  const messages: CapturedMail[] = [];
  const mailWaiters = new Set<() => void>();
  let closed = false;
  const stripeSessions: Array<JsonValue & { id: string; metadata: Record<string, string> }> = [];
  const stripeCustomers = new Map<string, JsonValue>();
  const stripePaymentIntents = new Map<string, JsonValue>();
  const stripeLineItemsBySession = new Map<string, JsonValue[]>();
  const stripeCharges = new Map<string, JsonValue>();

  const mailgun = createMockServer((req, res, body, contentType) => {
    if (req.method !== 'POST' || !req.url?.includes('/messages')) {
      sendJson(res, 404, { message: 'not found' });
      return;
    }
    const parsed = parseMailgunBody(body, contentType);
    const mail: CapturedMail = {
      to: parsed.to ?? '',
      from: parsed.from ?? '',
      subject: parsed.subject ?? '',
      text: parsed.text ?? '',
      html: parsed.html ?? '',
      createdAt: new Date().toISOString(),
    };
    messages.push(mail);
    for (const waiter of mailWaiters) waiter();
    sendJson(res, 200, { id: `<${randomUUID()}@local.test>`, message: 'Queued. Thank you.' });
  });

  const turnstile = createMockServer((req, res, body, contentType) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { success: false, 'error-codes': ['method_not_allowed'] });
      return;
    }
    const parsed = parseParams(body, contentType);
    const token = typeof parsed.response === 'string' ? parsed.response : '';
    const secret = typeof parsed.secret === 'string' ? parsed.secret : '';
    const success = token.length > 0 && secret.length > 0;
    const action = token.startsWith('local-action:')
      ? token.slice('local-action:'.length)
      : typeof parsed.action === 'string'
        ? parsed.action
        : '';
    sendJson(res, 200, {
      success,
      'error-codes': success ? [] : ['invalid-input-response'],
      hostname: 'localhost',
      action,
    });
  });

  const stytch = createMockServer((req, res, body) => {
    if (req.method !== 'POST' || req.url !== '/v1/fingerprint/lookup') {
      sendJson(res, 404, { status_code: 404, error_type: 'not_found', error_message: 'not found' });
      return;
    }
    const parsed = jsonObject.parse(JSON.parse(body));
    const telemetryId = typeof parsed.telemetry_id === 'string' ? parsed.telemetry_id : 'local';
    const now = new Date();
    const expires = new Date(now.getTime() + 30 * 60 * 1000);
    const seed = `local-${telemetryId}`;
    sendJson(res, 200, {
      request_id: `request-${randomUUID()}`,
      telemetry_id: telemetryId,
      fingerprints: {
        network_fingerprint: `${seed}-network`,
        hardware_fingerprint: `${seed}-hardware`,
        browser_fingerprint: `${seed}-browser`,
        visitor_fingerprint: `${seed}-visitor`,
        visitor_id: `${seed}-visitor-id`,
        browser_id: `${seed}-browser-id`,
      },
      verdict: {
        action: 'ALLOW',
        reasons: [],
        detected_device_type: 'desktop',
        is_authentic_device: true,
        verdict_reason_overrides: [],
      },
      external_metadata: parsed.external_metadata ?? {},
      created_at: now.toISOString(),
      expires_at: expires.toISOString(),
      status_code: 200,
    });
  }, input.stytchTls);

  const stripe = createMockServer((req, res, body, contentType) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const params = req.method === 'GET' && !body ? {} : parseStripeParams(body, contentType);
    if (req.method === 'POST' && url.pathname === '/v1/customers') {
      const id = `cus_${randomUUID().slice(0, 12)}`;
      const customer = {
        id,
        object: 'customer',
        email: params.email ?? null,
        metadata: compactObject(params.metadata),
        created: Math.floor(Date.now() / 1000),
        livemode: false,
      };
      stripeCustomers.set(id, customer);
      sendJson(res, 200, customer);
      return;
    }
    if (req.method === 'GET' && url.pathname.startsWith('/v1/customers/')) {
      const id = url.pathname.split('/').pop() ?? '';
      sendJson(res, 200, stripeCustomers.get(id) ?? { id, object: 'customer', metadata: {} });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/checkout/sessions') {
      const id = `cs_test_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
      const metadata = compactObject(params.metadata);
      const paymentIntentData =
        typeof params.payment_intent_data === 'object' && params.payment_intent_data !== null
          ? (params.payment_intent_data as JsonValue)
          : {};
      const paymentIntentMetadata = compactObject(paymentIntentData.metadata);
      const paymentIntentId = `pi_test_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
      const lineItems = stripeLineItems(params);
      const amountTotal =
        lineItems.reduce((total, line) => total + Number(line.amount_total ?? 0), 0) ||
        Number(params.amount_total ?? 0) ||
        500;
      const customer =
        typeof params.customer === 'string' && params.customer !== ''
          ? params.customer
          : (() => {
              const generatedId = `cus_${randomUUID().slice(0, 12)}`;
              stripeCustomers.set(generatedId, {
                id: generatedId,
                object: 'customer',
                metadata: {},
                created: Math.floor(Date.now() / 1000),
                livemode: false,
              });
              return generatedId;
            })();
      const session = {
        id,
        object: 'checkout.session',
        mode: params.mode ?? 'payment',
        status: 'open',
        payment_status: 'unpaid',
        customer,
        url: `${origins.stripe}/checkout/${id}`,
        success_url: params.success_url ?? null,
        cancel_url: params.cancel_url ?? null,
        amount_total: amountTotal,
        currency: 'usd',
        metadata,
        payment_intent: paymentIntentId,
        created: Math.floor(Date.now() / 1000),
        livemode: false,
        line_items: { object: 'list', data: lineItems, has_more: false },
      } satisfies JsonValue & { id: string; metadata: Record<string, string> };
      stripeSessions.push(session);
      stripeLineItemsBySession.set(id, lineItems);
      stripePaymentIntents.set(paymentIntentId, {
        id: paymentIntentId,
        object: 'payment_intent',
        amount: amountTotal,
        amount_received: 0,
        currency: 'usd',
        status: 'requires_confirmation',
        customer,
        metadata: paymentIntentMetadata,
        latest_charge: null,
        payment_method: null,
      });
      sendJson(res, 200, session);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/checkout/sessions') {
      const paymentIntent = url.searchParams.get('payment_intent');
      const customer = url.searchParams.get('customer');
      const status = url.searchParams.get('status');
      const rawLimit = url.searchParams.get('limit');
      const limit = rawLimit === null ? null : Number(rawLimit);
      const filtered = stripeSessions.filter(session => {
        if (paymentIntent !== null && session.payment_intent !== paymentIntent) return false;
        if (customer !== null && session.customer !== customer) return false;
        if (status !== null && session.status !== status) return false;
        return true;
      });
      const data =
        limit !== null && Number.isFinite(limit) && limit > 0 ? filtered.slice(0, limit) : filtered;
      sendJson(res, 200, { object: 'list', data, has_more: false, url: '/v1/checkout/sessions' });
      return;
    }
    const sessionLineItemsMatch = /^\/v1\/checkout\/sessions\/([^/]+)\/line_items$/.exec(
      url.pathname
    );
    if (req.method === 'GET' && sessionLineItemsMatch) {
      const sessionId = sessionLineItemsMatch[1] ?? '';
      sendJson(res, 200, {
        object: 'list',
        data: stripeLineItemsBySession.get(sessionId) ?? [],
        has_more: false,
        url: `${url.pathname}`,
      });
      return;
    }
    const sessionMatch = /^\/v1\/checkout\/sessions\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'GET' && sessionMatch) {
      const id = sessionMatch[1] ?? '';
      const session = stripeSessions.find(candidate => candidate.id === id);
      sendJson(
        res,
        200,
        session ?? { id, object: 'checkout.session', status: 'open', metadata: {} }
      );
      return;
    }
    if (req.method === 'POST' && sessionLineItemsMatch === null) {
      const expireMatch = /^\/v1\/checkout\/sessions\/([^/]+)\/expire$/.exec(url.pathname);
      if (expireMatch) {
        const id = expireMatch[1] ?? '';
        const session = stripeSessions.find(candidate => candidate.id === id);
        if (session) session.status = 'expired';
        sendJson(res, 200, session ?? { id, object: 'checkout.session', status: 'expired' });
        return;
      }
    }
    if (req.method === 'GET' && url.pathname.startsWith('/v1/payment_intents/')) {
      const id = url.pathname.split('/').pop() ?? '';
      sendJson(
        res,
        200,
        stripePaymentIntents.get(id) ?? { id, object: 'payment_intent', metadata: {} }
      );
      return;
    }
    if (req.method === 'GET' && url.pathname.startsWith('/v1/charges/')) {
      const id = url.pathname.split('/').pop() ?? '';
      sendJson(res, 200, stripeCharges.get(id) ?? { id, object: 'charge', metadata: {} });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/invoice_payments') {
      sendJson(res, 200, { object: 'list', data: [], has_more: false, url: url.pathname });
      return;
    }
    if (req.method === 'GET' && url.pathname.startsWith('/v1/payment_methods/')) {
      const id = url.pathname.split('/').pop() ?? '';
      sendJson(res, 200, {
        id,
        object: 'payment_method',
        type: 'card',
        card: { brand: 'visa', last4: '4242', fingerprint: `fingerprint-${id}` },
      });
      return;
    }
    sendJson(res, 404, {
      error: {
        type: 'invalid_request_error',
        message: `Unsupported local Stripe path ${req.method} ${url.pathname}`,
      },
    });
  });

  async function close() {
    closed = true;
    for (const waiter of mailWaiters) waiter();
    const results = await Promise.allSettled([mailgun, turnstile, stytch, stripe].map(closeServer));
    const failures = results.filter(result => result.status === 'rejected');
    if (failures.length) {
      throw new AggregateError(
        failures.map(failure => failure.reason),
        'Failed to close boundary mocks'
      );
    }
  }

  let origins: BoundaryMocks['origins'];
  try {
    origins = {
      mailgun: await listen(mailgun, input.ports.mailgun),
      turnstile: await listen(turnstile, input.ports.turnstile),
      stytch: await listen(stytch, input.ports.stytch, input.stytchTls ? 'https' : 'http'),
      stripe: await listen(stripe, input.ports.stripe),
    };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        'Failed to start and clean up boundary mocks'
      );
    }
    throw error;
  }
  return {
    origins,
    mail: {
      messages,
      waitForCode(to: string, timeoutMs = 30_000): Promise<string> {
        const { promise, resolve, reject } = Promise.withResolvers<string>();
        const check = () => {
          if (closed) {
            reject(new Error('Mail mock closed while waiting for a sign-in code'));
            return;
          }
          const mail = messages.findLast(message =>
            message.to.toLowerCase().includes(to.toLowerCase())
          );
          if (!mail) return;
          const code = /(?<!\d)(\d{6})(?!\d)/.exec(`${mail.text}\n${mail.html}`)?.[1];
          if (code !== undefined) resolve(code);
        };
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for a sign-in code for ${to}`));
        }, timeoutMs);
        mailWaiters.add(check);
        check();
        return promise.finally(() => {
          clearTimeout(timer);
          mailWaiters.delete(check);
        });
      },
    },
    stripe: {
      sessions: stripeSessions,
      signWebhook(payload: string): string {
        const timestamp = Math.floor(Date.now() / 1000);
        const signature = createHmac('sha256', input.stripeWebhookSecret)
          .update(`${timestamp}.${payload}`)
          .digest('hex');
        return `t=${timestamp},v1=${signature}`;
      },
      completeCheckoutPayment(sessionId: string) {
        const session = stripeSessions.find(candidate => candidate.id === sessionId);
        if (!session) throw new Error(`Unknown local Stripe checkout session ${sessionId}`);
        const paymentIntentId = String(session.payment_intent ?? '');
        const paymentIntent = stripePaymentIntents.get(paymentIntentId);
        if (!paymentIntent)
          throw new Error(`Unknown local Stripe payment intent ${paymentIntentId}`);
        const created = Math.floor(Date.now() / 1000);
        const chargeId = `ch_test_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
        const paymentMethodId = `pm_test_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
        session.status = 'complete';
        session.payment_status = 'paid';
        paymentIntent.status = 'succeeded';
        paymentIntent.amount_received = paymentIntent.amount;
        paymentIntent.latest_charge = chargeId;
        paymentIntent.payment_method = paymentMethodId;
        const charge = {
          id: chargeId,
          object: 'charge',
          amount: session.amount_total,
          amount_captured: session.amount_total,
          created,
          currency: session.currency ?? 'usd',
          customer: session.customer ?? null,
          invoice: null,
          livemode: false,
          metadata: paymentIntent.metadata ?? {},
          paid: true,
          payment_intent: paymentIntentId,
          payment_method_details: {
            type: 'card',
            card: { brand: 'visa', last4: '4242', fingerprint: `fp-${sessionId}` },
          },
          refunded: false,
          status: 'succeeded',
        };
        stripeCharges.set(chargeId, charge);
        const event = {
          id: `evt_test_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
          object: 'event',
          api_version: '2026-09-30.endive',
          created,
          livemode: false,
          type: 'charge.succeeded',
          data: { object: charge },
          pending_webhooks: 1,
          request: { id: null, idempotency_key: null },
        };
        const payload = JSON.stringify(event);
        const timestamp = Math.floor(Date.now() / 1000);
        const signature = `t=${timestamp},v1=${createHmac('sha256', input.stripeWebhookSecret)
          .update(`${timestamp}.${payload}`)
          .digest('hex')}`;
        return {
          payload,
          signature,
          chargeId,
          paymentIntentId,
        };
      },
    },
    close,
  };
}

export function assertMockAuthorization(req: IncomingMessage, expectedToken: string): boolean {
  const header = req.headers.authorization ?? '';
  return header === `Bearer ${expectedToken}`;
}
