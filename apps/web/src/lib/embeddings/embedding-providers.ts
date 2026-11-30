import { providerApiKeyHeaderValue } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-api-key-header';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { Mistral } from '@mistralai/mistralai';

export type EmbeddingProvider = 'mistral';
export const DEFAULT_EMBEDDING_PROVIDER: EmbeddingProvider = 'mistral';

let cached: { apiKey: string; client: Mistral } | undefined;

async function getMistral() {
  const apiKey = await readServerSecret('MISTRAL_API_KEY');
  if (cached?.apiKey === apiKey) return cached.client;
  const client = new Mistral({ apiKey: providerApiKeyHeaderValue(apiKey, 'raw') });
  cached = { apiKey, client };
  return client;
}

async function callMistralEmbeddings(
  model: string,
  outputDimension: number | undefined,
  inputs: string | string[]
) {
  const mistral = await getMistral();
  const maxRetries = 3;
  const delays = [1000, 2000]; // 1s, 2s delays for retries

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const response = await mistral.embeddings.create({
        model,
        outputDimension,
        inputs,
      });
      return response;
    } catch {
      if (attempt === maxRetries - 1) break;
      console.warn('Mistral embedding request failed; retrying');

      await new Promise(resolve => setTimeout(resolve, delays[attempt]));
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
    dimensions: 256,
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
