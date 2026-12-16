import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// The Worker's awsEc2ImageIdSchema (packages/worker-utils/src/aws-ec2.ts) accepts only these lengths.
const IMAGE_ID = /^ami-(?:[0-9a-f]{8}|[0-9a-f]{17})$/;
// The bucket rule of the release manifest (awsBucketSchema); test/unit checks the whole manifest.
const BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

/**
 * The customer CloudFormation template for one release image, and the `AWS_EC2_BYOC_RELEASE`
 * fields that name it. Host VMs and the stack proxy boot the same image, so both mapping keys
 * get it. The key holds the SHA-256 of the exact bytes, which setup checks before it offers the
 * launch link.
 */
export function renderRelease(templateText, { imageId, bucket }) {
  if (!IMAGE_ID.test(imageId)) throw new Error('Invalid image ID');
  if (!BUCKET.test(bucket)) throw new Error('Invalid bucket name');
  const template = JSON.parse(templateText);
  const mapping = template.Mappings?.KiloRelease?.['us-east-1'];
  if (!mapping || !('HostAmiId' in mapping) || !('ProxyAmiId' in mapping))
    throw new Error('The template has no us-east-1 KiloRelease mapping');
  const templateVersion = template.Metadata?.KiloTemplateVersion;
  if (
    templateVersion !== 2 ||
    template.Outputs?.TemplateVersion?.Value !== String(templateVersion)
  ) {
    throw new Error('The template must declare version 2 in metadata and outputs');
  }
  mapping.HostAmiId = imageId;
  mapping.ProxyAmiId = imageId;
  const body = `${JSON.stringify(template, null, 2)}\n`;
  const sha256 = createHash('sha256').update(body).digest('hex');
  const key = `templates/${sha256}/template.ec2.json`;
  return {
    body,
    key,
    sha256,
    manifest: {
      format: 1,
      templateVersion,
      imageId,
      proxyImageId: imageId,
      template: { bucket, key, sha256 },
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({
      options: {
        template: { type: 'string' },
        image: { type: 'string' },
        bucket: { type: 'string' },
        out: { type: 'string' },
      },
    });
    if (!values.template || !values.image || !values.bucket || !values.out)
      throw new Error('Missing arguments');
    const release = renderRelease(await readFile(values.template, 'utf8'), {
      imageId: values.image,
      bucket: values.bucket,
    });
    await writeFile(values.out, release.body, { flag: 'wx' });
    console.log(
      JSON.stringify({ key: release.key, sha256: release.sha256, manifest: release.manifest })
    );
  } catch (error) {
    console.error(
      `Release template failed: ${error instanceof Error ? error.message : 'unknown error'}.`,
      'Use --template <template.ec2.json> --image <ami-id> --bucket <name> --out <new-file>'
    );
    process.exitCode = 1;
  }
}
