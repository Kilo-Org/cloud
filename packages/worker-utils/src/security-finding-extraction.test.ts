import { describe, expect, it } from 'vitest';
import { SANDBOX_SUGGESTED_ACTIONS } from '@kilocode/db/schema-types';
import {
  EXTRACTION_SERVICE_VERSION,
  EXTRACTION_SYSTEM_PROMPT,
  EXTRACTION_TOOL_NAME,
  ExtractionResultSchema,
  SUBMIT_EXTRACTION_TOOL,
  buildExtractionPrompt,
  createFallbackExtraction,
  parseExtractionResult,
} from './security-finding-extraction';

const finding = {
  package_name: 'example-package',
  package_ecosystem: 'npm',
  severity: 'high',
  dependency_scope: 'runtime',
  cve_id: 'CVE-2026-1234',
  ghsa_id: 'GHSA-1234-5678',
  title: 'Example vulnerability',
  vulnerable_version_range: '<2.0.0',
  patched_version: '2.0.0',
};

const validResult = {
  isExploitable: true,
  exploitabilityReasoning: 'Reachable from server entrypoint.',
  usageLocations: ['src/server.ts:10'],
  suggestedFix: 'Upgrade to 2.0.0.',
  suggestedAction: 'open_pr',
  summary: 'Vulnerable code is reachable at runtime.',
};

describe('security finding extraction contract', () => {
  it('exposes one tool schema, tool name, and service version', () => {
    expect(EXTRACTION_SERVICE_VERSION).toBe('5.0.0');
    expect(SUBMIT_EXTRACTION_TOOL.function.name).toBe(EXTRACTION_TOOL_NAME);
    expect(SUBMIT_EXTRACTION_TOOL.function.parameters.required).toEqual([
      'isExploitable',
      'exploitabilityReasoning',
      'usageLocations',
      'suggestedFix',
      'suggestedAction',
      'summary',
    ]);
    expect(EXTRACTION_SYSTEM_PROMPT).toContain('isExploitable');
  });

  it('constrains extraction tool parameters to the required schema', () => {
    expect(SUBMIT_EXTRACTION_TOOL.type).toBe('function');
    expect(SUBMIT_EXTRACTION_TOOL.function.parameters.type).toBe('object');

    const { properties, required } = SUBMIT_EXTRACTION_TOOL.function.parameters;
    expect(Object.keys(properties)).toEqual(required);
    expect(required).toEqual([
      'isExploitable',
      'exploitabilityReasoning',
      'usageLocations',
      'suggestedFix',
      'suggestedAction',
      'summary',
    ]);

    expect(properties.isExploitable.oneOf).toEqual([
      { type: 'boolean' },
      { type: 'string', enum: ['unknown'] },
    ]);
    expect(properties.usageLocations.type).toBe('array');
    expect(properties.usageLocations.items).toEqual({ type: 'string' });
    expect(properties.suggestedAction.type).toBe('string');
    expect(properties.suggestedAction.enum).toEqual([
      'dismiss',
      'open_pr',
      'manual_review',
      'monitor',
    ]);
    expect(properties.suggestedAction.enum).toEqual([...SANDBOX_SUGGESTED_ACTIONS]);
    expect(properties.exploitabilityReasoning.type).toBe('string');
    expect(properties.suggestedFix.type).toBe('string');
    expect(properties.summary.type).toBe('string');
  });

  it('references the canonical tool name in the prompt builder', () => {
    const prompt = buildExtractionPrompt(finding, '# Analysis');
    expect(prompt).toContain(EXTRACTION_TOOL_NAME);
    expect(prompt).toContain('**Package**: example-package (npm)');
    expect(prompt).toContain('## Raw Analysis Report\n\n# Analysis');
  });

  it('normalizes case-insensitive string booleans and unknown', () => {
    const parseValue = (isExploitable: string) =>
      parseExtractionResult(JSON.stringify({ ...validResult, isExploitable }), 'raw', 'm')
        ?.isExploitable;
    expect(parseValue('TRUE')).toBe(true);
    expect(parseValue(' False ')).toBe(false);
    expect(parseValue('UNKNOWN')).toBe('unknown');
  });

  it('rejects invalid isExploitable values without coercion', () => {
    const invalidValues: unknown[] = [
      'yes',
      'maybe',
      '',
      'invalid',
      '1',
      0,
      1,
      null,
      undefined,
      {},
      [],
    ];

    for (const isExploitable of invalidValues) {
      const parsed = ExtractionResultSchema.safeParse({ ...validResult, isExploitable });
      expect(parsed.success).toBe(false);
      const result = parseExtractionResult(
        JSON.stringify({ ...validResult, isExploitable }),
        'raw',
        'm'
      );
      expect(result).toBeNull();
    }
  });

  it('rejects payloads omitting any required field', () => {
    const requiredKeys = SUBMIT_EXTRACTION_TOOL.function.parameters.required;
    expect(requiredKeys).toEqual([
      'isExploitable',
      'exploitabilityReasoning',
      'usageLocations',
      'suggestedFix',
      'suggestedAction',
      'summary',
    ]);

    for (const key of requiredKeys) {
      const payload: Record<string, unknown> = { ...validResult };
      delete payload[key];
      expect(ExtractionResultSchema.safeParse(payload).success).toBe(false);
      expect(parseExtractionResult(JSON.stringify(payload), 'raw', 'm')).toBeNull();
    }
  });

  it('strictly rejects non-string usageLocations entries', () => {
    expect(ExtractionResultSchema.safeParse({ ...validResult, usageLocations: [42] }).success).toBe(
      false
    );
    expect(
      parseExtractionResult(JSON.stringify({ ...validResult, usageLocations: [42] }), 'raw', 'm')
    ).toBeNull();
  });

  it('returns a succeeded extraction with metadata for valid output', () => {
    const parsed = parseExtractionResult(JSON.stringify(validResult), '# Raw', 'test-model');
    expect(parsed).toMatchObject({
      ...validResult,
      extractionStatus: 'succeeded',
      rawMarkdown: '# Raw',
      modelUsed: 'test-model',
    });
    expect(parsed?.analysisAt).toEqual(expect.any(String));
  });

  it('rejects malformed JSON and invalid payloads', () => {
    expect(parseExtractionResult('not json', 'raw', 'm')).toBeNull();
    const invalidAction = JSON.stringify({ ...validResult, suggestedAction: 'other' });
    expect(parseExtractionResult(invalidAction, 'raw', 'm')).toBeNull();
  });

  it('preserves conservative fallback defaults and raw markdown', () => {
    const fallback = createFallbackExtraction('# Analysis', 'API error: 503');
    expect(fallback).toMatchObject({
      isExploitable: 'unknown',
      extractionStatus: 'failed',
      suggestedAction: 'manual_review',
      usageLocations: [],
      rawMarkdown: '# Analysis',
    });
    expect(fallback.exploitabilityReasoning).toContain('API error: 503');
    expect(fallback.analysisAt).toEqual(expect.any(String));
  });
});
