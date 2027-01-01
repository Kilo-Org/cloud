/**
 * WebSocket protocol types for the cloud-agent streaming feature.
 *
 * This module defines message formats for:
 * - `/stream` endpoint: Client-facing WebSocket for receiving execution events
 * - `/ingest` endpoint: Internal WebSocket for wrapper to push events
 */

import type { ExecutionId, SessionId, EventId } from '../types/ids.js';
import type { StreamEventType } from '../shared/protocol.js';
import type { UtsSocketLivenessState } from '../uts-socket-revocation.js';

// Re-export shared protocol types for convenience (except IngestEvent which has a local definition)
export type {
  StreamEventType,
  StreamEventType as SharedStreamEventType,
  WrapperCommand,
  CompleteEventData,
  KilocodeEventData,
} from '../shared/protocol.js';
export { STREAM_EVENT_TYPES } from '../shared/protocol.js';

/** Upper bound on each /stream list filter after de-duplication. */
export const MAX_STREAM_FILTER_VALUES = 32;

/** Upper bound on one execution ID filter value (prefix plus a ULID). */
export const MAX_EXECUTION_ID_LENGTH = 64;

/**
 * Execution IDs a /stream client may filter on. `exc_` is the execution
 * namespace; `msg_` is the service-issued message ID used as an execution ID.
 */
export type StreamExecutionId = ExecutionId | `msg_${string}`;

/**
 * Event envelope sent to clients connected to the /stream endpoint.
 * Each event is uniquely identified and associated with an execution and session.
 */
export type StreamEvent = {
  /** Auto-incrementing event ID from SQLite storage */
  eventId: EventId;
  cursor?: number;
  /** Execution this event belongs to (absent for message-based events) */
  executionId?: ExecutionId;
  /** Session this event belongs to */
  sessionId: SessionId;
  /** Type of stream event */
  streamEventType: StreamEventType;
  /** ISO 8601 timestamp when the event occurred */
  timestamp: string;
  /** Event payload - structure depends on streamEventType */
  data: unknown;
};

/**
 * Event envelope sent by the wrapper to the Durable Object via /ingest.
 * The execution and session context is established at connection time.
 */
export type IngestEvent = {
  /** Type of stream event */
  streamEventType: StreamEventType;
  /** ISO 8601 timestamp when the event occurred */
  timestamp: string;
  /** Event payload - structure depends on streamEventType */
  data: unknown;
};

export type { StreamError, StreamErrorCode } from '@kilocode/cloud-agent-sdk/schemas';

/**
 * Filter options for the /stream endpoint.
 * These are passed via query parameters and control which events are returned.
 */
export type StreamFilters = {
  /** Session ID to filter events for (required) */
  sessionId: SessionId;
  /** Only return events with ID > fromId (exclusive, for pagination) */
  fromId?: EventId;
  afterCursor?: number;
  /** Only return events for these execution IDs */
  executionIds?: StreamExecutionId[];
  /** Only return events of these types */
  eventTypes?: StreamEventType[];
  /** Only return events at or after this timestamp (Unix ms, inclusive) */
  startTime?: number;
  /** Only return events at or before this timestamp (Unix ms, inclusive) */
  endTime?: number;
  /** `preview` bounds completed tool bodies in historical replay; live events stay complete. */
  toolDisplay?: 'preview';
};

/**
 * Parsed and validated query parameters for the /stream endpoint.
 */
export type ParsedStreamParams = {
  sessionId: SessionId;
  fromId?: EventId;
  afterCursor?: number;
  executionIds?: StreamExecutionId[];
  eventTypes?: StreamEventType[];
  startTime?: number;
  endTime?: number;
};

/**
 * Row structure for events stored in SQLite.
 * Uses snake_case to match SQL conventions.
 */
export type StoredEvent = {
  /** Auto-incrementing primary key */
  id: EventId;
  /** Execution ID as string (without type safety at storage layer) */
  execution_id: string;
  /** Session ID as string */
  session_id: string;
  /** Event type as string */
  stream_event_type: string;
  /** JSON stringified event data */
  payload: string;
  /** Unix timestamp in milliseconds */
  timestamp: number;
  mutation_cursor?: number;
};

/**
 * Attachment data stored with hibernating WebSocket connections.
 * This data persists across hibernation cycles.
 */
export type StreamAttachment = UtsSocketLivenessState & {
  filters: StreamFilters;
  connectedAt: number;
  /** End of a ticketed non-UTS viewer, after which the viewer must reconnect and reauthorize. */
  viewerExpiresAt?: number;
};
