/**
 * WebSocket protocol types for the cloud-agent streaming feature.
 *
 * This module defines message formats for:
 * - `/stream` endpoint: Client-facing WebSocket for receiving execution events
 * - `/ingest` endpoint: Internal WebSocket for wrapper to push events
 */

import type { ExecutionId, SessionId, EventId } from '../types/ids.js';

// Re-export shared protocol types for convenience (except IngestEvent which has a local definition)
export type {
  StreamEventType as SharedStreamEventType,
  WrapperCommand,
  CompleteEventData,
  KilocodeEventData,
} from '../shared/protocol.js';

/**
 * The event types a /stream client may filter on. The runtime allowlist and the
 * `StreamEventType` union come from one list so they cannot drift.
 */
export const STREAM_EVENT_TYPES = [
  'output', // stdout/stderr content
  'metadata', // execution metadata updates
  'error', // error occurred during execution
  'complete', // execution completed successfully
  'wrapper_finalizing', // wrapper sealed its current admitted batch
  'interrupted', // execution was interrupted
  'started', // execution started
  'progress', // progress update (e.g., tokens consumed)
  'kilocode', // Kilocode CLI structured events
  'status', // execution status updates
  'heartbeat', // keep-alive during idle periods
  'pong', // response to ping command from DO
  'commands.available', // catalog of kilo slash commands
  'preparing', // lazy workspace preparation step progress
  'cloud.status', // cloud infrastructure status
  'cloud.worktree.changes.ready',
  'cloud.workspace.artifacts.changed',
  'cloud.workspace.preparation.settled',
  'cloud.message.queued', // user message accepted into pending queue
  'cloud.message.sent', // queued user message delivered to Kilo
  'cloud.message.completed', // accepted user message completed execution
  'cloud.message.failed', // user message delivery failed or was canceled
  'wrapper_event_truncated', // internal size-safety signal (not persisted or broadcast)
  'connected', // synthetic connect snapshot emitted by /stream
  'bootstrap.complete', // synthetic negotiated-bootstrap terminator
  'cloud.sandbox.status', // status subscription frames (sandboxStatus=true)
] as const;

/** Types of events that can flow through the streaming system. */
export type StreamEventType = (typeof STREAM_EVENT_TYPES)[number];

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

/** Error codes for WebSocket protocol errors */
export type StreamErrorCode =
  | 'WS_PROTOCOL_ERROR' // Invalid message format
  | 'WS_AUTH_ERROR' // Authentication failed
  | 'WS_SESSION_NOT_FOUND' // Session doesn't exist
  | 'WS_EXECUTION_NOT_FOUND' // Execution doesn't exist
  | 'WS_DUPLICATE_CONNECTION' // Ingest connection already exists for execution
  | 'WS_INTERNAL_ERROR'; // Internal server error

/**
 * Error message envelope sent to clients when an error occurs.
 */
export type StreamError = {
  type: 'error';
  code: StreamErrorCode;
  message: string;
};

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
export type StreamAttachment = {
  filters: StreamFilters;
  connectedAt: number;
  utsSid?: string;
  utsSub?: string;
  utsIssuedAt?: number;
  utsExpiresAt?: number;
  utsAuthorizedAt?: number;
  utsRevocationCheckedAt?: number;
  utsUncertainSince?: number;
};
