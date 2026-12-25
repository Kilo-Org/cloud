/**
 * Canonical descriptors for the deployed Cloudflare Pipelines metrics stream schemas.
 * Both the JSON schema files in `pipelines/` and the producer record types derive from
 * these descriptors; `stream-schemas.node.test.ts` asserts they stay in agreement.
 */
export type StreamFieldType = 'string' | 'bool' | 'int32' | 'int64' | 'float64';

export interface StreamFieldDescriptor {
  readonly name: string;
  readonly type: StreamFieldType;
  readonly required: boolean;
}

export interface StreamSchemaDescriptor<
  F extends readonly StreamFieldDescriptor[] = readonly StreamFieldDescriptor[],
> {
  readonly fields: F;
}

export const API_METRICS_STREAM_SCHEMA = {
  fields: [
    { name: 'provider', type: 'string', required: true },
    { name: 'resolved_model', type: 'string', required: true },
    { name: 'client_name', type: 'string', required: true },
    { name: 'is_error', type: 'bool', required: true },
    { name: 'inference_provider', type: 'string', required: false },
    { name: 'user_byok', type: 'bool', required: true },
    { name: 'kilo_user_id', type: 'string', required: true },
    { name: 'ttfb_ms', type: 'int64', required: true },
    { name: 'complete_request_ms', type: 'int64', required: true },
    { name: 'status_code', type: 'int32', required: true },
    { name: 'created_at', type: 'int64', required: true },
    { name: 'organization_id', type: 'string', required: false },
    { name: 'requested_model', type: 'string', required: false },
    { name: 'mode', type: 'string', required: false },
    { name: 'is_streaming', type: 'bool', required: false },
    { name: 'is_anonymous', type: 'bool', required: false },
    { name: 'stream_outcome', type: 'string', required: false },
    { name: 'tools_available', type: 'string', required: false },
    { name: 'tools_used', type: 'string', required: false },
    { name: 'tools_available_count', type: 'int32', required: false },
    { name: 'tools_used_count', type: 'int32', required: false },
    { name: 'input_tokens', type: 'int64', required: false },
    { name: 'output_tokens', type: 'int64', required: false },
    { name: 'cache_write_tokens', type: 'int64', required: false },
    { name: 'cache_hit_tokens', type: 'int64', required: false },
    { name: 'total_tokens', type: 'int64', required: false },
  ],
} as const satisfies StreamSchemaDescriptor;

export const SESSION_METRICS_STREAM_SCHEMA = {
  fields: [
    { name: 'platform', type: 'string', required: true },
    { name: 'termination_reason', type: 'string', required: true },
    { name: 'organization_id', type: 'string', required: false },
    { name: 'kilo_user_id', type: 'string', required: true },
    { name: 'model', type: 'string', required: false },
    { name: 'session_duration_ms', type: 'int64', required: true },
    { name: 'time_to_first_response_ms', type: 'int64', required: true },
    { name: 'total_turns', type: 'int32', required: true },
    { name: 'total_steps', type: 'int32', required: true },
    { name: 'total_errors', type: 'int32', required: true },
    { name: 'total_tokens', type: 'int64', required: true },
    { name: 'total_cost', type: 'float64', required: true },
    { name: 'compaction_count', type: 'int32', required: true },
    { name: 'stuck_tool_call_count', type: 'int32', required: true },
    { name: 'auto_compaction_count', type: 'int32', required: true },
    { name: 'metrics_bounded', type: 'bool', required: false },
    { name: 'ingest_version', type: 'int32', required: true },
    { name: 'created_at', type: 'int64', required: true },
  ],
} as const satisfies StreamSchemaDescriptor;

export type ApiMetricsStreamSchema = typeof API_METRICS_STREAM_SCHEMA;
export type SessionMetricsStreamSchema = typeof SESSION_METRICS_STREAM_SCHEMA;

type PrimitiveFor<T extends StreamFieldType> = T extends 'string'
  ? string
  : T extends 'bool'
    ? boolean
    : T extends 'int32' | 'int64' | 'float64'
      ? number
      : never;

type FieldEntry<F extends StreamFieldDescriptor> = F extends {
  readonly name: infer N extends string;
  readonly type: infer T extends StreamFieldType;
  readonly required: infer R extends boolean;
}
  ? { [K in N]: R extends true ? PrimitiveFor<T> : PrimitiveFor<T> | undefined }
  : never;

type UnionToIntersection<U> = (U extends unknown ? (value: U) => void : never) extends (
  value: infer I
) => void
  ? I
  : never;

/** Compile-time record shape for a pipeline stream descriptor. */
export type StreamRecord<S extends StreamSchemaDescriptor> = S extends {
  readonly fields: infer F extends readonly StreamFieldDescriptor[];
}
  ? UnionToIntersection<FieldEntry<F[number]>>
  : never;

export type ApiMetricsStreamRecord = StreamRecord<ApiMetricsStreamSchema>;
export type SessionMetricsStreamRecord = StreamRecord<SessionMetricsStreamSchema>;
