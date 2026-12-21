import { describe, it, expect } from 'vitest';
import {
  InvalidStreamFiltersError,
  matchesFilters,
  parseStreamFilters,
  streamFilterQueryError,
} from './filters.js';
import { MAX_STREAM_FILTER_VALUES, type StoredEvent, type StreamFilters } from './types.js';
import type { SessionId, ExecutionId, EventId } from '../types/ids.js';

describe('WebSocket Filters', () => {
  describe('parseStreamFilters', () => {
    const sessionId = 'sess_123' as SessionId;

    it('should parse empty URL with just sessionId', () => {
      const url = new URL('https://example.com/stream');
      const filters = parseStreamFilters(url, sessionId);

      expect(filters.sessionId).toBe(sessionId);
      expect(filters.fromId).toBeUndefined();
      expect(filters.executionIds).toBeUndefined();
      expect(filters.eventTypes).toBeUndefined();
      expect(filters.startTime).toBeUndefined();
      expect(filters.endTime).toBeUndefined();
    });

    it('should parse fromId as number', () => {
      const url = new URL('https://example.com/stream?fromId=123');
      const filters = parseStreamFilters(url, sessionId);

      expect(filters.fromId).toBe(123);
    });

    it('parses a mutation cursor independently of event identity', () => {
      const filters = parseStreamFilters(
        new URL('https://example.com/stream?fromId=900&afterCursor=12'),
        sessionId
      );
      expect(filters.fromId).toBe(900);
      expect(filters.afterCursor).toBe(12);
    });

    it.each(['-1', '1.5', 'Infinity', 'NaN', '2x', '9007199254740992', ''])(
      'ignores invalid mutation cursor %s',
      cursor => {
        const filters = parseStreamFilters(
          new URL(`https://example.com/stream?afterCursor=${cursor}`),
          sessionId
        );
        expect(filters.afterCursor).toBeUndefined();
      }
    );

    it('should ignore non-numeric fromId', () => {
      const url = new URL('https://example.com/stream?fromId=abc');
      const filters = parseStreamFilters(url, sessionId);

      expect(filters.fromId).toBeUndefined();
    });

    it('should parse executionIds as comma-separated list', () => {
      const url = new URL('https://example.com/stream?executionIds=exc_1,msg_abc123,exc_2');
      const filters = parseStreamFilters(url, sessionId);

      expect(filters.executionIds).toEqual(['exc_1', 'msg_abc123', 'exc_2']);
    });

    it('should parse eventTypes as comma-separated list', () => {
      const url = new URL('https://example.com/stream?eventTypes=output,error,complete');
      const filters = parseStreamFilters(url, sessionId);

      expect(filters.eventTypes).toEqual(['output', 'error', 'complete']);
    });

    it('de-duplicates list filters', () => {
      const url = new URL(
        'https://example.com/stream?executionIds=exc_1,exc_1,exc_2&eventTypes=output,output'
      );
      const filters = parseStreamFilters(url, sessionId);

      expect(filters.executionIds).toEqual(['exc_1', 'exc_2']);
      expect(filters.eventTypes).toEqual(['output']);
    });

    it.each(['exec_1', 'exc_', 'exc_1\n'])('rejects invalid execution ID %j', executionId => {
      const url = new URL(
        `https://example.com/stream?executionIds=${encodeURIComponent(executionId)}`
      );

      expect(() => parseStreamFilters(url, sessionId)).toThrow(InvalidStreamFiltersError);
    });

    it('accepts the wire-only stream event types', () => {
      const url = new URL(
        'https://example.com/stream?eventTypes=connected,bootstrap.complete,cloud.sandbox.status'
      );

      expect(parseStreamFilters(url, sessionId).eventTypes).toEqual([
        'connected',
        'bootstrap.complete',
        'cloud.sandbox.status',
      ]);
    });

    it('accepts the active autocommit and wrapper lifecycle stream event types', () => {
      const eventTypes = [
        'autocommit_started',
        'autocommit_completed',
        'wrapper_resumed',
        'wrapper_disconnected',
        'wrapper_reconnected',
      ];
      const url = new URL(`https://example.com/stream?eventTypes=${eventTypes.join(',')}`);

      expect(parseStreamFilters(url, sessionId).eventTypes).toEqual(eventTypes);
    });

    it.each(['metadata', 'progress'])('rejects the non-protocol event type %s', eventType => {
      const url = new URL(`https://example.com/stream?eventTypes=${eventType}`);

      expect(() => parseStreamFilters(url, sessionId)).toThrow(InvalidStreamFiltersError);
    });

    it('rejects an unknown event type', () => {
      const url = new URL('https://example.com/stream?eventTypes=output,not-an-event');

      expect(() => parseStreamFilters(url, sessionId)).toThrow(InvalidStreamFiltersError);
    });

    it('rejects more execution IDs than the cap', () => {
      const ids = Array.from({ length: MAX_STREAM_FILTER_VALUES + 1 }, (_, i) => `exc_${i}`);
      const url = new URL(`https://example.com/stream?executionIds=${ids.join(',')}`);

      expect(() => parseStreamFilters(url, sessionId)).toThrow(InvalidStreamFiltersError);
    });

    it('accepts exactly the cap after de-duplication', () => {
      const ids = Array.from({ length: MAX_STREAM_FILTER_VALUES }, (_, i) => `exc_${i}`);
      const url = new URL(`https://example.com/stream?executionIds=${[...ids, ...ids].join(',')}`);

      expect(parseStreamFilters(url, sessionId).executionIds).toEqual(ids);
    });

    it('reports filter errors without throwing through the validation helper', () => {
      expect(streamFilterQueryError(new URL('https://example.com/stream?eventTypes=nope'))).toBe(
        'Invalid eventTypes filter'
      );
      expect(
        streamFilterQueryError(new URL('https://example.com/stream?eventTypes=output'))
      ).toBeNull();
    });

    it('should parse startTime and endTime as numbers', () => {
      const url = new URL('https://example.com/stream?startTime=1000&endTime=2000');
      const filters = parseStreamFilters(url, sessionId);

      expect(filters.startTime).toBe(1000);
      expect(filters.endTime).toBe(2000);
    });

    it('parses ISO 8601 startTime and endTime', () => {
      const url = new URL(
        'https://example.com/stream?startTime=2024-01-15T10:30:00Z&endTime=2024-01-16T10:30:00Z'
      );
      const filters = parseStreamFilters(url, sessionId);

      expect(filters.startTime).toBe(Date.parse('2024-01-15T10:30:00Z'));
      expect(filters.endTime).toBe(Date.parse('2024-01-16T10:30:00Z'));
    });

    it.each(['2x', '9007199254740992', 'invalid', ''])(
      'ignores invalid timestamp filter %j',
      value => {
        const url = new URL(`https://example.com/stream?startTime=${value}&endTime=${value}`);
        const filters = parseStreamFilters(url, sessionId);

        expect(filters.startTime).toBeUndefined();
        expect(filters.endTime).toBeUndefined();
      }
    );

    it('parses zero and negative integer timestamps', () => {
      const url = new URL('https://example.com/stream?startTime=0&endTime=-1000');
      const filters = parseStreamFilters(url, sessionId);

      expect(filters.startTime).toBe(0);
      expect(filters.endTime).toBe(-1000);
    });

    it('should parse all filters together', () => {
      const url = new URL(
        'https://example.com/stream?fromId=100&executionIds=exc_1,exc_2&eventTypes=output&startTime=1000&endTime=2000'
      );
      const filters = parseStreamFilters(url, sessionId);

      expect(filters).toEqual({
        sessionId,
        fromId: 100,
        executionIds: ['exc_1', 'exc_2'],
        eventTypes: ['output'],
        startTime: 1000,
        endTime: 2000,
      });
    });
  });

  describe('matchesFilters', () => {
    const createEvent = (overrides?: Partial<StoredEvent>): StoredEvent => ({
      id: 1 as EventId,
      execution_id: 'exc_1',
      session_id: 'sess_1',
      stream_event_type: 'output',
      payload: '{}',
      timestamp: 1500,
      ...overrides,
    });

    const createFilters = (overrides?: Partial<StreamFilters>): StreamFilters => ({
      sessionId: 'sess_1' as SessionId,
      ...overrides,
    });

    it('should match when no filters specified', () => {
      const event = createEvent();
      const filters = createFilters();

      expect(matchesFilters(event, filters)).toBe(true);
    });

    it('should match when executionId is in executionIds list', () => {
      const event = createEvent({ execution_id: 'exc_2' });
      const filters = createFilters({ executionIds: ['exc_1', 'exc_2'] as ExecutionId[] });

      expect(matchesFilters(event, filters)).toBe(true);
    });

    it('should not match when executionId is not in executionIds list', () => {
      const event = createEvent({ execution_id: 'exc_3' });
      const filters = createFilters({ executionIds: ['exc_1', 'exc_2'] as ExecutionId[] });

      expect(matchesFilters(event, filters)).toBe(false);
    });

    it('should match when eventType is in eventTypes list', () => {
      const event = createEvent({ stream_event_type: 'error' });
      const filters = createFilters({ eventTypes: ['output', 'error'] });

      expect(matchesFilters(event, filters)).toBe(true);
    });

    it('should not match when eventType is not in eventTypes list', () => {
      const event = createEvent({ stream_event_type: 'complete' });
      const filters = createFilters({ eventTypes: ['output', 'error'] });

      expect(matchesFilters(event, filters)).toBe(false);
    });

    it('should match when timestamp >= startTime (inclusive)', () => {
      const event = createEvent({ timestamp: 1000 });
      const filters = createFilters({ startTime: 1000 });

      expect(matchesFilters(event, filters)).toBe(true);
    });

    it('should not match when timestamp < startTime', () => {
      const event = createEvent({ timestamp: 999 });
      const filters = createFilters({ startTime: 1000 });

      expect(matchesFilters(event, filters)).toBe(false);
    });

    it('should match when timestamp <= endTime (inclusive)', () => {
      const event = createEvent({ timestamp: 2000 });
      const filters = createFilters({ endTime: 2000 });

      expect(matchesFilters(event, filters)).toBe(true);
    });

    it('should not match when timestamp > endTime', () => {
      const event = createEvent({ timestamp: 2001 });
      const filters = createFilters({ endTime: 2000 });

      expect(matchesFilters(event, filters)).toBe(false);
    });

    it('should require all filters to match (AND logic)', () => {
      const event = createEvent({
        execution_id: 'exc_1',
        stream_event_type: 'output',
        timestamp: 1500,
      });

      const filters = createFilters({
        executionIds: ['exc_1'] as ExecutionId[],
        eventTypes: ['output'],
        startTime: 1000,
        endTime: 2000,
      });

      expect(matchesFilters(event, filters)).toBe(true);
    });

    it('should not match if any filter fails', () => {
      const event = createEvent({
        execution_id: 'exc_1',
        stream_event_type: 'error', // Wrong type
        timestamp: 1500,
      });

      const filters = createFilters({
        executionIds: ['exc_1'] as ExecutionId[],
        eventTypes: ['output'], // Requires 'output' but event is 'error'
        startTime: 1000,
        endTime: 2000,
      });

      expect(matchesFilters(event, filters)).toBe(false);
    });
  });
});
