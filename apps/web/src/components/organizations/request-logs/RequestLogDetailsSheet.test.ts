import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseHTML } from 'linkedom';
import type {
  RequestLogDetails,
  RequestLogRow,
  RequestSummary as RequestSummaryComponent,
} from './RequestLogDetailsSheet';

jest.mock('@/lib/trpc/utils', () => ({ useTRPC: jest.fn() }));

let RequestSummary: typeof RequestSummaryComponent;
const originalReact = Object.getOwnPropertyDescriptor(globalThis, 'React');

beforeAll(async () => {
  Object.defineProperty(globalThis, 'React', { configurable: true, writable: true, value: React });
  ({ RequestSummary } = await import('./RequestLogDetailsSheet'));
});

afterAll(() => {
  if (originalReact) Object.defineProperty(globalThis, 'React', originalReact);
  else Reflect.deleteProperty(globalThis, 'React');
});

const row: RequestLogRow = {
  id: '00000000-0000-4000-8000-000000000001',
  created_at: '2026-01-01T00:00:00.000Z',
  user: { id: 'user-1', name: 'Example', email: 'user@example.com' },
  model: 'example/model',
  provider: 'Example',
  user_agent_name: 'Kilo Code',
  cost_microdollars: 0,
  input_tokens: 0,
  output_tokens: 0,
  cache_hit_tokens: 0,
  is_user_byok: false,
  has_error: false,
  project_id: null,
  feature: null,
  latency_ms: null,
  generation_time_ms: null,
};

function details(): RequestLogDetails {
  return {
    request: {
      model: 'example/model',
      requested_model: 'example/model',
      provider: null,
      inference_provider: null,
      cache_write_tokens: 0,
      status_code: 200,
      finish_reason: null,
      api_kind: null,
      streamed: true,
      auto_model: null,
      session_id: null,
      editor_name: null,
      mode: null,
      inference_region: null,
      reasoning_setting: null,
      parent_session_id: null,
      auto_routing: null,
    },
    metadata: { status: 'not-configured' },
    upstream_id: null,
    gateway_region: null,
  };
}

function userAgentValue(userAgent: string, requestDetails?: RequestLogDetails) {
  const markup = renderToStaticMarkup(
    createElement(RequestSummary, {
      row: { ...row, user_agent_name: userAgent },
      details: requestDetails,
    })
  );
  const { document } = parseHTML(markup);
  const label = Array.from(document.querySelectorAll('dt')).find(
    element => element.textContent === 'User Agent'
  );
  expect(label).toBeDefined();
  return label?.nextElementSibling?.textContent;
}

describe('request-log user agent', () => {
  it('shows the human-readable name in the request details', () => {
    expect(userAgentValue('Kilo Code', details())).toBe('Kilo Code');
  });

  it('shows Unknown when no user agent was recorded', () => {
    expect(userAgentValue('Unknown', details())).toBe('Unknown');
  });

  it('shows the normalized list-row name before details load', () => {
    expect(userAgentValue('Kilo CLI')).toBe('Kilo CLI');
  });
});

function detailLabels(requestDetails?: RequestLogDetails) {
  const markup = renderToStaticMarkup(
    createElement(RequestSummary, { row, details: requestDetails })
  );
  const { document } = parseHTML(markup);
  return Array.from(document.querySelectorAll('dt')).map(element => element.textContent);
}

describe('request-log provider response id', () => {
  it('shows the provider response id when the details carry one', () => {
    const markup = renderToStaticMarkup(
      createElement(RequestSummary, {
        row,
        details: { ...details(), upstream_id: 'gen-upstream-1' },
      })
    );
    const { document } = parseHTML(markup);
    const label = Array.from(document.querySelectorAll('dt')).find(
      element => element.textContent === 'Provider response ID'
    );
    expect(label?.nextElementSibling?.textContent).toContain('gen-upstream-1');
  });

  it('leaves the row out when there is no provider response id', () => {
    expect(detailLabels(details())).not.toContain('Provider response ID');
    expect(detailLabels()).not.toContain('Provider response ID');
  });
});

function detailValue(label: string, requestDetails?: RequestLogDetails) {
  const markup = renderToStaticMarkup(
    createElement(RequestSummary, { row, details: requestDetails })
  );
  const { document } = parseHTML(markup);
  const term = Array.from(document.querySelectorAll('dt')).find(
    element => element.textContent === label
  );
  return term?.nextElementSibling?.textContent;
}

describe('request-log gateway region', () => {
  it('names a known region and keeps its id', () => {
    expect(detailValue('Gateway region', { ...details(), gateway_region: 'sfo1' })).toBe(
      'San Francisco (sfo1)'
    );
  });

  it('shows an unknown region as recorded', () => {
    expect(detailValue('Gateway region', { ...details(), gateway_region: 'iad1' })).toBe('iad1');
  });

  it('shows no region when none was archived or details have not loaded', () => {
    expect(detailValue('Gateway region', details())).toBe('—');
    expect(detailValue('Gateway region')).toBe('—');
  });
});
