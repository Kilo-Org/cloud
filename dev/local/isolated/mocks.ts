import { createHmac, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';

type JsonValue = Record<string, unknown>;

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
  };
  close(): Promise<void>;
};

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(data),
  });
  res.end(data);
}

function parseFormValue(value: string): Record<string, string> {
  const params = new URLSearchParams(value);
  const record: Record<string, string> = {};
  for (const [key, entry] of params) record[key] = entry;
  return record;
}

function listen(server: Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise(resolve => server.close(() => resolve()));
}

function decodeQuotedPrintable(value: string): string {
  return value
    .replace(/=\r?\n/g, '')
    .replace(/=([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

type ParsedMailBody = {
  to?: string;
  from?: string;
  subject?: string;
  text?: string;
  html?: string;
};

function parseMailgunBody(body: string, contentType: string): ParsedMailBody {
  if (contentType.includes('application/json')) {
    return JSON.parse(body) as ParsedMailBody;
  }
  if (contentType.includes('multipart/form-data')) {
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
      const name = match[1] as keyof ParsedMailBody;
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
  return parseFormValue(body);
}

export async function startBoundaryMocks(input: {
  ports: { mailgun: number; turnstile: number; stytch: number; stripe: number };
  apiToken: string;
  stripeWebhookSecret: string;
  stytchTls?: { key: string; cert: string };
}): Promise<BoundaryMocks> {
  const messages: CapturedMail[] = [];
  const mailWaiters: Array<() => void> = [];
  const stripeSessions: Array<JsonValue & { id: string; metadata: Record<string, string> }> = [];
  const stripeCustomers = new Map<string, JsonValue>();
  const stripePaymentIntents = new Map<string, JsonValue>();

  const mailgun = createServer(async (req, res) => {
    try {
      if (req.method !== 'POST' || !req.url?.includes('/messages')) {
        sendJson(res, 404, { message: 'not found' });
        return;
      }
      const body = await readBody(req);
      const contentType = req.headers['content-type'] ?? '';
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
      for (const waiter of mailWaiters.splice(0)) waiter();
      sendJson(res, 200, { id: `<${randomUUID()}@local.test>`, message: 'Queued. Thank you.' });
    } catch (error) {
      sendJson(res, 500, { message: error instanceof Error ? error.message : String(error) });
    }
  });

  const turnstile = createServer(async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { success: false, 'error-codes': ['method_not_allowed'] });
      return;
    }
    const body = await readBody(req);
    const contentType = req.headers['content-type'] ?? '';
    const parsed = contentType.includes('application/json')
      ? JSON.parse(body)
      : parseFormValue(body);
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

  const stytchHandler = async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== 'POST' || req.url !== '/v1/fingerprint/lookup') {
      sendJson(res, 404, { status_code: 404, error_type: 'not_found', error_message: 'not found' });
      return;
    }
    const body = await readBody(req);
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(body) as Record<string, unknown>;
    } catch {
      parsed = {};
    }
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
  };
  const stytch = input.stytchTls
    ? createHttpsServer({ key: input.stytchTls.key, cert: input.stytchTls.cert }, stytchHandler)
    : createServer(stytchHandler);

  const stripe = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const body = await readBody(req);
    const contentType = req.headers['content-type'] ?? '';
    const params =
      body === ''
        ? {}
        : contentType.includes('application/json')
          ? JSON.parse(body)
          : parseFormValue(body);
    try {
      if (req.method === 'POST' && url.pathname === '/v1/customers') {
        const id = `cus_${randomUUID().slice(0, 12)}`;
        const customer = {
          id,
          object: 'customer',
          email: params.email ?? null,
          metadata: params.metadata ?? {},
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
        const metadata: Record<string, string> = {};
        for (const [key, value] of Object.entries(params)) {
          if (key.startsWith('metadata[') && key.endsWith(']')) {
            metadata[key.slice('metadata['.length, -1)] = String(value);
          }
        }
        const paymentIntentId = `pi_test_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
        const amountTotal = Number(params['line_items[0][price_data][unit_amount]'] ?? 0) || 500;
        const session = {
          id,
          object: 'checkout.session',
          mode: params.mode ?? 'payment',
          status: 'open',
          payment_status: 'unpaid',
          customer: params.customer ?? null,
          url: `http://localhost:${input.ports.stripe}/checkout/${id}`,
          success_url: params.success_url ?? null,
          cancel_url: params.cancel_url ?? null,
          amount_total: amountTotal,
          currency: 'usd',
          metadata,
          payment_intent: paymentIntentId,
          created: Math.floor(Date.now() / 1000),
          livemode: false,
        } satisfies JsonValue & { id: string; metadata: Record<string, string> };
        stripeSessions.push(session);
        stripePaymentIntents.set(paymentIntentId, {
          id: paymentIntentId,
          object: 'payment_intent',
          amount: amountTotal,
          currency: 'usd',
          status: 'succeeded',
          customer: params.customer ?? null,
          metadata,
          latest_charge: `ch_test_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
        });
        sendJson(res, 200, session);
        return;
      }
      if (req.method === 'GET' && url.pathname.startsWith('/v1/checkout/sessions/')) {
        const id = url.pathname.split('/').pop() ?? '';
        const session = stripeSessions.find(candidate => candidate.id === id);
        sendJson(
          res,
          200,
          session ?? { id, object: 'checkout.session', status: 'open', metadata: {} }
        );
        return;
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
      sendJson(res, 404, {
        error: {
          type: 'invalid_request_error',
          message: `Unsupported local Stripe path ${req.method} ${url.pathname}`,
        },
      });
    } catch (error) {
      sendJson(res, 500, {
        error: {
          type: 'api_error',
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
  });

  await Promise.all([
    listen(mailgun, input.ports.mailgun),
    listen(turnstile, input.ports.turnstile),
    listen(stytch, input.ports.stytch),
    listen(stripe, input.ports.stripe),
  ]);

  const base = (port: number) => `http://localhost:${port}`;
  return {
    origins: {
      mailgun: base(input.ports.mailgun),
      turnstile: base(input.ports.turnstile),
      stytch: input.stytchTls
        ? `https://localhost:${input.ports.stytch}`
        : base(input.ports.stytch),
      stripe: base(input.ports.stripe),
    },
    mail: {
      messages,
      waitForCode(to: string, timeoutMs = 30_000): Promise<string> {
        const deadline = Date.now() + timeoutMs;
        const codeFor = () => {
          const mail = [...messages]
            .reverse()
            .find(message => message.to.toLowerCase().includes(to.toLowerCase()));
          if (!mail) return undefined;
          const haystack = `${mail.text}\n${mail.html}`;
          const match = /(?<!\d)(\d{6})(?!\d)/.exec(haystack);
          return match?.[1];
        };
        return new Promise((resolve, reject) => {
          const check = () => {
            const code = codeFor();
            if (code !== undefined) {
              resolve(code);
              return;
            }
            if (Date.now() > deadline) {
              reject(new Error(`Timed out waiting for a sign-in code for ${to}`));
              return;
            }
            mailWaiters.push(check);
          };
          check();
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
    },
    async close() {
      await Promise.all([
        closeServer(mailgun),
        closeServer(turnstile),
        closeServer(stytch),
        closeServer(stripe),
      ]);
    },
  };
}

export function assertMockAuthorization(req: IncomingMessage, expectedToken: string): boolean {
  const header = req.headers.authorization ?? '';
  return header === `Bearer ${expectedToken}`;
}
