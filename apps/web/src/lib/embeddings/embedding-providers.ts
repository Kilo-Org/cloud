import { providerApiKeyHeaderValue } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-api-key-header';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { Mistral } from '@mistralai/mistralai';

export type EmbeddingProvider = 'mistral';
export const DEFAULT_EMBEDDING_PROVIDER: EmbeddingProvider = 'mistral';
export const DEFAULT_EMBEDDING_DIMENSIONS = 256;

let cached: { apiKey: string; client: Mistral } | undefined;

async function getMistral() {
  const apiKey = await readServerSecret('MISTRAL_API_KEY');
  if (cached?.apiKey === apiKey) return cached.client;
  const client = new Mistral({ apiKey: providerApiKeyHeaderValue(apiKey, 'raw') });
  cached = { apiKey, client };
  return client;
}

const MAX_EMBEDDING_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 1000;
const RETRY_MAX_DELAY_MS = 10_000;
const RETRY_MAX_RETRY_AFTER_MS = 30_000;
const MAX_CAUSE_CHAIN_DEPTH = 5;

const TRANSIENT_HTTP_STATUS_CODES = new Set([408, 425, 429]);
const TRANSIENT_NETWORK_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETDOWN',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
]);
const DETERMINISTIC_ERROR_NAME_PATTERN = /(abort|validation|invalid|zod|syntax)/i;
const TRANSIENT_ERROR_NAME_PATTERN = /(connection|timeout|network)/i;
const FETCH_FAILURE_MESSAGE_PATTERN = /fetch failed|failed to fetch|network error|socket hang up/i;

function readProperty(value: unknown, key: string): unknown {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null)
    return undefined;
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function collectErrorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<object>();
  let current: unknown = error;
  for (
    let depth = 0;
    depth < MAX_CAUSE_CHAIN_DEPTH && current !== null && current !== undefined;
    depth++
  ) {
    if (typeof current === 'object') {
      if (seen.has(current)) break;
      seen.add(current);
    }
    chain.push(current);
    const next = readProperty(current, 'cause');
    if (next === current) break;
    current = next;
  }
  return chain;
}

function readStatusCode(chain: readonly unknown[]): number | undefined {
  for (const entry of chain) {
    const response = readProperty(entry, 'response');
    const rawResponse = readProperty(entry, 'rawResponse');
    const candidates = [
      readProperty(entry, 'statusCode'),
      readProperty(entry, 'status'),
      readProperty(response, 'status'),
      readProperty(rawResponse, 'status'),
    ];
    for (const candidate of candidates) {
      const status =
        typeof candidate === 'string' && /^\d+$/.test(candidate) ? Number(candidate) : candidate;
      if (
        typeof status === 'number' &&
        Number.isInteger(status) &&
        status >= 400 &&
        status <= 599
      ) {
        return status;
      }
    }
  }
  return undefined;
}

function isTransientEmbeddingError(error: unknown): boolean {
  const chain = collectErrorChain(error);
  const status = readStatusCode(chain);
  if (status !== undefined) {
    return TRANSIENT_HTTP_STATUS_CODES.has(status) || status >= 500;
  }

  for (const entry of chain) {
    const name = readProperty(entry, 'name');
    if (typeof name === 'string' && DETERMINISTIC_ERROR_NAME_PATTERN.test(name)) return false;
  }

  for (const entry of chain) {
    const name = readProperty(entry, 'name');
    if (typeof name === 'string' && TRANSIENT_ERROR_NAME_PATTERN.test(name)) return true;
    const code = readProperty(entry, 'code');
    if (typeof code === 'string' && TRANSIENT_NETWORK_ERROR_CODES.has(code.toUpperCase())) {
      return true;
    }
  }

  for (const entry of chain) {
    const name = readProperty(entry, 'name');
    const message = readProperty(entry, 'message');
    if (
      (entry instanceof TypeError || name === 'TypeError') &&
      typeof message === 'string' &&
      FETCH_FAILURE_MESSAGE_PATTERN.test(message)
    ) {
      return true;
    }
  }

  return false;
}

function readHeaderValue(headers: unknown, headerName: string): string | undefined {
  if (typeof headers !== 'object' || headers === null) return undefined;
  const get = readProperty(headers, 'get');
  if (typeof get === 'function') {
    let value: unknown;
    try {
      value = (get as (name: string) => unknown).call(headers, headerName);
    } catch {
      value = undefined;
    }
    if (typeof value === 'string') return value;
  }

  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() !== headerName) continue;
    if (typeof value === 'string' || typeof value === 'number') return String(value);
    if (Array.isArray(value)) {
      const first: unknown = value[0];
      if (typeof first === 'string' || typeof first === 'number') return String(first);
    }
  }
  return undefined;
}

function readRetryAfterHeader(error: unknown): string | undefined {
  for (const entry of collectErrorChain(error)) {
    const response = readProperty(entry, 'response');
    const rawResponse = readProperty(entry, 'rawResponse');
    const sources = [
      readProperty(entry, 'headers'),
      readProperty(response, 'headers'),
      readProperty(rawResponse, 'headers'),
    ];
    for (const headers of sources) {
      const value = readHeaderValue(headers, 'retry-after');
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

function parseRetryAfterMs(error: unknown): number | undefined {
  const raw = readRetryAfterHeader(error);
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds)) return undefined;
    return Math.min(RETRY_MAX_RETRY_AFTER_MS, Math.max(0, Math.round(seconds * 1000)));
  }
  const retryAt = Date.parse(trimmed);
  if (Number.isNaN(retryAt)) return undefined;
  return Math.min(RETRY_MAX_RETRY_AFTER_MS, Math.max(0, retryAt - Date.now()));
}

function computeRetryDelayMs(attempt: number, error: unknown): number {
  const retryAfterMs = parseRetryAfterMs(error);
  if (retryAfterMs !== undefined) return retryAfterMs;

  const exponentialDelay = Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * 2 ** attempt);
  const minDelay = exponentialDelay / 2;
  const delay = minDelay + Math.random() * (exponentialDelay - minDelay);
  return Math.round(delay);
}

async function callMistralEmbeddings(
  model: string,
  outputDimension: number | undefined,
  inputs: string | string[]
) {
  const mistral = await getMistral();

  for (let attempt = 0; attempt < MAX_EMBEDDING_ATTEMPTS; attempt++) {
    try {
      const response = await mistral.embeddings.create({
        model,
        outputDimension,
        inputs,
      });
      return response;
    } catch (error) {
      if (!isTransientEmbeddingError(error) || attempt === MAX_EMBEDDING_ATTEMPTS - 1) break;
      console.warn('Mistral embedding request failed; retrying');

      const delayMs = computeRetryDelayMs(attempt, error);
      await new Promise<void>(resolve => setTimeout(resolve, delayMs));
    }
  }

  throw new Error('Mistral embedding failed after all retries');
}

type EmbeddingConfig = {
  provider: EmbeddingProvider;
  model: string;
  dimensions: number | undefined;
};

export const EMBEDDING_CONFIGS: Record<EmbeddingProvider, EmbeddingConfig> = {
  mistral: {
    provider: 'mistral',
    model: 'codestral-embed-2505',
    dimensions: DEFAULT_EMBEDDING_DIMENSIONS,
  },
};

type EmbedSingleResult = {
  embedding: number[];
};

type EmbedManyResult = {
  embeddings: number[][];
};

export class EmbeddingService {
  private config: EmbeddingConfig;

  constructor(provider: EmbeddingProvider = DEFAULT_EMBEDDING_PROVIDER) {
    this.config = EMBEDDING_CONFIGS[provider];
  }

  getProvider(): EmbeddingProvider {
    return this.config.provider;
  }

  getModel(): string {
    return this.config.model;
  }

  getDimensions(): number | undefined {
    return this.config.dimensions;
  }

  async embedSingle(text: string): Promise<EmbedSingleResult> {
    const response = await callMistralEmbeddings(this.getModel(), this.getDimensions(), text);
    const embedding = [];
    for (const data of response.data) {
      if (data.embedding == null) {
        throw new Error('No embedding returned from Mistral');
      }
      embedding.push(...data.embedding);
    }
    return { embedding };
  }

  async embedMany(texts: string[]): Promise<EmbedManyResult> {
    const response = await callMistralEmbeddings(this.getModel(), this.getDimensions(), texts);
    const embeddings: number[][] = [];
    for (const data of response.data) {
      if (data.embedding == null) {
        throw new Error('No embedding returned from Mistral');
      }
      embeddings.push(data.embedding);
    }
    return { embeddings: embeddings };
  }
}

export function createEmbeddingService(
  provider: EmbeddingProvider = DEFAULT_EMBEDDING_PROVIDER
): EmbeddingService {
  return new EmbeddingService(provider);
}
