// Pins the generator's escaping contract and drift check so regenerated
// TypeScript and Swift vectors stay valid literals for arbitrary model input.
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  generateSwiftSource,
  generateSwiftVectorsSource,
  generateTypeScriptSource,
  readRequestIdentityContract,
} from './generate-request-identity-contract.mjs';

const scriptPath = join(
  dirname(fileURLToPath(import.meta.url)),
  'generate-request-identity-contract.mjs'
);

const trickyText = 'quote\' " slash\\\b\f\n\r\t\v\u0000\u001f\u007f\u2028\u2029 café 😀 中文';

function contractWithTrickyVector() {
  const contract = readRequestIdentityContract();
  return {
    ...contract,
    vectors: [
      {
        name: trickyText,
        request: {
          system: trickyText,
          tools: [
            {
              name: trickyText,
              description: trickyText,
              parameters: trickyText,
            },
          ],
          messages: [
            {
              role: 'user',
              text: trickyText,
              images: [{ media: trickyText, data: trickyText }],
              calls: [],
              callId: '',
              name: '',
            },
            {
              role: 'toolCalls',
              text: '',
              images: [],
              calls: [
                {
                  id: trickyText,
                  name: trickyText,
                  arguments: trickyText,
                },
              ],
              callId: '',
              name: '',
            },
            {
              role: 'toolOutput',
              text: trickyText,
              images: [],
              calls: [],
              callId: trickyText,
              name: trickyText,
            },
          ],
        },
        digest: '0'.repeat(contract.hash.wordHexWidth * 2),
      },
    ],
  };
}

describe('generate-request-identity-contract', () => {
  it('escapes TypeScript single-quoted literals and preserves Unicode', () => {
    const source = generateTypeScriptSource(contractWithTrickyVector());

    expect(source).toContain('quote\\\' "');
    expect(source).toContain('slash\\\\\\b\\f\\n\\r\\t\\v');
    expect(source).toContain('\\u0000');
    expect(source).toContain('\\u001f');
    expect(source).toContain('\\u007f');
    expect(source).toContain('\\u2028');
    expect(source).toContain('\\u2029');
    expect(source).toContain('café 😀 中文');
    expect(source).not.toContain(trickyText);
    expect(source).toContain('export const REQUEST_IDENTITY_VECTORS = [');
  });

  it('escapes Swift double-quoted literals and preserves Unicode', () => {
    const contract = contractWithTrickyVector();
    const declarations = generateSwiftSource(contract);
    const vectors = generateSwiftVectorsSource(contract);

    expect(declarations).toContain('static let offset: UInt32 = 2166136261');
    expect(vectors).toContain('quote\' \\"');
    expect(vectors).toContain('slash\\\\\\u{8}\\u{c}\\n\\r\\t\\u{b}\\0');
    expect(vectors).toContain('\\u{1f}');
    expect(vectors).toContain('\\u{7f}');
    expect(vectors).toContain('\\u{2028}');
    expect(vectors).toContain('\\u{2029}');
    expect(vectors).toContain('café 😀 中文');
    expect(vectors).not.toContain(trickyText);
  });

  it('keeps the committed contract outputs in sync and runs as a CLI', () => {
    const result = spawnSync(process.execPath, [scriptPath, '--check'], {
      encoding: 'utf8',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('in sync with request-identity-contract.json');
  });
});
