import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AWS_EC2_LAUNCH_DOCUMENT_MAX_BYTES } from '@kilocode/worker-utils/aws-ec2';
import { renderAwsLaunchDocument } from './aws-launch-document.js';
import { ProviderCreationError } from './provider.js';

const runtimePath = fileURLToPath(
  new URL('../../deploy/aws/runtime/launch-document.mjs', import.meta.url).href
);

describe('AWS launch document limit', () => {
  it('matches the standalone VM runtime limit', async () => {
    const source = await readFile(runtimePath, 'utf8');
    const match = /const MAX_DOCUMENT_BYTES = ([\d_]+);/.exec(source);
    expect(match?.[1]).toBeDefined();
    expect(Number(match?.[1]?.replaceAll('_', ''))).toBe(AWS_EC2_LAUNCH_DOCUMENT_MAX_BYTES);
  });

  it('renders a document at the byte limit and rejects one byte over', () => {
    const base = {
      startup: { command: { argv: ['start', ''] }, env: {} },
      providerRef: 'ref',
      deadlineAt: 1,
    };
    const emptyLength = new TextEncoder().encode(renderAwsLaunchDocument(base)).byteLength;
    const padding = AWS_EC2_LAUNCH_DOCUMENT_MAX_BYTES - emptyLength;
    const argv = ['start', 'x'.repeat(padding)];
    const document = renderAwsLaunchDocument({
      ...base,
      startup: { ...base.startup, command: { argv } },
    });
    expect(new TextEncoder().encode(document).byteLength).toBe(AWS_EC2_LAUNCH_DOCUMENT_MAX_BYTES);
    try {
      renderAwsLaunchDocument({
        ...base,
        startup: { ...base.startup, command: { argv: ['start', 'x'.repeat(padding + 1)] } },
      });
      expect.unreachable('expected launch document over the byte limit to be rejected');
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderCreationError);
      expect(error).toMatchObject({ code: 'invalid_configuration' });
    }
  });

  it('enforces the byte limit for multi-byte UTF-8 within the character count', () => {
    const base = {
      startup: { command: { argv: ['start', ''] }, env: {} },
      providerRef: 'ref',
      deadlineAt: 1,
    };
    const emptyLength = new TextEncoder().encode(renderAwsLaunchDocument(base)).byteLength;
    const padding = AWS_EC2_LAUNCH_DOCUMENT_MAX_BYTES - emptyLength;
    const pairs = Math.floor(padding / 2);
    const multiBytePadding = `${padding % 2 === 0 ? '' : 'a'}${'é'.repeat(pairs)}`;
    expect(new TextEncoder().encode(multiBytePadding).byteLength).toBe(padding);
    const document = renderAwsLaunchDocument({
      ...base,
      startup: { ...base.startup, command: { argv: ['start', multiBytePadding] } },
    });
    expect(new TextEncoder().encode(document).byteLength).toBe(AWS_EC2_LAUNCH_DOCUMENT_MAX_BYTES);
    expect(document.length).toBeLessThan(AWS_EC2_LAUNCH_DOCUMENT_MAX_BYTES);
    const overLimitArg = `${multiBytePadding}a`;
    expect(new TextEncoder().encode(overLimitArg).byteLength).toBe(padding + 1);
    try {
      renderAwsLaunchDocument({
        ...base,
        startup: { ...base.startup, command: { argv: ['start', overLimitArg] } },
      });
      expect.unreachable('expected multi-byte launch document over the byte limit to be rejected');
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderCreationError);
      expect(error).toMatchObject({ code: 'invalid_configuration' });
    }
  });
});
