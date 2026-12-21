/**
 * SEP-2322 Multi Round-Trip Requests (MRTR) + Form Elicitation helpers for
 * OTP-protected admin and debug calls (`call_protected`).
 *
 * Security invariants (SEP-2322 Rules 4, 5, 6, 7):
 * - Emits `InputRequiredResult` (`resultType: "input_required"`) ONLY when the
 *   client explicitly declares form elicitation in per-request `clientCapabilities`.
 * - Integrity-protects `requestState` with HMAC-SHA256 derived from the server's
 *   authenticated grant credential (`kiloToken`) + principal + session binding.
 * - Binds `requestState` to: principal (`kiloUserId`), connection (`sessionId`),
 *   originating catalog `path`, SHA-256 digest of the canonical `input`, and a
 *   short expiry (`exp`). Single-use redemption is enforced server-side by the
 *   Durable Object (`verifyOtpAndClaim` atomically flips `status = 'used'`).
 */
import { z } from 'zod';

export const OTP_ELICITATION_KEY = 'otp_approval';

const RequestStatePayloadSchema = z.strictObject({
  v: z.literal(1),
  rid: z.string().min(1),
  uid: z.string().min(1),
  sid: z.string().min(1),
  path: z.string().min(1),
  inputHash: z.string().regex(/^[0-9a-f]{64}$/),
  exp: z.number().int().positive(),
});

export type OtpRequestStatePayload = z.infer<typeof RequestStatePayloadSchema>;

const ElicitFormResponseSchema = z
  .object({
    action: z.enum(['accept', 'decline', 'cancel']),
    content: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

export type OtpElicitationResponse = z.infer<typeof ElicitFormResponseSchema>;

export type InputRequiredResult = {
  resultType: 'input_required';
  inputRequests: Record<
    string,
    {
      method: 'elicitation/create';
      params: {
        mode: 'form';
        message: string;
        requestedSchema: {
          type: 'object';
          properties: Record<string, unknown>;
          required: string[];
        };
      };
    }
  >;
  requestState: string;
};

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Whether `clientCapabilities` advertises MCP form elicitation support.
 * Per MCP 2026-07-28, `elicitation: {}` implies form support by default,
 * `elicitation: { form: {} }` declares it explicitly, and `elicitation: { url: {} }`
 * without `form` declares URL-only elicitation (no form support).
 */
export function clientSupportsFormElicitation(
  clientCapabilities: Record<string, unknown> | undefined
): boolean {
  if (!clientCapabilities) return false;
  const elicitation = clientCapabilities['elicitation'];
  if (!isPlainObject(elicitation)) return false;
  if ('form' in elicitation) {
    return isPlainObject(elicitation['form']);
  }
  return !('url' in elicitation);
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const padded =
    input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

/** Deterministic SHA-256 hex digest of an input payload for request binding. */
export async function hashCanonicalInput(input: unknown): Promise<string> {
  const canonical = stableStringify(input === undefined ? null : input);
  const digest = await crypto.subtle.digest('SHA-256', ENCODER.encode(canonical));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map(item => stableStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter(k => record[k] !== undefined)
    .sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify(record[k])}`).join(',')}}`;
}

async function deriveMrtrHmacKey(secret: string, uid: string, sid: string): Promise<CryptoKey> {
  const keyMaterial = await crypto.subtle.digest(
    'SHA-256',
    ENCODER.encode(`kilo-mcp-mrtr-v1\u0000${secret}\u0000${uid}\u0000${sid}`)
  );
  return crypto.subtle.importKey('raw', keyMaterial, { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
}

/** Sign an integrity-protected opaque `requestState` token for a pending protected request. */
export async function signOtpRequestState(
  payload: OtpRequestStatePayload,
  secret: string
): Promise<string> {
  const body = bytesToBase64Url(ENCODER.encode(JSON.stringify(payload)));
  const key = await deriveMrtrHmacKey(secret, payload.uid, payload.sid);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, ENCODER.encode(body)));
  return `${body}.${bytesToBase64Url(mac)}`;
}

/**
 * Verify an attacker-controlled `requestState` token against the authenticated
 * principal, session, originating request (`path` + `input`), and wall clock.
 * Returns the verified payload or `null` on any mismatch, tampering, or expiry.
 */
export async function verifyOtpRequestState(options: {
  token: string;
  secret: string;
  expectedUid: string;
  expectedSid: string;
  expectedPath: string;
  expectedInputHash: string;
  nowMs?: number;
}): Promise<OtpRequestStatePayload | null> {
  const { token, secret, expectedUid, expectedSid, expectedPath, expectedInputHash } = options;
  const dot = token.indexOf('.');
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return null;
  const body = token.slice(0, dot);
  const sigB64 = token.slice(dot + 1);
  const presentedSig = base64UrlToBytes(sigB64);
  if (!presentedSig || presentedSig.length !== 32) return null;

  const key = await deriveMrtrHmacKey(secret, expectedUid, expectedSid);
  const expectedSig = new Uint8Array(await crypto.subtle.sign('HMAC', key, ENCODER.encode(body)));
  const expectedSigB64 = bytesToBase64Url(expectedSig);
  if (
    !constantTimeEqual(presentedSig, expectedSig) ||
    !constantTimeEqual(ENCODER.encode(sigB64), ENCODER.encode(expectedSigB64))
  ) {
    return null;
  }

  const rawBytes = base64UrlToBytes(body);
  if (!rawBytes) return null;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(DECODER.decode(rawBytes));
  } catch {
    return null;
  }
  const parsed = RequestStatePayloadSchema.safeParse(parsedJson);
  if (!parsed.success) return null;
  const data = parsed.data;
  const nowSec = Math.floor((options.nowMs ?? Date.now()) / 1000);
  if (
    data.uid !== expectedUid ||
    data.sid !== expectedSid ||
    data.path !== expectedPath ||
    data.inputHash !== expectedInputHash ||
    data.exp <= nowSec
  ) {
    return null;
  }
  return data;
}

/** Build the SEP-2322 `InputRequiredResult` requesting an OTP code via form elicitation. */
export function buildOtpElicitationResult(options: {
  path: string;
  requestState: string;
  retryMessage?: string;
}): InputRequiredResult {
  const message =
    options.retryMessage ??
    `Approve Kilo admin/debug call to "${options.path}" by entering the current code from your authenticator app.`;
  return {
    resultType: 'input_required',
    inputRequests: {
      [OTP_ELICITATION_KEY]: {
        method: 'elicitation/create',
        params: {
          mode: 'form',
          message,
          requestedSchema: {
            type: 'object',
            properties: {
              otp: {
                type: 'string',
                title: 'Authenticator Code',
                description: 'Current one-time code from your authenticator app.',
                minLength: 6,
                maxLength: 16,
              },
            },
            required: ['otp'],
          },
        },
      },
    },
    requestState: options.requestState,
  };
}

/**
 * Extract the `otp_approval` elicitation response from `params.inputResponses`.
 * Extra unrecognized keys are ignored per SEP-2322 Error Handling.
 */
export function extractOtpElicitationResponse(
  inputResponses: unknown
): OtpElicitationResponse | null {
  if (!isPlainObject(inputResponses)) return null;
  const raw = inputResponses[OTP_ELICITATION_KEY];
  const parsed = ElicitFormResponseSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}
