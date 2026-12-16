import { readFileSync } from 'node:fs';
import { awsEc2ByocReleaseSchema } from '@kilocode/worker-utils/aws-onboarding';
import { describe, expect, it } from 'vitest';
import { renderRelease } from '../../deploy/aws/release-template.mjs';

describe('the published release manifest', () => {
  it('is a release that setup accepts for the repository template', () => {
    const template = readFileSync(
      new URL('../../deploy/aws/template.ec2.json', import.meta.url),
      'utf8'
    );
    const { manifest } = renderRelease(template, {
      imageId: 'ami-0123456789abcdef1',
      bucket: 'kilo-byoc-release-example',
    });
    expect(awsEc2ByocReleaseSchema.parse(manifest)).toEqual(manifest);
  });
});
