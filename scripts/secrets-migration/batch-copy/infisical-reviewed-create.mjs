import {
  API_BASE,
  PROJECT_ID,
  infisicalStoredForm,
  INFISICAL_REFERENCE,
  utf8Parity,
  serializationParity,
  bytesEqual,
} from '../runtime-copy/src/core.mjs';

const MAX_VALUE_BYTES = 65_536;
const MAX_RESPONSE_BYTES = 1_048_576;
const FETCH_TIMEOUT_MS = 15_000;

function cancel(stream) {
  // Do not let a stalled cancellation delay the verdict.
  void stream?.cancel().catch(() => {});
}

async function readBoundedJson(body) {
  if (!body) return undefined;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const reader = body.getReader();
  let text = '';
  let size = 0;
  let complete = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        complete = true;
        return JSON.parse(text + decoder.decode());
      }
      try {
        size += value.byteLength;
        if (size > MAX_RESPONSE_BYTES) return undefined;
        text += decoder.decode(value, { stream: true });
      } finally {
        value.fill(0);
      }
    }
  } finally {
    if (!complete) cancel(reader);
    reader.releaseLock();
  }
}

function confirmsCreate(reply, row, secretPath, bytes) {
  const { secret } = reply;
  if (
    Object.keys(reply).length !== 1 ||
    !Object.hasOwn(reply, 'secret') ||
    secret?.secretKey !== row.source ||
    secret.version !== 1 ||
    (Object.hasOwn(secret, 'type') && secret.type !== 'shared') ||
    (Object.hasOwn(secret, 'environment') && secret.environment !== row.environment) ||
    (Object.hasOwn(secret, 'secretPath') && secret.secretPath !== secretPath) ||
    (Object.hasOwn(secret, 'workspace') && secret.workspace !== PROJECT_ID)
  ) {
    return false;
  }
  if (!Object.hasOwn(secret, 'secretValue')) return true;
  if (typeof secret.secretValue !== 'string') return false;
  const echo = utf8Parity(secret.secretValue);
  try {
    return echo.ok && bytesEqual(echo.bytes, bytes);
  } finally {
    echo.bytes.fill(0);
  }
}

/**
 * Construct after admission with a trusted createManifest result, exact admitted scope,
 * an already-held scoped writer token and a trusted Fetch implementation that honors abort.
 * The returned callback accepts only the destination, environment and already-supplied value.
 */
export function createInfisicalReviewedWriter({ manifest, scope, accessToken, fetchImpl }) {
  if (typeof accessToken !== 'string' || !accessToken || typeof fetchImpl !== 'function') {
    throw new Error('Invalid reviewed writer inputs');
  }
  // Manifest rows are frozen. This private index has no mutation path after construction.
  const approved = new Map(manifest.entriesFor(scope).map(row => [row.destination, row]));

  return async function createAtApprovedDestination(request) {
    let bytes;
    try {
      const fields = Object.getOwnPropertyDescriptors(request);
      if (Reflect.ownKeys(fields).length !== 3) return 'unconfirmed';
      const row = approved.get(fields.destination?.value);
      const value = fields.value?.value;
      if (!row || fields.environment?.value !== row.environment || typeof value !== 'string') {
        return 'unconfirmed';
      }

      const suffix = `/${row.source}`;
      if (!row.destination.endsWith(suffix)) return 'unconfirmed';
      const secretPath = row.destination.slice(0, -suffix.length);
      if (!secretPath.startsWith('/migration-temp/')) return 'unconfirmed';
      if (
        value.length === 0 ||
        value.length > MAX_VALUE_BYTES ||
        infisicalStoredForm(value) !== value ||
        INFISICAL_REFERENCE.test(value)
      ) {
        return 'unconfirmed';
      }
      const parity = utf8Parity(value);
      bytes = parity.bytes;
      if (!parity.ok || bytes.length > MAX_VALUE_BYTES) return 'unconfirmed';

      const body = JSON.stringify({
        projectId: PROJECT_ID,
        environment: row.environment,
        secretPath,
        secretValue: value,
        type: 'shared',
      });
      if (!serializationParity(body, bytes)) return 'unconfirmed';
      const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
      const response = await fetchImpl(
        `${API_BASE}/api/v4/secrets/${encodeURIComponent(row.source)}`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
          body,
          redirect: 'manual',
          signal,
        }
      );
      const { status } = response;
      if (response.redirected || signal.aborted || (status !== 200 && status !== 400)) {
        cancel(response.body);
        return 'unconfirmed';
      }
      const reply = await readBoundedJson(response.body);
      if (
        signal.aborted ||
        !reply ||
        typeof reply !== 'object' ||
        Object.hasOwn(reply, 'approval')
      ) {
        return 'unconfirmed';
      }
      if (status === 400) {
        // Infisical uses BadRequest for several refusals. Require its exact, scoped duplicate message.
        const duplicate = `Secret '${row.source}' already exists in path '${secretPath}' of environment '${row.environment}'`;
        return !Object.hasOwn(reply, 'secret') &&
          reply.statusCode === 400 &&
          reply.error === 'BadRequest' &&
          reply.message === duplicate
          ? 'conflict'
          : 'unconfirmed';
      }
      return confirmsCreate(reply, row, secretPath, bytes) ? 'created' : 'unconfirmed';
    } catch {
      // Fetch and parse errors can quote request or response data.
      return 'unconfirmed';
    } finally {
      bytes?.fill(0);
    }
  };
}
