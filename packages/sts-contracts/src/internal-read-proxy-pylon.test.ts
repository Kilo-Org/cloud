import { describe, expect, it } from 'vitest';
import {
  InternalReadProxyPylonResultSchema,
  PylonIssuesGetRequestSchema,
  PylonIssuesMessagesRequestSchema,
  PylonIssuesSearchRequestSchema,
} from './internal-read-proxy-pylon';

const START = '2026-11-17T00:00:00Z';
const END = '2026-12-17T00:00:00Z';

describe('Pylon request contracts', () => {
  it('applies defaults and accepts a 30-day window with a cursor', () => {
    expect(PylonIssuesSearchRequestSchema.parse({ startTime: START, endTime: END })).toEqual({
      startTime: START,
      endTime: END,
      timeField: 'updated_at',
      limit: 100,
    });
    expect(
      PylonIssuesSearchRequestSchema.parse({
        startTime: START,
        endTime: END,
        timeField: 'created_at',
        cursor: 'eyJwYWdlIjoyfQ==',
        limit: 200,
      })
    ).toMatchObject({ timeField: 'created_at', cursor: 'eyJwYWdlIjoyfQ==', limit: 200 });
    expect(
      PylonIssuesSearchRequestSchema.safeParse({
        startTime: '2026-11-12T00:00:00Z',
        endTime: END,
      }).success
    ).toBe(true);
    expect(
      PylonIssuesGetRequestSchema.parse({ issueId: '1E0B3C9A-1111-4222-8333-444455556666' })
    ).toEqual({ issueId: '1E0B3C9A-1111-4222-8333-444455556666' });
    expect(PylonIssuesGetRequestSchema.parse({ issueId: '4321' })).toEqual({ issueId: '4321' });
    expect(
      PylonIssuesMessagesRequestSchema.parse({ issueId: '1E0B3C9A-1111-4222-8333-444455556666' })
    ).toEqual({ issueId: '1E0B3C9A-1111-4222-8333-444455556666', limit: 50 });
    expect(
      PylonIssuesMessagesRequestSchema.parse({ issueId: '4321', limit: 100, cursor: 'c~1.a%3D' })
    ).toEqual({ issueId: '4321', limit: 100, cursor: 'c~1.a%3D' });
    expect(
      PylonIssuesSearchRequestSchema.safeParse({
        startTime: START,
        endTime: END,
        cursor: 'x'.repeat(1024),
      }).success
    ).toBe(true);
  });

  it.each([
    [PylonIssuesSearchRequestSchema, { startTime: START }],
    [PylonIssuesSearchRequestSchema, { startTime: END, endTime: START }],
    [PylonIssuesSearchRequestSchema, { startTime: END, endTime: END }],
    // 35 days plus one second.
    [PylonIssuesSearchRequestSchema, { startTime: '2026-11-11T23:59:59Z', endTime: END }],
    [PylonIssuesSearchRequestSchema, { startTime: 'yesterday', endTime: END }],
    [PylonIssuesSearchRequestSchema, { startTime: START, endTime: END, timeField: 'closed_at' }],
    [PylonIssuesSearchRequestSchema, { startTime: START, endTime: END, cursor: 'a b' }],
    [PylonIssuesSearchRequestSchema, { startTime: START, endTime: END, cursor: 'x'.repeat(1025) }],
    [PylonIssuesSearchRequestSchema, { startTime: START, endTime: END, limit: 0 }],
    [PylonIssuesSearchRequestSchema, { startTime: START, endTime: END, limit: 201 }],
    [PylonIssuesSearchRequestSchema, { startTime: START, endTime: END, limit: '10' }],
    [PylonIssuesSearchRequestSchema, { startTime: START, endTime: END, filter: {} }],
    [PylonIssuesGetRequestSchema, { issueId: '../accounts' }],
    [PylonIssuesGetRequestSchema, { issueId: '12345678901' }],
    [PylonIssuesGetRequestSchema, { issueId: '1e0b3c9a-1111-4222-8333-44445555666' }],
    [PylonIssuesGetRequestSchema, { issueId: '42', extra: true }],
    [PylonIssuesMessagesRequestSchema, { issueId: '../accounts' }],
    [PylonIssuesMessagesRequestSchema, { issueId: '12345678901' }],
    [PylonIssuesMessagesRequestSchema, { issueId: '1e0b3c9a-1111-4222-8333-44445555666' }],
    [PylonIssuesMessagesRequestSchema, { issueId: '42', limit: 101 }],
    [PylonIssuesMessagesRequestSchema, { issueId: '42', extra: true }],
    [PylonIssuesMessagesRequestSchema, { issueId: '42', cursor: 'a&b' }],
  ] as const)('rejects inputs outside the allowlist: %#', (schema, input) => {
    expect(schema.safeParse(input).success).toBe(false);
  });

  it('accepts projected results and refuses unprojected fields', () => {
    const issue = {
      id: 'issue-1',
      number: 7,
      createdAt: START,
      updatedAt: END,
      latestMessageTime: null,
      state: 'new',
      source: 'email',
      type: 'conversation',
      tags: ['billing'],
      customFields: { question_type: 'billing' },
      numberOfTouches: 2,
      title: 'Cannot top up',
      bodyText: 'Payment fails',
    };
    expect(
      InternalReadProxyPylonResultSchema.safeParse({
        status: 'ok',
        durationMs: 3,
        nextCursor: null,
        issues: [issue],
      }).success
    ).toBe(true);
    expect(
      InternalReadProxyPylonResultSchema.safeParse({
        status: 'ok',
        durationMs: 2,
        issue,
      }).success
    ).toBe(true);
    expect(
      InternalReadProxyPylonResultSchema.safeParse({
        status: 'ok',
        durationMs: 2,
        issue: { ...issue, requester: { email: 'a@b.co' } },
      }).success
    ).toBe(false);

    expect(
      InternalReadProxyPylonResultSchema.safeParse({
        status: 'ok',
        durationMs: 3,
        nextCursor: null,
        issues: [{ ...issue, requester: { email: 'a@b.co' } }],
      }).success
    ).toBe(false);
    expect(
      InternalReadProxyPylonResultSchema.safeParse({
        status: 'ok',
        durationMs: 3,
        nextCursor: null,
        issues: [{ ...issue, customFields: { account_email: 'x' } }],
      }).success
    ).toBe(false);
    expect(
      InternalReadProxyPylonResultSchema.safeParse({
        status: 'ok',
        durationMs: 1,
        nextCursor: null,
        messages: [
          {
            id: 'm1',
            timestamp: END,
            isPrivate: true,
            authorRole: 'agent',
            hasAttachments: false,
            text: 'refund approved',
          },
        ],
      }).success
    ).toBe(true);
    expect(InternalReadProxyPylonResultSchema.safeParse({ status: 'not_found' }).success).toBe(
      true
    );
  });
});
