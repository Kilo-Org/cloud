/* eslint-disable max-lines -- Comprehensive test suite covering all feature states; splitting would obscure coverage relationships. */
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  WORKFLOW_INDEX_ENTRY_COUNT,
  WORKFLOW_SEARCH_RESULT_COUNT,
  MAX_WORKFLOW_SCRIPT_LENGTH,
  MAX_WORKFLOW_NAME_LENGTH,
  MAX_WORKFLOW_DESCRIPTION_LENGTH,
  agentWorkflowBaseSchema,
  agentWorkflowSchema,
  agentWorkflowInputSchema,
  agentWorkflowMetadataSchema,
  pendingAgentWorkflowDraftSchema,
  storedAgentWorkflowsSchema,
  findMissingRequiredParams,
  formatAgentWorkflowIndex,
  formatMissingParamsError,
  formatWorkflowScope,
  hashWorkflowScript,
  isWorkflowApproved,
  matchesWorkflowScope,
  searchAgentWorkflows,
} from './agent-workflows';
import type { AgentWorkflow } from './agent-workflows';

const workflow = (
  overrides: Partial<AgentWorkflow> & Pick<AgentWorkflow, 'id' | 'name' | 'script'>
): AgentWorkflow => ({
  createdAt: 1_700_000_000_000,
  description: 'A test workflow',
  scopeOrigin: 'https://shop.example.com',
  updatedAt: 1_700_000_000_001,
  ...overrides,
});

describe('workflow schemas', () => {
  it('strips unknown fields from agentWorkflowSchema', () => {
    const result = agentWorkflowSchema.safeParse({
      createdAt: 1,
      description: 'desc',
      extraField: 'should be stripped',
      id: 'abc',
      name: 'test',
      scopeOrigin: 'https://example.com',
      script: 'return { done: true, result: 1 };',
      updatedAt: 2,
    });
    expect(result.success).toBe(true);
    /* eslint-disable jest/no-conditional-in-test, jest/no-conditional-expect -- Discriminated union narrowing with preceding runtime assertion. */
    if (result.success) {
      expect(result.data).not.toHaveProperty('extraField');
    }
    /* eslint-enable jest/no-conditional-in-test, jest/no-conditional-expect */
  });

  it('rejects names longer than MAX_WORKFLOW_NAME_LENGTH', () => {
    const result = agentWorkflowSchema.safeParse({
      createdAt: 1,
      description: 'desc',
      id: 'abc',
      name: 'a'.repeat(MAX_WORKFLOW_NAME_LENGTH + 1),
      scopeOrigin: 'https://example.com',
      script: 'return { done: true, result: 1 };',
      updatedAt: 2,
    });
    expect(result.success).toBe(false);
  });

  it('rejects scripts longer than MAX_WORKFLOW_SCRIPT_LENGTH', () => {
    const result = agentWorkflowInputSchema.safeParse({
      description: 'desc',
      name: 'test',
      scopeOrigin: 'https://example.com',
      script: 's'.repeat(MAX_WORKFLOW_SCRIPT_LENGTH + 1),
    });
    expect(result.success).toBe(false);
  });

  it('enforces shared description and name length limits across all derived schemas', () => {
    const identities = { createdAt: 1, id: 'abc', updatedAt: 2 };
    const cases: {
      build: (description: string, name: string) => unknown;
      schema: z.ZodType;
    }[] = [
      {
        build: (description: string, name: string) => ({
          description,
          name,
          scopeOrigin: 'https://example.com',
          script: 'return 1;',
        }),
        schema: agentWorkflowBaseSchema,
      },
      {
        build: (description: string, name: string) => ({
          ...identities,
          description,
          name,
          scopeOrigin: 'https://example.com',
          script: 'return 1;',
        }),
        schema: agentWorkflowSchema,
      },
      {
        build: (description: string, name: string) => ({
          ...identities,
          description,
          name,
          scopeOrigin: 'https://example.com',
        }),
        schema: agentWorkflowMetadataSchema,
      },
      {
        build: (description: string, name: string) => ({
          description,
          name,
          scopeOrigin: 'https://example.com',
          script: 'return 1;',
        }),
        schema: agentWorkflowInputSchema,
      },
      {
        build: (description: string, name: string) => ({
          createdAt: 1,
          description,
          name,
          scopeOrigin: 'https://example.com',
          script: 'return 1;',
        }),
        schema: pendingAgentWorkflowDraftSchema,
      },
    ];

    for (const testCase of cases) {
      const tooLongDescription = testCase.schema.safeParse(
        testCase.build('d'.repeat(MAX_WORKFLOW_DESCRIPTION_LENGTH + 1), 'test')
      );
      expect(tooLongDescription.success).toBe(false);
      const tooLongName = testCase.schema.safeParse(
        testCase.build('desc', 'n'.repeat(MAX_WORKFLOW_NAME_LENGTH + 1))
      );
      expect(tooLongName.success).toBe(false);
    }
  });

  it('strips script from agentWorkflowMetadataSchema output', () => {
    const result = agentWorkflowMetadataSchema.safeParse({
      createdAt: 1,
      description: 'desc',
      id: 'abc',
      name: 'test',
      scopeOrigin: 'https://example.com',
      script: 'return 1;',
      updatedAt: 2,
    });
    expect(result.success).toBe(true);
    /* eslint-disable jest/no-conditional-in-test, jest/no-conditional-expect -- Discriminated union narrowing with preceding runtime assertion. */
    if (result.success) {
      expect(result.data).not.toHaveProperty('script');
    }
    /* eslint-enable jest/no-conditional-in-test, jest/no-conditional-expect */
  });

  it('accepts null draft pathPrefix and startUrl while keeping omitted keys absent', () => {
    const withNulls = pendingAgentWorkflowDraftSchema.safeParse({
      createdAt: 1,
      description: 'desc',
      name: 'test',
      pathPrefix: null,
      scopeOrigin: 'https://example.com',
      script: 'return 1;',
      startUrl: null,
    });
    expect(withNulls.success).toBe(true);
    const omitted = pendingAgentWorkflowDraftSchema.safeParse({
      createdAt: 1,
      description: 'desc',
      name: 'test',
      scopeOrigin: 'https://example.com',
      script: 'return 1;',
    });
    expect(omitted.success).toBe(true);
    /* eslint-disable jest/no-conditional-in-test, jest/no-conditional-expect -- Discriminated union narrowing with preceding runtime assertion. */
    if (withNulls.success) {
      expect(withNulls.data.pathPrefix).toBeNull();
      expect(withNulls.data.startUrl).toBeNull();
    }
    if (omitted.success) {
      expect(Object.hasOwn(omitted.data, 'pathPrefix')).toBe(false);
      expect(Object.hasOwn(omitted.data, 'startUrl')).toBe(false);
    }
    /* eslint-enable jest/no-conditional-in-test, jest/no-conditional-expect */
  });

  it('storedAgentWorkflowsSchema accepts unknown array entries', () => {
    const result = storedAgentWorkflowsSchema.safeParse([{ id: 'x' }, 42, null]);
    expect(result.success).toBe(true);
  });
});

describe('hashWorkflowScript function', () => {
  it('returns a stable SHA-256 hex digest', async () => {
    const hash = await hashWorkflowScript('console.log(1);');
    expect(hash).toHaveLength(64);
    expect(hash).toMatch(/^[a-f0-9]+$/);
  });

  it('returns the same hash for the same script', async () => {
    const hash1 = await hashWorkflowScript('return 1;');
    const hash2 = await hashWorkflowScript('return 1;');
    expect(hash1).toBe(hash2);
  });

  it('returns different hashes for different scripts', async () => {
    const hash1 = await hashWorkflowScript('return 1;');
    const hash2 = await hashWorkflowScript('return 2;');
    expect(hash1).not.toBe(hash2);
  });
});

describe('matchesWorkflowScope function', () => {
  const base = { scopeOrigin: 'https://shop.example.com' };

  it('returns false for a URL parse error', () => {
    expect(matchesWorkflowScope(base, 'not-a-url')).toBe(false);
  });

  it('rejects origin mismatch', () => {
    expect(matchesWorkflowScope(base, 'https://other.example.com/page')).toBe(false);
  });

  it('rejects http when origin is https', () => {
    expect(matchesWorkflowScope(base, 'http://shop.example.com/page')).toBe(false);
  });

  it('rejects port mismatch', () => {
    expect(matchesWorkflowScope(base, 'https://shop.example.com:8080/page')).toBe(false);
  });

  it('matches origin letter case', () => {
    const uppercaseOrigin = { scopeOrigin: 'https://SHOP.EXAMPLE.COM' };
    expect(matchesWorkflowScope(uppercaseOrigin, 'https://shop.example.com/page')).toBe(true);
    expect(matchesWorkflowScope(uppercaseOrigin, 'https://other.example.com/page')).toBe(false);
  });

  it('matches normalized origin forms', () => {
    const defaultPortOrigin = { scopeOrigin: 'https://shop.example.com:443' };
    expect(matchesWorkflowScope(defaultPortOrigin, 'https://shop.example.com/page')).toBe(true);
    expect(matchesWorkflowScope(defaultPortOrigin, 'http://shop.example.com/page')).toBe(false);
    const uppercaseSchemeOrigin = { scopeOrigin: 'HTTPS://shop.example.com' };
    expect(matchesWorkflowScope(uppercaseSchemeOrigin, 'https://shop.example.com/page')).toBe(true);
    const pathOrigin = { scopeOrigin: 'https://shop.example.com/products' };
    expect(matchesWorkflowScope(pathOrigin, 'https://shop.example.com/products/page')).toBe(false);
  });

  it('accepts exact origin match with any path', () => {
    expect(matchesWorkflowScope(base, 'https://shop.example.com/any/path')).toBe(true);
    expect(matchesWorkflowScope(base, 'https://shop.example.com/')).toBe(true);
    expect(matchesWorkflowScope(base, 'https://shop.example.com')).toBe(true);
  });

  it('rejects pathPrefix mismatch', () => {
    const withPrefix = { ...base, pathPrefix: '/products' };
    expect(matchesWorkflowScope(withPrefix, 'https://shop.example.com/about')).toBe(false);
  });

  it('accepts pathPrefix match', () => {
    const withPrefix = { ...base, pathPrefix: '/products' };
    expect(matchesWorkflowScope(withPrefix, 'https://shop.example.com/products/123')).toBe(true);
    expect(matchesWorkflowScope(withPrefix, 'https://shop.example.com/products')).toBe(true);
  });

  it('uses plain startsWith — /wish matches /wishlist', () => {
    const withPrefix = { ...base, pathPrefix: '/wish' };
    expect(matchesWorkflowScope(withPrefix, 'https://shop.example.com/wishlist')).toBe(true);
  });

  it('handles trailing-slash prefixes', () => {
    const withPrefix = { ...base, pathPrefix: '/checkout/' };
    expect(matchesWorkflowScope(withPrefix, 'https://shop.example.com/checkout/shipping')).toBe(
      true
    );
    expect(matchesWorkflowScope(withPrefix, 'https://shop.example.com/checkout')).toBe(false);
  });

  it('rejects encoded path variants outside pathPrefix', () => {
    const withPrefix = { ...base, pathPrefix: '/products' };
    const rejectedUrls = [
      'https://shop.example.com/products/%2e%2e/admin',
      'https://shop.example.com/products/%2E%2E/admin',
      'https://shop.example.com/products/.%2e/admin',
      'https://shop.example.com/products/%2e./admin',
      'https://shop.example.com/products/..%2fadmin',
      'https://shop.example.com/products/%2e%2e%2fadmin',
      'https://shop.example.com/products/%2e%2e%5cadmin',
      'https://shop.example.com/products/%252e%252e%252fadmin',
      'https://shop.example.com/products//%2e%2e/admin',
      'https://shop.example.com/products/..;/admin',
      'https://shop.example.com/products/%2e%2e%3b/admin',
      'https://shop.example.com/admin/%2e%2e/products',
      'https://shop.example.com/admin/../products/foo',
      'https://shop.example.com\\other/products/foo',
      'https://shop.example.com/products/..\t/admin',
      'https://shop.example.com/products/%2e%2e%00/admin',
      'https://shop.example.com/products/%2e%2e%09/admin',
      'https://shop.example.com/products/..%00/admin',
      'https://shop.example.com/products/..%20/admin',
      'https://shop.example.com/products/..%c2%a0/admin',
      'https://shop.example.com/products/..%e2%80%8b/admin',
      'https://shop.example.com/products/%2e%2e%e3%80%80/admin',
      'https://shop.example.com/products/%ef%bc%8e%ef%bc%8e/admin',
      'https://shop.example.com/products%ef%bc%8f..%ef%bc%8fadmin',
      'https://shop.example.com/products/%ef%bc%85%ef%bc%92%ef%bd%85%ef%bc%85%ef%bc%92%ef%bd%85%ef%bc%8fadmin',
      'https://shop.example.com/products/%e3%80%82%e3%80%82/admin',
      'https://shop.example.com/products/%ef%bd%a1%ef%bd%a1/admin',
      'https://shop.example.com/products%e2%88%95..%e2%88%95admin',
      'https://shop.example.com/products%e2%88%96..%e2%88%96admin',
      'https://shop.example.com/products%e2%81%84..%e2%81%84admin',
      'https://shop.example.com/products%e2%95%b1..%e2%95%b1admin',
      'https://shop.example.com/products%e2%95%b2..%e2%95%b2admin',
      'https://shop.example.com/products%e2%9f%8b..%e2%9f%8badmin',
      'https://shop.example.com/products%e2%9f%8d..%e2%9f%8dadmin',
      'https://shop.example.com/products%e2%a7%b5..%e2%a7%b5admin',
      'https://shop.example.com/products%e2%a7%b6..%e2%a7%b6admin',
      'https://shop.example.com/products%e2%a7%b7..%e2%a7%b7admin',
      'https://shop.example.com/products%e2%a7%b8..%e2%a7%b8admin',
      'https://shop.example.com/products%e2%a7%b9..%e2%a7%b9admin',
      'https://shop.example.com/products%e2%ab%bb..%e2%ab%bbadmin',
      'https://shop.example.com/products%e2%ab%bd..%e2%ab%bdadmin',
      'https://shop.example.com/products%e2%b9%8a..%e2%b9%8aadmin',
      'https://shop.example.com/products%f0%9f%99%bc..%f0%9f%99%bcadmin',
      'https://shop.example.com/products%f0%9f%99%bd..%f0%9f%99%bdadmin',
      'https://shop.example.com/products/%2e%2e%3f/admin',
      'https://shop.example.com/products/%2e%2e%23/admin',
      'https://shop.example.com/products/.%ef%b8%8f./admin',
      'https://shop.example.com/products/.%cd%8f./admin',
      'https://shop.example.com/products/.%d8%80./admin',
      'https://shop.example.com/products/.%db%9d./admin',
      'https://shop.example.com/products/.%cc%81./admin',
      'https://shop.example.com/products/.%cc%b8./admin',
      'https://shop.example.com/products/%d8%80%252e%252e/admin',
      'https://shop.example.com/products/%00/%252e%252e/admin',
      'https://shop.example.com/products/%20/%252e%252e/admin',
      'https://shop.example.com/products/%ef%b8%8f/%252e%252e/admin',
      'https://shop.example.com/products/%e2%80%8b/%252e%252e/admin',
      'https://shop.example.com/products/ .. /admin',
      'https://shop.example.com/products/discount-50%25/%252e%252e/%252e%252e/admin',
    ];
    for (const url of rejectedUrls) {
      expect(matchesWorkflowScope(withPrefix, url)).toBe(false);
    }
  });

  it('rejects normalization-revealed encoded path variants outside the prefix', () => {
    const withPrefix = { ...base, pathPrefix: '/products' };
    const rejectedUrls = [
      'https://shop.example.com/products/\uFF052e\uFF052e/admin',
      'https://shop.example.com/products/%EF%BC%852e%EF%BC%852e/admin',
      'https://shop.example.com/products/%EF%BC%85%32%65%EF%BC%85%32%65%2Fadmin',
      'https://shop.example.com/products/%25%32%65%25%32%65%2Fadmin',
    ];
    for (const url of rejectedUrls) {
      expect(matchesWorkflowScope(withPrefix, url)).toBe(false);
    }
  });

  it('rejects parent segments following deferred empty or dot segments', () => {
    const withPrefix = { ...base, pathPrefix: '/products' };
    const rejectedUrls = [
      'https://shop.example.com/products/%2500/../admin',
      'https://shop.example.com/products/%252520/../admin',
      'https://shop.example.com/products/%25ef%25b8%258f/../admin',
      'https://shop.example.com/products/%EF%BC%85%32%65%2f..',
    ];
    for (const url of rejectedUrls) {
      expect(matchesWorkflowScope(withPrefix, url)).toBe(false);
    }
  });

  it('rejects deferred separator and ignored character variants outside the prefix', () => {
    const withPrefix = { ...base, pathPrefix: '/products' };
    const rejectedUrls = [
      'https://shop.example.com/products/%E1%A0%86/../admin',
      'https://shop.example.com/products/.\u1806./admin',
      'https://shop.example.com/products%E2%91%8A..%E2%91%8Aadmin',
      'https://shop.example.com/products%E2%8D%81..%E2%8D%81admin',
      'https://shop.example.com/products%C3%B7..%C3%B7admin',
      'https://shop.example.com/products%F0%9F%84%8D..%F0%9F%84%8Dadmin',
      'https://shop.example.com/products/..%F3%A0%80%AFadmin',
      'https://shop.example.com/products/..%F3%A0%81%9Cadmin',
    ];
    for (const url of rejectedUrls) {
      expect(matchesWorkflowScope(withPrefix, url)).toBe(false);
    }
    expect(
      matchesWorkflowScope(withPrefix, 'https://shop.example.com/products/%E1%A0%86/page')
    ).toBe(true);
  });

  it('converges on stable literal percent paths without skipping prefix decoding', () => {
    const literalPercentPrefix = { ...base, pathPrefix: '/discount-50%25' };
    expect(
      matchesWorkflowScope(literalPercentPrefix, 'https://shop.example.com/discount-50%25/page')
    ).toBe(true);
    expect(
      matchesWorkflowScope(literalPercentPrefix, 'https://shop.example.com/discount-50/page')
    ).toBe(false);

    const encodedSlashPrefix = { ...base, pathPrefix: '/a%2Fb' };
    expect(matchesWorkflowScope(encodedSlashPrefix, 'https://shop.example.com/a%2Fb/page')).toBe(
      true
    );
    expect(matchesWorkflowScope(encodedSlashPrefix, 'https://shop.example.com/a/b/page')).toBe(
      false
    );
  });

  it('returns false for malformed or non-converging percent-encoding', () => {
    const withPrefix = { ...base, pathPrefix: '/products' };
    expect(matchesWorkflowScope(withPrefix, 'https://shop.example.com/products/%ZZ')).toBe(false);
    expect(matchesWorkflowScope(withPrefix, 'https://shop.example.com/products/%c0%af')).toBe(
      false
    );
    const deeplyEncoded = `${'%2525252525252e'.repeat(2)}%2525252525252fadmin`;
    expect(
      matchesWorkflowScope(withPrefix, `https://shop.example.com/products/${deeplyEncoded}`)
    ).toBe(false);
  });

  it('accepts valid percent-encoded in-scope paths', () => {
    const withPrefix = { ...base, pathPrefix: '/products' };
    expect(matchesWorkflowScope(withPrefix, 'https://shop.example.com/products/caf%C3%A9')).toBe(
      true
    );
    expect(
      matchesWorkflowScope(withPrefix, 'https://shop.example.com/products/discount-50%25')
    ).toBe(true);
  });

  it('accepts percent-encoded pathPrefix values', () => {
    const spacesPrefix = { ...base, pathPrefix: '/a%20b' };
    expect(matchesWorkflowScope(spacesPrefix, 'https://shop.example.com/a%20b/start')).toBe(true);
    expect(matchesWorkflowScope(spacesPrefix, 'https://shop.example.com/a%20b')).toBe(true);
    expect(matchesWorkflowScope(spacesPrefix, 'https://shop.example.com/ab/start')).toBe(false);

    const unicodePrefix = { ...base, pathPrefix: '/products/caf%C3%A9' };
    expect(
      matchesWorkflowScope(unicodePrefix, 'https://shop.example.com/products/caf%C3%A9/menu')
    ).toBe(true);
    expect(matchesWorkflowScope(unicodePrefix, 'https://shop.example.com/products/cafe')).toBe(
      false
    );
  });

  it('accepts literal space pathPrefix values', () => {
    const literalSpacesPrefix = { ...base, pathPrefix: '/a b' };
    expect(matchesWorkflowScope(literalSpacesPrefix, 'https://shop.example.com/a%20b/start')).toBe(
      true
    );
    expect(matchesWorkflowScope(literalSpacesPrefix, 'https://shop.example.com/a b/start')).toBe(
      true
    );
    expect(matchesWorkflowScope(literalSpacesPrefix, 'https://shop.example.com/ab/start')).toBe(
      false
    );
  });

  it('accepts literal unicode pathPrefix values', () => {
    const literalUnicodePrefix = { ...base, pathPrefix: '/products/café' };
    expect(
      matchesWorkflowScope(literalUnicodePrefix, 'https://shop.example.com/products/caf%C3%A9')
    ).toBe(true);
    expect(
      matchesWorkflowScope(literalUnicodePrefix, 'https://shop.example.com/products/café/menu')
    ).toBe(true);
    expect(
      matchesWorkflowScope(literalUnicodePrefix, 'https://shop.example.com/products/cafe')
    ).toBe(false);
  });

  it('accepts multi-encoded pathPrefix values at matching encoding depth', () => {
    const doubleEncodedPrefix = { ...base, pathPrefix: '/a%2520b' };
    expect(
      matchesWorkflowScope(doubleEncodedPrefix, 'https://shop.example.com/a%2520b/start')
    ).toBe(true);
    expect(matchesWorkflowScope(doubleEncodedPrefix, 'https://shop.example.com/a%2520b')).toBe(
      true
    );
    expect(matchesWorkflowScope(doubleEncodedPrefix, 'https://shop.example.com/a%20b/start')).toBe(
      false
    );
  });

  it('normalizes percent-escape hex case when matching pathPrefix values', () => {
    const lowercasePrefix = { ...base, pathPrefix: '/products/caf%c3%a9' };
    expect(
      matchesWorkflowScope(lowercasePrefix, 'https://shop.example.com/products/caf%C3%A9/menu')
    ).toBe(true);
    const uppercasePrefix = { ...base, pathPrefix: '/products/caf%C3%A9' };
    expect(
      matchesWorkflowScope(uppercasePrefix, 'https://shop.example.com/products/caf%c3%a9/menu')
    ).toBe(true);
  });

  it('rejects malformed pathPrefix values', () => {
    const malformedPrefix = { ...base, pathPrefix: '/products/%ZZ' };
    expect(matchesWorkflowScope(malformedPrefix, 'https://shop.example.com/products/%ZZ')).toBe(
      false
    );
    expect(matchesWorkflowScope(malformedPrefix, 'https://shop.example.com/products/page')).toBe(
      false
    );
    const trailingPercentPrefix = { ...base, pathPrefix: '/discount-50%' };
    expect(
      matchesWorkflowScope(trailingPercentPrefix, 'https://shop.example.com/discount-50%25/page')
    ).toBe(false);
    const relativePrefix = { ...base, pathPrefix: 'products' };
    expect(matchesWorkflowScope(relativePrefix, 'https://shop.example.com/products/page')).toBe(
      false
    );
  });

  it('matches literal and encoded segments in the same pathPrefix', () => {
    const mixedPrefix = { ...base, pathPrefix: '/café/a%20b' };
    expect(
      matchesWorkflowScope(mixedPrefix, 'https://shop.example.com/caf%C3%A9/a%20b/start')
    ).toBe(true);
    expect(matchesWorkflowScope(mixedPrefix, 'https://shop.example.com/caf%C3%A9/a b/start')).toBe(
      true
    );
    expect(matchesWorkflowScope(mixedPrefix, 'https://shop.example.com/caf%C3%A9/ab/start')).toBe(
      false
    );
  });

  it('normalizes dot segments in pathPrefix values', () => {
    const parentPrefix = { ...base, pathPrefix: '/products/../catalog' };
    expect(matchesWorkflowScope(parentPrefix, 'https://shop.example.com/catalog/items')).toBe(true);
    expect(matchesWorkflowScope(parentPrefix, 'https://shop.example.com/products/items')).toBe(
      false
    );

    const currentPrefix = { ...base, pathPrefix: '/products/./catalog' };
    expect(
      matchesWorkflowScope(currentPrefix, 'https://shop.example.com/products/catalog/items')
    ).toBe(true);

    const trailingSlashPrefix = { ...base, pathPrefix: '/a/' };
    expect(matchesWorkflowScope(trailingSlashPrefix, 'https://shop.example.com/a/b/..')).toBe(true);
  });

  it('normalizes repeated separators in pathPrefix values', () => {
    const repeatedSlashPrefix = { ...base, pathPrefix: '/products//v1' };
    expect(
      matchesWorkflowScope(repeatedSlashPrefix, 'https://shop.example.com/products/v1/items')
    ).toBe(true);
    expect(
      matchesWorkflowScope(repeatedSlashPrefix, 'https://shop.example.com/products/v2/items')
    ).toBe(false);
    expect(
      matchesWorkflowScope(
        { ...base, pathPrefix: '/products/v1' },
        'https://shop.example.com/products//v1/items'
      )
    ).toBe(true);
  });

  it('normalizes compatibility forms in pathPrefix values', () => {
    const compatibilityPrefix = { ...base, pathPrefix: '/ｐｒｏｄｕｃｔｓ' };
    expect(
      matchesWorkflowScope(compatibilityPrefix, 'https://shop.example.com/products/items')
    ).toBe(true);
    const dotPrefix = { ...base, pathPrefix: '/products/．．/catalog' };
    expect(matchesWorkflowScope(dotPrefix, 'https://shop.example.com/catalog/items')).toBe(true);
  });

  it('accepts encoded percent literals and nested encodings in pathPrefix values', () => {
    const percentPrefix = { ...base, pathPrefix: '/discount-50%25' };
    expect(
      matchesWorkflowScope(percentPrefix, 'https://shop.example.com/discount-50%25/page')
    ).toBe(true);
    expect(matchesWorkflowScope(percentPrefix, 'https://shop.example.com/discount-50/page')).toBe(
      false
    );

    const nestedPrefix = { ...base, pathPrefix: '/a%25252520b' };
    expect(matchesWorkflowScope(nestedPrefix, 'https://shop.example.com/a%25252520b/start')).toBe(
      true
    );

    const tooDeepPrefix = { ...base, pathPrefix: '/a%2525252520b' };
    expect(
      matchesWorkflowScope(tooDeepPrefix, 'https://shop.example.com/a%2525252520b/start')
    ).toBe(false);
  });

  it('matches URL pathnames after separator and control-character normalization', () => {
    const withPrefix = { ...base, pathPrefix: '/products' };
    expect(matchesWorkflowScope(withPrefix, 'https://shop.example.com\\products/foo')).toBe(true);
    expect(matchesWorkflowScope(withPrefix, 'https://shop.example.com/pro\tducts/foo')).toBe(true);
  });
});

describe('searchAgentWorkflows function', () => {
  const baseWorkflow = workflow;

  const workflows: AgentWorkflow[] = [
    baseWorkflow({
      createdAt: 30,
      description: 'Price tracker',
      id: 'a',
      name: 'Price Tracker',
      scopeOrigin: 'https://shop.example.com',
      script: 'return 1;',
      updatedAt: 30,
    }),
    baseWorkflow({
      createdAt: 20,
      description: 'Cart filler',
      id: 'b',
      name: 'Cart Filler',
      pathPrefix: '/cart',
      scopeOrigin: 'https://shop.example.com',
      script: 'return 2;',
      updatedAt: 20,
    }),
    baseWorkflow({
      createdAt: 10,
      description: 'Other site',
      id: 'c',
      name: 'Other',
      scopeOrigin: 'https://other.example.com',
      script: 'return 3;',
      updatedAt: 10,
    }),
  ];

  it('filters by scope and sorts by updatedAt desc', () => {
    const results = searchAgentWorkflows(workflows, 'https://shop.example.com/any');
    expect(results.map(wf => wf.id)).toStrictEqual(['a']);
  });

  it('filters by scope with pathPrefix match', () => {
    const results = searchAgentWorkflows(workflows, 'https://shop.example.com/cart/checkout');
    expect(results.map(wf => wf.id)).toStrictEqual(['a', 'b']);
  });

  it('filters by query with case-insensitive substring match', () => {
    const results = searchAgentWorkflows(workflows, 'https://shop.example.com/any', 'price');
    expect(results.map(wf => wf.id)).toStrictEqual(['a']);
  });

  it('filters by query on description and scopeOrigin', () => {
    const results = searchAgentWorkflows(
      workflows,
      'https://shop.example.com/cart/checkout',
      'Cart'
    );
    expect(results.map(wf => wf.id)).toStrictEqual(['b']);
  });

  it('returns all in-scope for an empty query', () => {
    const results = searchAgentWorkflows(workflows, 'https://shop.example.com/cart/checkout', '');
    expect(results.map(wf => wf.id)).toStrictEqual(['a', 'b']);
  });

  it('caps results at WORKFLOW_SEARCH_RESULT_COUNT', () => {
    const many = Array.from({ length: WORKFLOW_SEARCH_RESULT_COUNT + 5 }, (_unused, idx) =>
      baseWorkflow({
        createdAt: idx,
        id: `m-${idx}`,
        name: `Match ${idx}`,
        scopeOrigin: 'https://shop.example.com',
        script: `return ${idx};`,
        updatedAt: idx,
      })
    );
    const results = searchAgentWorkflows(many, 'https://shop.example.com/any');
    expect(results).toHaveLength(WORKFLOW_SEARCH_RESULT_COUNT);
    expect(results[0]?.id).toBe(`m-${WORKFLOW_SEARCH_RESULT_COUNT + 4}`);
  });
});

describe('formatAgentWorkflowIndex function', () => {
  it('returns undefined when no workflow matches the scope', () => {
    expect(
      formatAgentWorkflowIndex(
        [
          workflow({
            id: 'a',
            name: 'Test',
            scopeOrigin: 'https://other.example.com',
            script: '1',
          }),
        ],
        'https://shop.example.com'
      )
    ).toBeUndefined();
  });

  it('formats entries with escaped text, scope, and correct tag', () => {
    const index = formatAgentWorkflowIndex(
      [
        workflow({
          createdAt: 1,
          description: 'Older',
          id: 'old',
          name: 'Old',
          scopeOrigin: 'https://shop.example.com',
          script: '1',
          updatedAt: 1,
        }),
        workflow({
          createdAt: 2,
          description: 'New with <tag> & more',
          id: 'new',
          name: 'New',
          pathPrefix: '/products',
          scopeOrigin: 'https://shop.example.com',
          script: '2',
          updatedAt: 2,
        }),
      ],
      'https://shop.example.com/products/any'
    );

    expect(index).toBe(
      [
        '<workflows count="2">',
        '- [new] New — New with &lt;tag&gt; &amp; more (https://shop.example.com/products)',
        '- [old] Old — Older (https://shop.example.com)',
        '</workflows>',
      ].join('\n')
    );
  });

  it('sorts by updatedAt descending', () => {
    const index = formatAgentWorkflowIndex(
      [
        workflow({
          id: 'first',
          name: 'First',
          scopeOrigin: 'https://shop.example.com',
          script: '1',
          updatedAt: 10,
        }),
        workflow({
          id: 'third',
          name: 'Third',
          scopeOrigin: 'https://shop.example.com',
          script: '3',
          updatedAt: 30,
        }),
        workflow({
          id: 'second',
          name: 'Second',
          scopeOrigin: 'https://shop.example.com',
          script: '2',
          updatedAt: 20,
        }),
      ],
      'https://shop.example.com/any'
    );

    expect(index).toBeDefined();
    // eslint-disable-next-line jest/no-conditional-in-test -- Type guard after expect assertion, not a test conditional.
    if (typeof index !== 'string') {
      throw new TypeError('Expected string index');
    }
    const lines = index.split('\n');
    const entryLines = lines.filter(line => line.startsWith('- ['));
    expect(entryLines[0]).toContain('[third]');
    expect(entryLines[1]).toContain('[second]');
    expect(entryLines[2]).toContain('[first]');
  });

  it('caps listed entries and includes remaining count', () => {
    const many = Array.from({ length: WORKFLOW_INDEX_ENTRY_COUNT + 7 }, (_unused, idx) =>
      workflow({
        createdAt: idx,
        id: `id-${idx}`,
        name: `Name ${idx}`,
        scopeOrigin: 'https://shop.example.com',
        script: `${idx}`,
        updatedAt: idx,
      })
    );
    const index = formatAgentWorkflowIndex(many, 'https://shop.example.com/any');
    expect(index).toContain(`count="${WORKFLOW_INDEX_ENTRY_COUNT + 7}"`);
    expect(index).toContain('(7 more workflows — use search_workflows to find them.)');
    // eslint-disable-next-line jest/no-conditional-in-test -- Type guard after expect assertion, not a test conditional.
    if (typeof index !== 'string') {
      throw new TypeError('Expected string index');
    }
    const entries = index.split('\n').filter(line => line.startsWith('- ['));
    expect(entries).toHaveLength(WORKFLOW_INDEX_ENTRY_COUNT);
  });

  it('caps listed entries with correct item boundaries', () => {
    const many = Array.from({ length: WORKFLOW_INDEX_ENTRY_COUNT + 7 }, (_unused, idx) =>
      workflow({
        createdAt: idx,
        id: `id-${idx}`,
        name: `Name ${idx}`,
        scopeOrigin: 'https://shop.example.com',
        script: `${idx}`,
        updatedAt: idx,
      })
    );
    const index = formatAgentWorkflowIndex(many, 'https://shop.example.com/any');
    expect(index).toContain('- [id-26]');
    expect(index).not.toContain('- [id-0]');
  });

  it('sanitizes special characters in name and description', () => {
    const index = formatAgentWorkflowIndex(
      [
        workflow({
          description: '"double" & \'single\'',
          id: 'unsafe',
          name: '<script>alert(1)</script>',
          scopeOrigin: 'https://shop.example.com',
          script: '1',
          updatedAt: 1,
        }),
      ],
      'https://shop.example.com/any'
    );
    expect(index).toContain('&lt;script&gt;');
    expect(index).toContain('&amp;');
  });
});

describe('isWorkflowApproved function', () => {
  it('returns false when approvedScriptHash is undefined', async () => {
    const result = await isWorkflowApproved({
      approvedScriptHash: undefined,
      script: 'return 1;',
    });
    expect(result).toBe(false);
  });

  it('returns false when the hash differs from the stored one', async () => {
    const result = await isWorkflowApproved({
      approvedScriptHash: 'deadbeef',
      script: 'return 1;',
    });
    expect(result).toBe(false);
  });

  it('returns true when the hash matches', async () => {
    const script = 'return 42;';
    const hash = await hashWorkflowScript(script);
    const result = await isWorkflowApproved({
      approvedScriptHash: hash,
      script,
    });
    expect(result).toBe(true);
  });
});

describe('workflow params in the index and error formatting', () => {
  it('appends declared input names to index entries', () => {
    const index = formatAgentWorkflowIndex(
      [
        workflow({
          description: 'Search flights',
          id: 'fl',
          name: 'Flights',
          params: [
            { description: 'City', name: 'destination', required: true },
            { description: 'Date', name: 'date' },
          ],
          scopeOrigin: 'https://shop.example.com',
          script: '1',
        }),
      ],
      'https://shop.example.com'
    );

    expect(index).toContain('(inputs: destination, date)');
  });

  it('finds missing required params and formats an actionable error', () => {
    const params = [
      {
        description: 'City or airport to fly to',
        example: 'SFO',
        name: 'destination',
        required: true,
      },
      { description: 'Cabin class', name: 'cabin' },
    ];

    const emptyInput: Record<string, unknown> | undefined = undefined;

    expect({
      // eslint-disable-next-line typescript-eslint/no-non-null-assertion -- Fixture index is static.
      formatted: formatMissingParamsError([params[0]!]),
      missingForEmptyInput: findMissingRequiredParams({ params }, emptyInput),
      missingForProvided: findMissingRequiredParams({ params }, { destination: 'SFO' }),
      missingWithoutParams: findMissingRequiredParams({}, emptyInput),
    }).toStrictEqual({
      formatted:
        'Missing required input: "destination" — City or airport to fly to (e.g. "SFO"). Call run_workflow again with input: {"destination":"SFO"}.',
      missingForEmptyInput: [params[0]],
      missingForProvided: [],
      missingWithoutParams: [],
    });
  });
});

describe('cross-site workflow search', () => {
  const flights = workflow({
    description: 'Search Google Flights for one-way flights',
    id: 'flights',
    name: 'Google Flights Search',
    scopeOrigin: 'https://www.google.com',
    script: '1',
    updatedAt: 200,
  });
  const local = workflow({
    description: 'Reads the cart search results',
    id: 'cart',
    name: 'Cart reader',
    scopeOrigin: 'https://shop.example.com',
    script: '1',
    updatedAt: 100,
  });

  it('finds workflows on other sites when a query is given', () => {
    const results = searchAgentWorkflows(
      [flights, local],
      'https://shop.example.com/page',
      'flights'
    );
    expect(results.map(entry => entry.id)).toStrictEqual(['flights']);
  });

  it('ranks in-scope matches before out-of-scope matches', () => {
    const results = searchAgentWorkflows(
      [flights, local],
      'https://shop.example.com/page',
      'search'
    );
    expect(results.map(entry => entry.id)).toStrictEqual(['cart', 'flights']);
  });

  it('still lists only in-scope workflows without a query', () => {
    const results = searchAgentWorkflows([flights, local], 'https://shop.example.com/page');
    expect(results.map(entry => entry.id)).toStrictEqual(['cart']);
  });
});

describe('workflow scope formatting', () => {
  it('joins the scope origin and path prefix', () => {
    expect(
      formatWorkflowScope({ pathPrefix: '/admin', scopeOrigin: 'https://shop.example.com' })
    ).toBe('https://shop.example.com/admin');
  });

  it('omits absent, empty, or null path prefixes', () => {
    expect(formatWorkflowScope({ scopeOrigin: 'https://shop.example.com' })).toBe(
      'https://shop.example.com'
    );
    expect(formatWorkflowScope({ pathPrefix: '', scopeOrigin: 'https://shop.example.com' })).toBe(
      'https://shop.example.com'
    );
    expect(formatWorkflowScope({ pathPrefix: null, scopeOrigin: 'https://shop.example.com' })).toBe(
      'https://shop.example.com'
    );
  });
});
