import { providerApiKeyHeaderValue } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-api-key-header';

/**
 * Custom Milvus REST API client that uses native fetch.
 * This is a drop-in replacement for the @zilliz/milvus2-sdk-node MilvusClient
 * that avoids issues with gRPC and the SDK's HTTP client on certain systems.
 *
 * API Reference: https://docs.zilliz.com/reference/restful/data-plane-v2
 */

export type DataType =
  | 'None'
  | 'Bool'
  | 'Int8'
  | 'Int16'
  | 'Int32'
  | 'Int64'
  | 'Float'
  | 'Double'
  | 'String'
  | 'VarChar'
  | 'Array'
  | 'JSON'
  | 'BinaryVector'
  | 'FloatVector'
  | 'Float16Vector'
  | 'BFloat16Vector'
  | 'SparseFloatVector';

type FieldSchema = {
  name: string;
  data_type: DataType;
  is_primary_key?: boolean;
  max_length?: number;
  dim?: number;
  nullable?: boolean;
  is_partition_key?: boolean;
};

type HasCollectionParams = {
  collection_name: string;
};

type HasCollectionResponse = {
  value: boolean;
};

type DropCollectionParams = {
  collection_name: string;
};

type CreateCollectionParams = {
  collection_name: string;
  fields: FieldSchema[];
  num_partitions?: number;
  auto_id?: boolean;
  properties?: Record<string, unknown>;
};

type IndexDefinition = {
  field_name: string;
  index_type: string;
  metric_type?: string;
};

type CreateIndexesParams = {
  collection_name: string;
  indexes: IndexDefinition[];
};

type LoadCollectionParams = {
  collection_name: string;
};

type DeleteParams = {
  collection_name: string;
  filter: string;
};

type UpsertParams = {
  collection_name: string;
  data: Record<string, unknown>[];
};

type SearchParams = {
  collection_name: string;
  data: number[][];
  limit: number;
  filter?: string;
  output_fields?: string[];
};

type SearchResult = {
  id: string | number;
  score?: number;
  distance?: number;
  [key: string]: unknown;
};

type SearchResponse = {
  results: SearchResult[];
};

type MilvusRestClientConfig = {
  address: string;
  token?: string;
  timeout?: number;
};

type MilvusApiResponse<T = unknown> = {
  code: number;
  data?: T;
};

export class MilvusRestClient {
  private baseUrl: string;
  private token: string;
  private timeout: number;

  constructor(config: MilvusRestClientConfig) {
    let address = config.address || '';

    if (!address.startsWith('http://') && !address.startsWith('https://')) {
      address = `https://${address}`;
    }

    this.baseUrl = address.replace(/\/$/, '');
    this.token = config.token || '';
    this.timeout = config.timeout || 30000;
  }

  private async request<T>(endpoint: string, body: Record<string, unknown>): Promise<T> {
    const url = `${this.baseUrl}${endpoint}`;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);

    let response: Response;

    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: providerApiKeyHeaderValue(this.token, 'bearer'),
          Accept: 'application/json',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      if (
        controller.signal.aborted ||
        ((error instanceof DOMException || error instanceof Error) && error.name === 'AbortError')
      ) {
        throw new Error('Milvus API request timed out');
      }
      throw new Error('Milvus API request failed');
    } finally {
      clearTimeout(timeoutId);
    }

    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new Error(`Milvus API HTTP error (${response.status})`);
    }

    let result: MilvusApiResponse<T>;
    try {
      result = (await response.json()) as MilvusApiResponse<T>;
    } catch {
      throw new Error('Milvus API returned an invalid response');
    }

    if (typeof result?.code !== 'number') {
      throw new Error('Milvus API returned an invalid response');
    }
    if (result.code !== 0) {
      throw new Error('Milvus API rejected the request');
    }

    return result.data as T;
  }

  async hasCollection(params: HasCollectionParams): Promise<HasCollectionResponse> {
    const result = await this.request<{ has: boolean }>('/v2/vectordb/collections/has', {
      collectionName: params.collection_name,
    });

    return { value: result?.has ?? false };
  }

  async dropCollection(params: DropCollectionParams): Promise<void> {
    await this.request('/v2/vectordb/collections/drop', {
      collectionName: params.collection_name,
    });
  }

  async createCollection(params: CreateCollectionParams): Promise<void> {
    const schema = {
      autoId: params.auto_id ?? false,
      enableDynamicField: false,
      fields: params.fields.map(field => {
        const fieldDef: Record<string, unknown> = {
          fieldName: field.name,
          dataType: field.data_type,
          isPrimary: field.is_primary_key ?? false,
        };

        const elementTypeParams: Record<string, string> = {};
        if (field.max_length !== undefined) {
          elementTypeParams.max_length = String(field.max_length);
        }
        if (field.dim !== undefined) {
          elementTypeParams.dim = String(field.dim);
        }
        if (Object.keys(elementTypeParams).length > 0) {
          fieldDef.elementTypeParams = elementTypeParams;
        }

        if (field.nullable !== undefined) {
          fieldDef.nullable = field.nullable;
        }

        if (field.is_partition_key) {
          fieldDef.isPartitionKey = true;
        }

        return fieldDef;
      }),
    };

    const requestBody: Record<string, unknown> = {
      collectionName: params.collection_name,
      schema,
    };

    if (params.num_partitions !== undefined) {
      requestBody.numPartitions = params.num_partitions;
    }

    if (params.properties) {
      requestBody.properties = params.properties;
    }

    await this.request('/v2/vectordb/collections/create', requestBody);
  }

  async createIndexes(params: CreateIndexesParams): Promise<void> {
    const indexParams = params.indexes.map(index => {
      const indexParam: Record<string, unknown> = {
        fieldName: index.field_name,
        indexType: index.index_type,
      };

      if (index.metric_type) {
        indexParam.metricType = index.metric_type;
      }

      return indexParam;
    });

    await this.request('/v2/vectordb/indexes/create', {
      collectionName: params.collection_name,
      indexParams,
    });
  }

  async loadCollection(params: LoadCollectionParams): Promise<void> {
    await this.request('/v2/vectordb/collections/load', {
      collectionName: params.collection_name,
    });
  }

  async delete(params: DeleteParams): Promise<void> {
    await this.request('/v2/vectordb/entities/delete', {
      collectionName: params.collection_name,
      filter: params.filter,
    });
  }

  async upsert(params: UpsertParams): Promise<void> {
    await this.request('/v2/vectordb/entities/upsert', {
      collectionName: params.collection_name,
      data: params.data,
    });
  }

  async search(params: SearchParams): Promise<SearchResponse> {
    const requestBody: Record<string, unknown> = {
      collectionName: params.collection_name,
      data: params.data,
      limit: params.limit,
      outputFields: params.output_fields || [],
    };

    if (params.filter) {
      requestBody.filter = params.filter;
    }

    // Milvus REST API can return results in different formats:
    // - Array of arrays (one per query vector): [[{id, distance, ...}], ...]
    // - Flat array: [{id, distance, ...}, ...]
    const rawResults = await this.request<unknown>('/v2/vectordb/entities/search', requestBody);

    const results: SearchResult[] = [];

    if (rawResults == null) {
      return { results };
    }

    if (Array.isArray(rawResults)) {
      for (const item of rawResults) {
        if (Array.isArray(item)) {
          for (const result of item) {
            if (result && typeof result === 'object') {
              const normalizedResult = this.normalizeSearchResult(result as SearchResult);
              results.push(normalizedResult);
            }
          }
        } else if (item && typeof item === 'object') {
          const normalizedResult = this.normalizeSearchResult(item as SearchResult);
          results.push(normalizedResult);
        }
      }
    }

    return { results };
  }

  private normalizeSearchResult(result: SearchResult): SearchResult {
    // Convert 'distance' to 'score' for compatibility with existing code
    // For COSINE similarity, distance is already the similarity score (0-1)
    return {
      ...result,
      score: result.distance !== undefined ? Number(result.distance) : result.score,
    };
  }
}
