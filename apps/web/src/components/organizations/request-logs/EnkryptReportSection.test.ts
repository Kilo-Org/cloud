import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseHTML } from 'linkedom';
import type {
  EnkryptGuardrailReport,
  EnkryptInputScanReport,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/report';
import type { EnkryptReportSection as EnkryptReportSectionComponent } from './EnkryptReportSection';

let EnkryptReportSection: typeof EnkryptReportSectionComponent;
const originalReact = Object.getOwnPropertyDescriptor(globalThis, 'React');

beforeAll(async () => {
  Object.defineProperty(globalThis, 'React', { configurable: true, writable: true, value: React });
  ({ EnkryptReportSection } = await import('./EnkryptReportSection'));
});

afterAll(() => {
  if (originalReact) Object.defineProperty(globalThis, 'React', originalReact);
  else Reflect.deleteProperty(globalThis, 'React');
});

const timedOutScan: EnkryptInputScanReport = {
  scan: 'log_only',
  part: 'conversation',
  detectors_enabled: ['injection_attack', 'policy_violation'],
  detectors_blocking: [],
  verdict_cache: 'hit',
  verdict_cache_write: 'written',
  total_characters: 576_476,
  total_segments: 1_097,
  cached_characters: 569_536,
  cached_segments: 1_080,
  total_units: 1_097,
  cached_units: 1_080,
  failed_calls_cached: 9,
  calls_cached: 8,
  call_outcomes: { allowed: 8, flagged: 0, blocked: 0, failed: 1, not_sent: 8 },
  calls_skipped: 0,
  omitted_attachments: 2,
  scanned_characters: 3_444,
  decision: 'error_logged',
  error: 'timeout',
  detectors_fired: [],
  attempts: 9,
  credits_cost: 8,
  latency_ms: 56_730,
  chunks: 17,
};

function report(
  scan: EnkryptInputScanReport,
  actions: ('block' | 'log')[] = ['log']
): EnkryptGuardrailReport {
  return {
    settings: {
      status: 'ready',
      detectors: actions.map((action, index) => ({
        detector: index === 0 ? 'injection_attack' : 'keyword_detector',
        action,
      })),
    },
    verdict: 'skip',
    unavailable_reason: null,
    added_latency_ms: 56_730,
    scans: [scan],
  };
}

function renderReport(guardrailReport: EnkryptGuardrailReport) {
  const markup = renderToStaticMarkup(
    createElement(EnkryptReportSection, { report: guardrailReport })
  );
  const { document } = parseHTML(`<!doctype html><html><body>${markup}</body></html>`);
  return document;
}

function scanCardText(guardrailReport: EnkryptGuardrailReport): string {
  const card = renderReport(guardrailReport).querySelector(
    '[aria-label="Enkrypt input guardrail scans"] li'
  );
  return (card?.textContent ?? '').replace(/\s+/g, ' ');
}

describe('EnkryptReportSection configured PII detector', () => {
  it('shows the labels of the selected native groups', () => {
    const document = renderReport({
      ...report(timedOutScan),
      settings: {
        status: 'ready',
        detectors: [
          {
            detector: 'pii',
            action: 'log',
            pii_groups: ['api_key', 'credentials', 'personal_info', 'contact_info'],
          },
        ],
      },
    });

    expect(document.body.textContent).toContain(
      'API keys, Credentials, Personal information, Contact information'
    );
  });
});

describe('EnkryptReportSection scan card', () => {
  it('breaks down a scan the deadline cut short', () => {
    const text = scanCardText(report(timedOutScan));

    expect(text).toContain('Partly failed, logged only');
    expect(text).toContain('17 needed · 8 allowed · 1 failed · 8 not sent');
    expect(text).toContain('Partial hit, stored 8 verdicts, 9 failed (5 min)');
    expect(text).toContain(
      "Timed out: 1 call failed and 8 calls were not sent. All of the request's calls share one 60 s deadline."
    );
    expect(text).not.toContain('Segments fully cached');
    expect(text).not.toContain('Attempts');
  });

  it('says that a log-only scan shares the deadline with the blocking scan that runs first', () => {
    expect(scanCardText(report(timedOutScan, ['log', 'block']))).toContain(
      'share one 60 s deadline, and the blocking scan runs first.'
    );
  });

  it('keeps the error badge when no call finished', () => {
    const text = scanCardText(
      report({
        ...timedOutScan,
        calls_cached: 0,
        failed_calls_cached: 17,
        call_outcomes: { allowed: 0, flagged: 0, blocked: 0, failed: 1, not_sent: 16 },
      })
    );

    expect(text).toContain('Error, logged only');
    expect(text).toContain('17 needed · 1 failed · 16 not sent');
    expect(text).toContain('Partial hit, stored 17 failed (5 min)');
  });

  it('shows segments fully cached when a segment was split into slices', () => {
    expect(scanCardText(report({ ...timedOutScan, total_units: 1_098 }))).toContain(
      'Segments fully cached'
    );
  });

  it('labels the summed call latency as total call time', () => {
    expect(scanCardText(report(timedOutScan))).toContain('Total call time 56.73 s');
  });

  it('derives the calls not sent from an older report without call outcomes', () => {
    const { calls_cached: _cached, call_outcomes: _outcomes, ...older } = timedOutScan;
    const text = scanCardText(report(older));

    expect(text).toContain('Error, logged only');
    expect(text).toContain('Calls needed17');
    expect(text).toContain('Calls made9');
    expect(text).toContain('Calls not sent8');
    expect(text).toContain('Partial hit, stored (failed, 5 min)');
    expect(text).toContain("Timed out. All of the request's calls share one 60 s deadline.");
  });
});

describe('EnkryptReportSection rate limit', () => {
  const rateLimitedScan: EnkryptInputScanReport = {
    ...timedOutScan,
    scan: 'blocking',
    detectors_blocking: ['injection_attack'],
    decision: 'error_fail_open',
    error: 'rate_limited',
    failed_calls_cached: 9,
    calls_cached: 8,
    call_outcomes: { allowed: 8, flagged: 0, blocked: 0, failed: 0, not_sent: 9 },
  };

  function sectionText(guardrailReport: EnkryptGuardrailReport): string {
    return (renderReport(guardrailReport).body.textContent ?? '').replace(/\s+/g, ' ');
  }

  it('says that calls were not sent because of the rate limit', () => {
    const text = scanCardText(report(rateLimitedScan, ['block']));

    expect(text).toContain(
      "Rate limited: 9 calls were not sent. Kilo's limit on calls to Enkrypt for this organization, shared across the gateway, was reached for this minute."
    );
    expect(text).not.toContain('Timed out');
  });

  it('shows a rate-limited blocking scan as blocking the request', () => {
    const scan: EnkryptInputScanReport = {
      ...rateLimitedScan,
      decision: 'error_fail_closed',
      call_outcomes: { ...rateLimitedScan.call_outcomes!, allowed: 0 },
    };
    const text = scanCardText(report(scan, ['block']));

    expect(text).toContain('Rate limited, request blocked');
    expect(text).toContain(
      "Rate limited: 9 calls were not sent. Kilo's limit on calls to Enkrypt for this organization, shared across the gateway, was reached for this minute."
    );

    const section = sectionText({
      ...report(scan, ['block']),
      verdict: 'unavailable',
      unavailable_reason: 'transient',
    });
    expect(section).toContain('Unavailable');
    expect(section).toContain('Transient error');
    expect(section).not.toContain('allowed unscanned');
  });

  it('names the rate limit as why an older report failed open', () => {
    const text = sectionText({
      ...report(
        {
          ...rateLimitedScan,
          call_outcomes: { ...rateLimitedScan.call_outcomes!, allowed: 0, not_sent: 17 },
        },
        ['block']
      ),
      verdict: 'fail_open',
    });

    expect(text).toContain('Rate limited, allowed unscanned');
    expect(text).toContain(
      "Kilo's limit on calls to Enkrypt for this organization was reached, so the guardrail failed open: the request was sent without a complete scan."
    );
    expect(text).not.toContain('5 minutes');
    expect(text).not.toContain('Enkrypt failed');
  });

  it('blames the blocking scan when only the log-only scan was rate limited', () => {
    const blockingFailed: EnkryptInputScanReport = { ...rateLimitedScan, error: 'http_503' };
    const logOnlyRateLimited: EnkryptInputScanReport = {
      ...rateLimitedScan,
      scan: 'log_only',
      decision: 'error_logged',
    };
    const text = sectionText({
      ...report(blockingFailed, ['block', 'log']),
      scans: [blockingFailed, logOnlyRateLimited],
      verdict: 'fail_open',
    });

    expect(text).toContain(
      'Enkrypt failed, so the guardrail failed open: the request was sent without a complete scan. The content that failed is treated as allowed for 5 minutes, then scanned again.'
    );
    expect(text).not.toContain('Rate limited, allowed unscanned');
  });

  it('keeps naming an Enkrypt failure when the request was not rate limited', () => {
    const text = sectionText({
      ...report({ ...rateLimitedScan, error: 'http_503' }, ['block']),
      verdict: 'fail_open',
    });

    expect(text).toContain('Enkrypt failed, so the guardrail failed open');
  });
});
