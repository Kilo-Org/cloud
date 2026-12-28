/**
 * Type-safe IDs using template literals for the WebSocket streaming feature.
 *
 * These IDs provide compile-time type safety and runtime validation
 * for the various entity identifiers used in the cloud-agent system.
 */

import { ulid } from 'ulid';
import * as sessionIngest from '@kilocode/session-ingest-contracts';

/**
 * Unique identifier for an execution request.
 * Format: exc_<ulid>
 *
 * The exc_ prefix is required for execution correlation.
 */
export type ExecutionId = `exc_${string}`;

/**
 * Union of IDs that can be used as an event source.
 * Lazy-prep collapsed the former `PreparationId` branch, so only execution IDs
 * remain; the alias is kept for callers that still read `EventSourceId`.
 */
export type EventSourceId = ExecutionId;

/** Cloud session identity. */
export type SessionId = `${typeof sessionIngest.CONTROL_PLANE_SESSION_PREFIX}${string}`;

/** Unique identifier for an execution lease */
export type LeaseId = `lease_${string}`;

/** User identifier from the authentication system */
export type UserId = string;

/** Auto-incrementing event ID in SQLite storage */
export type EventId = number;

/** Generate a new unique execution ID (exc_<ulid> format for execution tracking) */
export const createExecutionId = (): ExecutionId => `exc_${ulid()}`;

/** Generate a new unique lease ID */
export const createLeaseId = (): LeaseId => `lease_${crypto.randomUUID()}`;

/** Check if a string is a valid ExecutionId (exc_<ulid> format) */
export const isExecutionId = (s: string): s is ExecutionId => s.startsWith('exc_');

/** Check whether an ID uses the cloud session namespace. */
export const isSessionId = (s: string): s is SessionId => sessionIngest.isControlPlaneSessionId(s);

/** Check if a string is a valid LeaseId */
export const isLeaseId = (s: string): s is LeaseId => s.startsWith('lease_');
