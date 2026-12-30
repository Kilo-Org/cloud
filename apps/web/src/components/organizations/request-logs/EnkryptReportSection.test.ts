import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseHTML } from 'linkedom';
import {
  DETECTOR_DETAILS,
  PII_GROUP_DETAILS,
} from '@/components/organizations/guardrails/enkrypt-detector-details';
import { detectorLabel } from './enkrypt-usage-labels';
import type {
  EnkryptGuardrailReport,
  EnkryptInputScanReport,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/report';
import type {
  EnkryptReportSection as EnkryptReportSectionComponent,
  legacyCallsNeededHint as LegacyCallsNeededHint,
  resolveMaxScanCharacters as ResolveMaxScanCharacters,
  unitsCachedHint as UnitsCachedHint,
} from './EnkryptReportSection';

let EnkryptReportSection: typeof EnkryptReportSectionComponent;
let legacyCallsNeededHint: typeof LegacyCallsNeededHint;
let resolveMaxScanCharacters: typeof ResolveMaxScanCharacters;
let unitsCachedHint: typeof UnitsCachedHint;
const originalReact = Object.getOwnPropertyDescriptor(globalThis, 'React');

beforeAll(async () => {
  Object.defineProperty(globalThis, 'React', { configurable: true, writable: true, value: React });
  ({ EnkryptReportSection, legacyCallsNeededHint, resolveMaxScanCharacters, unitsCachedHint } =
    await import('./EnkryptReportSection'));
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

  it('shows the configured scan limit in both scan-size hints', () => {
    expect(unitsCachedHint(30_000)).toContain('over 30,000 characters');
    expect(legacyCallsNeededHint(30_000, undefined)).toContain('up to 30,000 characters');
    expect(legacyCallsNeededHint(30_000, 0)).toBe('One call per uncached unit.');
  });

  it('resolves the configured scan limit and falls back to the default for older reports', () => {
    expect(resolveMaxScanCharacters(report(timedOutScan))).toBe(100_000);
    expect(resolveMaxScanCharacters({ ...report(timedOutScan), max_scan_characters: 30_000 })).toBe(
      30_000
    );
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
      "Rate limited: 9 calls were not sent. Kilo's limit on calls to Enkrypt, shared by all requests, was reached for this minute."
    );
    expect(text).not.toContain('Timed out');
  });

  it('names the rate limit as why the request failed open', () => {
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
      "Kilo's limit on calls to Enkrypt was reached, so the guardrail failed open: the request was sent without a complete scan."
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

describe('Enkrypt detector label metadata', () => {
  const webRoot = existsSync(path.join(process.cwd(), 'src/components/organizations'))
    ? process.cwd()
    : path.join(process.cwd(), 'apps/web');
  const sourceRoot = path.join(webRoot, 'src');
  const requestLogsRoot = path.join(sourceRoot, 'components/organizations/request-logs');

  function runtimeImports(source: string): string[] {
    const specifiers: string[] = [];
    const statementPattern =
      /(?:import|export)\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"]|import\s+['"]([^'"]+)['"]/g;
    for (const match of source.matchAll(statementPattern)) {
      const clause = match[1];
      const specifier = match[2] ?? match[3];
      if (!specifier) continue;
      if (!clause || clause.trim().startsWith('type ')) continue;
      const braces = clause.match(/\{([\s\S]*?)\}/);
      if (braces) {
        const hasRuntimeBinding = braces[1]
          .split(',')
          .map(part => part.trim())
          .some(part => part.length > 0 && !part.startsWith('type '));
        const outsideBraces = clause
          .replace(/\{[\s\S]*?\}/, '')
          .replace(/,/g, '')
          .trim();
        if (!hasRuntimeBinding && outsideBraces.length === 0) continue;
      }
      specifiers.push(specifier);
    }
    return specifiers;
  }

  function resolveModule(fromFile: string, specifier: string): string | null {
    let base: string;
    if (specifier.startsWith('@/')) {
      base = path.join(sourceRoot, specifier.slice(2));
    } else if (specifier.startsWith('.')) {
      base = path.resolve(path.dirname(fromFile), specifier);
    } else {
      return null;
    }
    const candidates = [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      `${base}.js`,
      `${base}.jsx`,
      path.join(base, 'index.ts'),
      path.join(base, 'index.tsx'),
    ];
    return (
      candidates.find(candidate => existsSync(candidate) && statSync(candidate).isFile()) ?? null
    );
  }

  function runtimeClosure(entryFiles: string[]): { files: string[]; packages: string[] } {
    const files = new Set<string>();
    const packages = new Set<string>();
    const queue = [...entryFiles];
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (files.has(file)) continue;
      files.add(file);
      const source = readFileSync(file, 'utf8');
      for (const specifier of runtimeImports(source)) {
        if (specifier.startsWith('.') || specifier.startsWith('@/')) {
          const resolved = resolveModule(file, specifier);
          if (resolved) queue.push(resolved);
        } else {
          packages.add(specifier);
        }
      }
    }
    return { files: [...files], packages: [...packages] };
  }

  it('keeps detector and PII group labels and descriptions unchanged', () => {
    expect(DETECTOR_DETAILS.injection_attack).toEqual({
      label: 'Prompt injection',
      description: 'Detects attempts to override instructions or jailbreak the model.',
    });
    expect(DETECTOR_DETAILS.pii.label).toBe('Personal data and credentials');
    expect(DETECTOR_DETAILS.sponge_attack.description).toBe(
      'Detects inputs crafted to waste model compute.'
    );
    expect(PII_GROUP_DETAILS.api_key).toEqual({
      label: 'API keys',
      description: 'API keys, access tokens and AWS secret keys.',
    });
    expect(PII_GROUP_DETAILS.credentials.description).toBe(
      'Private keys, recovery codes and database connection strings. Standalone passwords are excluded.'
    );
    expect(PII_GROUP_DETAILS.contact_info).toEqual({
      label: 'Contact information',
      description: 'Email addresses and phone numbers.',
    });
    expect(detectorLabel('keyword_detector')).toBe('Banned keywords');
    expect(detectorLabel('bias')).toBe('Bias');
  });

  it('loads label metadata without pulling in the client editor or runtime schema modules', () => {
    const detailsPath = path.join(
      sourceRoot,
      'components/organizations/guardrails/enkrypt-detector-details.ts'
    );
    const detailsSource = readFileSync(detailsPath, 'utf8');
    expect(detailsSource).not.toContain('use client');
    expect(runtimeImports(detailsSource)).toEqual([]);

    const closure = runtimeClosure([
      path.join(requestLogsRoot, 'enkrypt-usage-labels.ts'),
      path.join(requestLogsRoot, 'EnkryptReportSection.tsx'),
    ]);
    const forbiddenFiles = [
      path.join(sourceRoot, 'components/organizations/guardrails/EnkryptDetectorList.tsx'),
      path.join(sourceRoot, 'components/organizations/guardrails/enkrypt-guardrails-draft.ts'),
    ];
    for (const forbidden of forbiddenFiles) {
      expect(closure.files).not.toContain(forbidden);
    }
    expect(closure.packages).not.toContain('@kilocode/db/schema-types');
  });
});
