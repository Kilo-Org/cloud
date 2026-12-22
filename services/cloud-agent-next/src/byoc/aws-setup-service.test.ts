import { describe, expect, it } from 'vitest';
import { createAwsSetupService } from './aws-setup-service.js';

const body = '{"AWSTemplateFormatVersion":"2010-09-09"}';
async function sha256(text: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}
async function published(response: () => Response, sha?: string) {
  const requests: Request[] = [];
  const service = createAwsSetupService(
    {},
    {
      fetch: async request => {
        requests.push(request);
        return response();
      },
    }
  );
  const template = {
    bucket: 'kilo-release-example',
    key: 'templates/abc/template.ec2.json',
    sha256: sha ?? (await sha256(body)),
  };
  return { requests, result: service.publishedTemplate(template, AbortSignal.timeout(5_000)) };
}

describe('publishedTemplate', () => {
  it('reads the public template without credentials and returns a permanent link', async () => {
    const { requests, result } = await published(() => new Response(body));
    await expect(result).resolves.toBe(
      'https://kilo-release-example.s3.us-east-1.amazonaws.com/templates/abc/template.ec2.json'
    );
    expect(requests).toHaveLength(1);
    expect(requests[0].headers.has('authorization')).toBe(false);
  });

  it('fails setup when the template is private', async () => {
    const { requests, result } = await published(() => new Response('denied', { status: 403 }));
    await expect(result).rejects.toMatchObject({ code: 'byoc_aws_setup_unavailable' });
    expect(requests).toHaveLength(1);
  });

  it('fails setup when the public template does not match the release', async () => {
    const { result } = await published(() => new Response(body), 'f'.repeat(64));
    await expect(result).rejects.toMatchObject({ code: 'byoc_aws_setup_unavailable' });
  });

  it('reports the parameter names declared by the published template', async () => {
    const templateBody = JSON.stringify({
      AWSTemplateFormatVersion: '2010-09-09',
      Parameters: {
        KiloRoleArn: { Type: 'String' },
        RequirePrivilegedSourcePort: { Type: 'String' },
      },
    });
    const template = {
      bucket: 'kilo-release-example',
      key: 'templates/abc/template.ec2.json',
      sha256: await sha256(templateBody),
    };
    const service = createAwsSetupService({}, { fetch: async () => new Response(templateBody) });
    await expect(
      service.publishedTemplateInfo(template, AbortSignal.timeout(5_000))
    ).resolves.toEqual({
      url: 'https://kilo-release-example.s3.us-east-1.amazonaws.com/templates/abc/template.ec2.json',
      parameters: ['KiloRoleArn', 'RequirePrivilegedSourcePort'],
    });
  });

  it('fails setup when the published template is not a CloudFormation JSON document', async () => {
    const templateBody = 'not-json';
    const template = {
      bucket: 'kilo-release-example',
      key: 'templates/abc/template.ec2.json',
      sha256: await sha256(templateBody),
    };
    const service = createAwsSetupService({}, { fetch: async () => new Response(templateBody) });
    await expect(
      service.publishedTemplateInfo(template, AbortSignal.timeout(5_000))
    ).rejects.toMatchObject({ code: 'byoc_aws_setup_unavailable' });
  });
});
