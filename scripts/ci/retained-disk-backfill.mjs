#!/usr/bin/env node
/**
 * Runs one explicit retained AWS BYOC disk backfill invocation from the manual
 * `retained-disk-backfill.yml` workflow. It decrypts the operator's encrypted
 * candidate envelope with the protected environment secret, masks every
 * decrypted identifier in GitHub Actions before use, mints only the mode's
 * workflow-scoped STS service token, calls the cloud-agent-next operator route,
 * and writes a sanitized decision summary without identifiers.
 *
 * It never prints the GitHub OIDC token, the STS token, raw response bodies,
 * candidate identifiers beyond their own `::add-mask::` commands, or the key.
 * All failures use fixed codes.
 */
import {
  constants,
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  privateDecrypt,
  publicEncrypt,
  randomBytes,
} from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const BACKFILL_MAX_CANDIDATES = 25;
export const BACKFILL_PILOT_APPLY_MAX_CANDIDATES = 5;
export const BACKFILL_MAX_BODY_BYTES = 64 * 1024;
export const BACKFILL_MAX_ENCRYPTED_CHARS = 256 * 1024;
export const BACKFILL_STS_ORIGIN = 'https://sts.kilo-sts.dev';
export const BACKFILL_DEFAULT_API_URL = 'https://cloud-agent-next.kilosessions.ai';
export const BACKFILL_ENCRYPTED_CANDIDATES_ENV = 'BACKFILL_ENCRYPTED_CANDIDATES';
export const BACKFILL_CANDIDATES_PRIVATE_KEY_ENV = 'BACKFILL_CANDIDATES_PRIVATE_KEY';
export const BACKFILL_PUBLIC_KEY_PATH = fileURLToPath(
  new URL('./retained-disk-backfill-public-key.pub', import.meta.url)
);
export const BACKFILL_SCOPES = {
  'dry-run': 'cloud-agent-next:retained-disk-backfill.dry-run',
  apply: 'cloud-agent-next:retained-disk-backfill.apply',
};

const JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const ENVELOPE_VERSION = 1;
const ENVELOPE_ALG = 'RSA-OAEP-256+A256GCM';
const ENVELOPE_AAD = Buffer.from('retained-disk-backfill:v1', 'utf8');
const CANDIDATE_FIELDS = ['sandboxId', 'sessionId', 'generation', 'allocationId', 'installation'];

export class BackfillRefusal extends Error {
  constructor(code) {
    super(code);
    this.name = 'BackfillRefusal';
    this.code = code;
  }
}

const refuse = code => {
  throw new BackfillRefusal(code);
};

function assertJwt(value, code) {
  if (typeof value !== 'string' || !JWT.test(value)) refuse(code);
  return value;
}

function decodeBase64(value, maxLength) {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    refuse('invalid_encrypted_candidates');
  }
  if (!BASE64.test(value)) refuse('invalid_encrypted_candidates');
  return Buffer.from(value, 'base64');
}

export function parseCandidates(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    refuse('invalid_candidates_json');
  }
  if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > BACKFILL_MAX_CANDIDATES) {
    refuse('invalid_candidates');
  }
  const allowedKeys = new Set(CANDIDATE_FIELDS);
  const requiredKeys = ['sandboxId', 'sessionId', 'generation', 'allocationId'];
  const patterns = {
    sandboxId: /^(?:sbx|ses|crv)-[0-9a-f]{48}$/,
    sessionId:
      /^workspace_[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/,
    generation: /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    allocationId: /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    installation: /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
  };
  for (const candidate of parsed) {
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
      refuse('invalid_candidates');
    }
    const keys = Object.keys(candidate);
    if (
      keys.some(key => !allowedKeys.has(key)) ||
      requiredKeys.some(key => !Object.hasOwn(candidate, key))
    ) {
      refuse('invalid_candidates');
    }
    for (const key of keys) {
      const value = candidate[key];
      if (typeof value !== 'string' || value.length === 0 || value.length > 256) {
        refuse('invalid_candidates');
      }
      if (!patterns[key].test(value)) refuse('invalid_candidates');
    }
  }
  return parsed;
}

export function encryptCandidates(rawCandidatesJson, publicKeyPem) {
  const candidates = parseCandidates(rawCandidatesJson);
  const plaintext = Buffer.from(JSON.stringify(candidates), 'utf8');
  if (plaintext.byteLength > BACKFILL_MAX_BODY_BYTES) refuse('candidates_too_large');
  let publicKey;
  try {
    publicKey = createPublicKey(publicKeyPem);
  } catch {
    refuse('invalid_public_key');
  }
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(ENVELOPE_AAD);
  const data = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  let encryptedKey;
  try {
    encryptedKey = publicEncrypt(
      { key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
      key
    );
  } catch {
    refuse('invalid_public_key');
  }
  const envelope = {
    v: ENVELOPE_VERSION,
    alg: ENVELOPE_ALG,
    key: encryptedKey.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: data.toString('base64'),
  };
  return Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64');
}

export function decryptCandidates(encrypted, privateKeyPem) {
  if (
    typeof encrypted !== 'string' ||
    encrypted.length === 0 ||
    encrypted.length > BACKFILL_MAX_ENCRYPTED_CHARS
  ) {
    refuse('invalid_encrypted_candidates');
  }
  let envelope;
  try {
    const encoded = encrypted.trim();
    if (!BASE64.test(encoded)) refuse('invalid_encrypted_candidates');
    envelope = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
  } catch (error) {
    if (error instanceof BackfillRefusal) throw error;
    refuse('invalid_encrypted_candidates');
  }
  if (
    typeof envelope !== 'object' ||
    envelope === null ||
    Array.isArray(envelope) ||
    envelope.v !== ENVELOPE_VERSION ||
    envelope.alg !== ENVELOPE_ALG
  ) {
    refuse('invalid_encrypted_candidates');
  }
  const encryptedKey = decodeBase64(envelope.key, 4096);
  const iv = decodeBase64(envelope.iv, 64);
  const tag = decodeBase64(envelope.tag, 64);
  const data = decodeBase64(envelope.data, BACKFILL_MAX_BODY_BYTES + 1024);
  if (iv.length !== 12 || tag.length !== 16) refuse('invalid_encrypted_candidates');
  if (typeof privateKeyPem !== 'string' || privateKeyPem.trim().length === 0) {
    refuse('candidates_key_unavailable');
  }
  let privateKey;
  try {
    privateKey = createPrivateKey(privateKeyPem);
  } catch {
    refuse('candidates_key_unavailable');
  }
  let plaintext;
  try {
    const key = privateDecrypt(
      { key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
      encryptedKey
    );
    if (key.length !== 32) refuse('decryption_failed');
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(ENVELOPE_AAD);
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch (error) {
    if (error instanceof BackfillRefusal) throw error;
    refuse('decryption_failed');
  }
  return parseCandidates(plaintext);
}

function candidateValues(candidates) {
  const values = new Set();
  for (const candidate of candidates) {
    for (const field of CANDIDATE_FIELDS) {
      const value = candidate[field];
      if (typeof value === 'string') values.add(value);
    }
  }
  return values;
}

function apiUrl(env) {
  const raw = env.CLOUD_AGENT_NEXT_URL?.trim() || BACKFILL_DEFAULT_API_URL;
  let url;
  try {
    url = new URL(raw);
  } catch {
    refuse('invalid_api_url');
  }
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) {
    refuse('invalid_api_url');
  }
  return url.origin;
}

async function postJson(fetchImpl, url, headers, body, timeoutMs) {
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    refuse('request_failed');
  }
  return response;
}

async function readJson(response) {
  try {
    return JSON.parse(await response.text());
  } catch {
    refuse('invalid_response');
  }
}

export async function mintBackfillToken({ mode, env, fetchImpl }) {
  const scope = BACKFILL_SCOPES[mode];
  if (scope === undefined) refuse('invalid_mode');
  const oidcUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const oidcRequestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!oidcUrl || !oidcRequestToken) refuse('oidc_unavailable');

  let oidcResponse;
  try {
    const url = new URL(oidcUrl);
    url.searchParams.set('audience', BACKFILL_STS_ORIGIN);
    oidcResponse = await fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${oidcRequestToken}` },
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    refuse('oidc_failed');
  }
  if (!oidcResponse.ok) refuse('oidc_failed');
  const oidcBody = await readJson(oidcResponse);
  const oidcToken = assertJwt(oidcBody?.value, 'invalid_oidc_token');

  const stsResponse = await postJson(
    fetchImpl,
    `${BACKFILL_STS_ORIGIN}/v1/token`,
    { Authorization: `Bearer ${oidcToken}`, 'content-type': 'application/json' },
    JSON.stringify({ tokens: [{ audience: 'cloud-agent-next', scope }] }),
    60_000
  );
  if (stsResponse.status !== 200) refuse('sts_failed');
  const stsBody = await readJson(stsResponse);
  const issued = Array.isArray(stsBody?.tokens) ? stsBody.tokens : [];
  const token = issued.length === 1 ? issued[0] : undefined;
  if (
    stsBody?.status !== 'ok' ||
    token?.status !== 'issued' ||
    token?.audience !== 'cloud-agent-next' ||
    token?.scope !== scope
  ) {
    refuse('sts_failed');
  }
  return assertJwt(token?.token, 'sts_failed');
}

function sanitizeResult(value, index, mode) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    refuse('invalid_response');
  }
  if (value.index !== index) refuse('invalid_response');
  const allowedDecisions =
    mode === 'dry-run'
      ? ['eligible', 'skipped']
      : ['skipped', 'destroyed', 'accepted', 'refused', 'retryable'];
  if (!allowedDecisions.includes(value.decision)) refuse('invalid_response');
  const result = { index, decision: value.decision };
  if (value.blocker !== undefined) {
    if (typeof value.blocker !== 'string' || !/^[a-z_]{1,64}$/.test(value.blocker)) {
      refuse('invalid_response');
    }
    result.blocker = value.blocker;
  }
  if (value.disk !== undefined) {
    const disk = value.disk;
    if (
      typeof disk !== 'object' ||
      disk === null ||
      Array.isArray(disk) ||
      typeof disk.generation !== 'string' ||
      typeof disk.allocationId !== 'string' ||
      (disk.installation !== undefined && typeof disk.installation !== 'string') ||
      typeof disk.retained !== 'boolean' ||
      typeof disk.generationMatches !== 'boolean' ||
      typeof disk.allocationMatches !== 'boolean' ||
      typeof disk.createdForAllocationMatches !== 'boolean' ||
      !['verified', 'mismatch', 'unavailable', 'not_checked'].includes(disk.installationCheck)
    ) {
      refuse('invalid_response');
    }
    result.disk = {
      retained: disk.retained,
      generationMatches: disk.generationMatches,
      allocationMatches: disk.allocationMatches,
      createdForAllocationMatches: disk.createdForAllocationMatches,
      installationCheck: disk.installationCheck,
    };
  }
  return result;
}

function summarize(mode, results) {
  const counts = {
    total: results.length,
    eligible: 0,
    skipped: 0,
    destroyed: 0,
    accepted: 0,
    refused: 0,
    retryable: 0,
  };
  for (const result of results) {
    if (result.decision === 'eligible') counts.eligible += 1;
    else if (result.decision === 'skipped') counts.skipped += 1;
    else if (result.decision === 'destroyed') counts.destroyed += 1;
    else if (result.decision === 'accepted') counts.accepted += 1;
    else if (result.decision === 'refused') counts.refused += 1;
    else counts.retryable += 1;
  }
  return { mode, counts, results };
}

export async function runBackfill({
  mode,
  encryptedCandidates,
  env,
  fetchImpl,
  allowExpansion = false,
  maskWrite,
}) {
  if (mode !== 'dry-run' && mode !== 'apply') refuse('invalid_mode');
  const candidates = decryptCandidates(
    encryptedCandidates,
    env[BACKFILL_CANDIDATES_PRIVATE_KEY_ENV] ?? ''
  );
  if (
    mode === 'apply' &&
    !allowExpansion &&
    candidates.length > BACKFILL_PILOT_APPLY_MAX_CANDIDATES
  ) {
    refuse('pilot_limit_exceeded');
  }
  const requestBody = JSON.stringify({ candidates });
  if (new TextEncoder().encode(requestBody).byteLength > BACKFILL_MAX_BODY_BYTES) {
    refuse('candidates_too_large');
  }
  if (env.GITHUB_ACTIONS === 'true') {
    const emit = maskWrite ?? (line => process.stdout.write(`${line}\n`));
    for (const value of candidateValues(candidates)) emit(`::add-mask::${value}`);
  }
  const token = await mintBackfillToken({ mode, env, fetchImpl });
  const response = await postJson(
    fetchImpl,
    `${apiUrl(env)}/internal/operator/retained-disk-backfill/${mode}`,
    {
      'x-kilo-service-authorization': `Bearer ${token}`,
      'content-type': 'application/json',
    },
    requestBody,
    180_000
  );
  if (response.status !== 200 && response.status !== 502 && response.status !== 503) {
    refuse('request_refused');
  }
  const body = await readJson(response);
  if (
    body?.mode !== mode ||
    !Array.isArray(body?.results) ||
    body.results.length !== candidates.length
  ) {
    if (response.status !== 200) refuse('request_refused');
    refuse('invalid_response');
  }
  const results = body.results.map((result, index) => sanitizeResult(result, index, mode));
  return summarize(mode, results);
}

export function summaryMarkdown(summary) {
  const lines = [
    `## Retained disk backfill (${summary.mode})`,
    '',
    `Total: ${summary.counts.total}, eligible: ${summary.counts.eligible}, skipped: ${summary.counts.skipped}, destroyed: ${summary.counts.destroyed}, accepted: ${summary.counts.accepted}, refused: ${summary.counts.refused}, retryable: ${summary.counts.retryable}`,
    '',
    '| # | Decision | Blocker | Retained | Generation match | Allocation match | Created-for-allocation match | Installation check |',
    '| ---: | --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const result of summary.results) {
    const disk = result.disk;
    lines.push(
      `| ${result.index} | ${result.decision} | ${result.blocker ?? ''} | ${
        disk ? String(disk.retained) : ''
      } | ${disk ? String(disk.generationMatches) : ''} | ${
        disk ? String(disk.allocationMatches) : ''
      } | ${disk ? String(disk.createdForAllocationMatches) : ''} | ${
        disk ? disk.installationCheck : ''
      } |`
    );
  }
  return `${lines.join('\n')}\n`;
}

export function summaryExitCode(summary) {
  const failedBlockers = new Set(['sandbox_call_failed', 'evidence_unavailable', 'not_attempted']);
  return summary.counts.retryable > 0 ||
    summary.results.some(
      result => result.blocker !== undefined && failedBlockers.has(result.blocker)
    )
    ? 1
    : 0;
}

async function main(argv) {
  let mode;
  let allowExpansion = false;
  let encrypt = false;
  let publicKeyPath = BACKFILL_PUBLIC_KEY_PATH;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--mode') {
      mode = argv[index + 1];
      index += 1;
    } else if (argv[index] === '--allow-expansion') {
      allowExpansion = true;
    } else if (argv[index] === '--encrypt') {
      encrypt = true;
    } else if (argv[index] === '--public-key') {
      publicKeyPath = argv[index + 1] ?? '';
      index += 1;
    } else {
      refuse('invalid_flag');
    }
  }
  if (encrypt) {
    if (mode !== undefined || allowExpansion) refuse('invalid_flag');
    let raw;
    let publicKeyPem;
    try {
      raw = readFileSync(0, 'utf8');
      publicKeyPem = readFileSync(publicKeyPath, 'utf8');
    } catch {
      refuse('public_key_unavailable');
    }
    process.stdout.write(`${encryptCandidates(raw, publicKeyPem)}\n`);
    return 0;
  }
  if (publicKeyPath !== BACKFILL_PUBLIC_KEY_PATH) refuse('invalid_flag');
  if (mode === undefined) refuse('invalid_mode');
  const summary = await runBackfill({
    mode,
    encryptedCandidates: process.env[BACKFILL_ENCRYPTED_CANDIDATES_ENV] ?? '',
    env: process.env,
    fetchImpl: fetch,
    allowExpansion,
  });
  writeFileSync('retained-disk-backfill-summary.json', `${JSON.stringify(summary, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(summary)}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summaryMarkdown(summary));
  }
  return summaryExitCode(summary);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    exitCode => {
      process.exitCode = exitCode;
    },
    error => {
      const code = error instanceof BackfillRefusal ? error.code : 'request_failed';
      process.stderr.write(`retained-disk-backfill: refused (${code})\n`);
      process.exitCode = 1;
    }
  );
}
