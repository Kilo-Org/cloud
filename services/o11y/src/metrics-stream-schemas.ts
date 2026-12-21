/**
 * Canonical TypeScript contracts for the Pipelines metrics streams.
 *
 * The deployed JSON schemas in `pipelines/` are immutable once created, so any
 * change here must be mirrored by recreating the stream (see the comments in
 * `o11y-analytics.ts` and `session-metrics-analytics.ts`). The node test
 * `metrics-stream-schemas.node.test.ts` asserts that these contracts match the
 * deployed JSON schema files field-for-field.
 */
export type MetricsStreamFieldType = 'string' | 'bool' | 'int32' | 'int64' | 'float64';

export interface MetricsStreamFieldContract {
  readonly type: MetricsStreamFieldType;
  readonly required: boolean;
}

export const API_METRICS_STREAM_SCHEMA = {
  provider: { type: 'string', required: true },
  resolved_model: { type: 'string', required: true },
  client_name: { type: 'string', required: true },
  is_error: { type: 'bool', required: true },
  inference_provider: { type: 'string', required: false },
  user_byok: { type: 'bool', required: true },
  kilo_user_id: { type: 'string', required: true },
  ttfb_ms: { type: 'int64', required: true },
  complete_request_ms: { type: 'int64', required: true },
  status_code: { type: 'int32', required: true },
  created_at: { type: 'int64', required: true },
} as const satisfies Record<string, MetricsStreamFieldContract>;

export const SESSION_METRICS_STREAM_SCHEMA = {
  platform: { type: 'string', required: true },
  termination_reason: { type: 'string', required: true },
  organization_id: { type: 'string', required: false },
  kilo_user_id: { type: 'string', required: true },
  model: { type: 'string', required: false },
  session_duration_ms: { type: 'int64', required: true },
  time_to_first_response_ms: { type: 'int64', required: true },
  total_turns: { type: 'int32', required: true },
  total_steps: { type: 'int32', required: true },
  total_errors: { type: 'int32', required: true },
  total_tokens: { type: 'int64', required: true },
  total_cost: { type: 'float64', required: true },
  compaction_count: { type: 'int32', required: true },
  stuck_tool_call_count: { type: 'int32', required: true },
  auto_compaction_count: { type: 'int32', required: true },
  ingest_version: { type: 'int32', required: true },
  created_at: { type: 'int64', required: true },
} as const satisfies Record<string, MetricsStreamFieldContract>;

export const METRICS_STREAM_SCHEMAS = {
  api_metrics: API_METRICS_STREAM_SCHEMA,
  session_metrics: SESSION_METRICS_STREAM_SCHEMA,
} as const;

export type MetricsStream = keyof typeof METRICS_STREAM_SCHEMAS;

type FieldValue<Type extends MetricsStreamFieldType> = Type extends 'string'
  ? string
  : Type extends 'bool'
    ? boolean
    : number;

type RequiredFieldNames<Fields extends Record<string, MetricsStreamFieldContract>> = {
  [Key in keyof Fields]: Fields[Key]['required'] extends true ? Key : never;
}[keyof Fields];

type OptionalFieldNames<Fields extends Record<string, MetricsStreamFieldContract>> = Exclude<
  keyof Fields,
  RequiredFieldNames<Fields>
>;

export type MetricsStreamRecord<Fields extends Record<string, MetricsStreamFieldContract>> = {
  [Key in RequiredFieldNames<Fields>]: FieldValue<Fields[Key]['type']>;
} & {
  [Key in OptionalFieldNames<Fields>]?: FieldValue<Fields[Key]['type']>;
};

export type ApiMetricsStreamRecord = MetricsStreamRecord<typeof API_METRICS_STREAM_SCHEMA>;
export type SessionMetricsStreamRecord = MetricsStreamRecord<typeof SESSION_METRICS_STREAM_SCHEMA>;

export type MetricsStreamRecordFor<Stream extends MetricsStream> = Stream extends MetricsStream
  ? MetricsStreamRecord<(typeof METRICS_STREAM_SCHEMAS)[Stream]>
  : never;
