#!/usr/bin/env node
/**
 * Runs one explicit retained AWS BYOC disk backfill invocation from the manual
 * `retained-disk-backfill.yml` workflow. It mints only the mode's workflow-scoped
 * STS service token, calls the cloud-agent-next operator route with the explicit
 * candidate list, and writes a sanitized decision summary.
 *
 * It never prints the GitHub OIDC token, the STS token, raw response bodies, or
 * candidate identifiers. All failures use fixed codes.
 */
import { appendFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const BACKFILL_MAX_CANDIDATES = 25;
export const BACKFILL_MAX_BODY_BYTES = 64 * 1024;
export const BACKFILL_STS_ORIGIN = 'https://sts.kilo-sts.dev';
export const BACKFILL_DEFAULT_API_URL = 'https://cloud-agent-next.kilosessions.ai';
export const BACKFILL_SCOPES = {
  'dry-run': 'cloud-agent-next:retained-disk-backfill.dry-run',
  apply: 'cloud-agent-next:retained-disk-backfill.apply',
};

const JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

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

function parseCandidates(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    refuse('invalid_candidates_json');
  }
  if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > BACKFILL_MAX_CANDIDATES) {
    refuse('invalid_candidates');
  }
  const allowedKeys = new Set([
    'sandboxId',
    'sessionId',
    'generation',
    'allocationId',
    'installation',
  ]);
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
    mode === 'dry-run' ? ['eligible', 'skipped'] : ['skipped', 'destroyed', 'refused', 'retryable'];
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
      !['verified', 'mismatch', 'unavailable', 'not_checked'].includes(disk.installationCheck)
    ) {
      refuse('invalid_response');
    }
    result.disk = {
      generation: disk.generation,
      allocationId: disk.allocationId,
      ...(disk.installation === undefined ? {} : { installation: disk.installation }),
      retained: disk.retained,
      generationMatches: disk.generationMatches,
      allocationMatches: disk.allocationMatches,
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
    refused: 0,
    retryable: 0,
  };
  for (const result of results) {
    if (result.decision === 'eligible') counts.eligible += 1;
    else if (result.decision === 'skipped') counts.skipped += 1;
    else if (result.decision === 'destroyed') counts.destroyed += 1;
    else if (result.decision === 'refused') counts.refused += 1;
    else counts.retryable += 1;
  }
  return { mode, counts, results };
}

export async function runBackfill({ mode, candidatesJson, env, fetchImpl }) {
  if (mode !== 'dry-run' && mode !== 'apply') refuse('invalid_mode');
  const candidates = parseCandidates(candidatesJson);
  const requestBody = JSON.stringify({ candidates });
  if (new TextEncoder().encode(requestBody).byteLength > BACKFILL_MAX_BODY_BYTES) {
    refuse('candidates_too_large');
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
  if (response.status !== 200) refuse('request_refused');
  const body = await readJson(response);
  if (
    body?.mode !== mode ||
    !Array.isArray(body?.results) ||
    body.results.length !== candidates.length
  ) {
    refuse('invalid_response');
  }
  const results = body.results.map((result, index) => sanitizeResult(result, index, mode));
  return summarize(mode, results);
}

export function summaryMarkdown(summary) {
  const lines = [
    `## Retained disk backfill (${summary.mode})`,
    '',
    `Total: ${summary.counts.total}, eligible: ${summary.counts.eligible}, skipped: ${summary.counts.skipped}, destroyed: ${summary.counts.destroyed}, refused: ${summary.counts.refused}, retryable: ${summary.counts.retryable}`,
    '',
    '| # | Decision | Blocker | Retained | Generation match | Allocation match | Installation check |',
    '| ---: | --- | --- | --- | --- | --- | --- |',
  ];
  for (const result of summary.results) {
    const disk = result.disk;
    lines.push(
      `| ${result.index} | ${result.decision} | ${result.blocker ?? ''} | ${
        disk ? String(disk.retained) : ''
      } | ${disk ? String(disk.generationMatches) : ''} | ${
        disk ? String(disk.allocationMatches) : ''
      } | ${disk ? disk.installationCheck : ''} |`
    );
  }
  return `${lines.join('\n')}\n`;
}

async function main(argv) {
  let mode;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--mode') {
      mode = argv[index + 1];
      index += 1;
    } else {
      refuse('invalid_flag');
    }
  }
  if (mode === undefined) refuse('invalid_mode');
  const summary = await runBackfill({
    mode,
    candidatesJson: process.env.CANDIDATES_JSON ?? '',
    env: process.env,
    fetchImpl: fetch,
  });
  writeFileSync('retained-disk-backfill-summary.json', `${JSON.stringify(summary, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(summary)}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summaryMarkdown(summary));
  }
  return summary.counts.retryable > 0 ? 1 : 0;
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
