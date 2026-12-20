import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { renderRelease } from './release-template.mjs';

const templatePath = fileURLToPath(new URL('./template.ec2.json', import.meta.url));
const templateText = readFileSync(templatePath, 'utf8');
const imageId = 'ami-0123456789abcdef1';
const bucket = 'kilo-byoc-release-example';

test('maps hosts and the stack proxy to the release image and names the exact bytes', () => {
  const release = renderRelease(templateText, { imageId, bucket });
  const rendered = JSON.parse(release.body);
  assert.deepEqual(rendered.Mappings.KiloRelease['us-east-1'], {
    HostAmiId: imageId,
    ProxyAmiId: imageId,
  });
  assert.equal(release.sha256, createHash('sha256').update(release.body).digest('hex'));
  // Setup accepts a template key only when it holds the digest and ends in .json.
  assert.equal(release.key, `templates/${release.sha256}/template.ec2.json`);
  assert.deepEqual(release.manifest, {
    format: 1,
    templateVersion: JSON.parse(templateText).Metadata.KiloTemplateVersion,
    imageId,
    proxyImageId: imageId,
    template: { bucket, key: release.key, sha256: release.sha256 },
  });
  // Only the mapping changes.
  const original = JSON.parse(templateText);
  delete original.Mappings;
  delete rendered.Mappings;
  assert.deepEqual(rendered, original);
});

test('refuses a malformed image ID, bucket or template', () => {
  for (const bad of [
    'ami-1',
    'ami-01234567a',
    'ami-0123456789ab',
    'ami-0123456789abcde',
    'ami-0123456789abcdef',
  ]) {
    assert.throws(() => renderRelease(templateText, { imageId: bad, bucket }), /image ID/);
  }
  assert.doesNotThrow(() => renderRelease(templateText, { imageId: 'ami-0123abcd', bucket }));
  assert.throws(() => renderRelease(templateText, { imageId, bucket: 'Bad_Bucket' }), /bucket/);
  assert.throws(
    () =>
      renderRelease(JSON.stringify({ Metadata: { KiloTemplateVersion: 2 } }), { imageId, bucket }),
    /KiloRelease mapping/
  );
  const template = JSON.parse(templateText);
  template.Outputs.TemplateVersion.Value = '1';
  assert.throws(
    () => renderRelease(JSON.stringify(template), { imageId, bucket }),
    /declare version 2 in metadata and outputs/
  );
});

test('runs standalone with only the script and template checked out', () => {
  const root = mkdtempSync(join(tmpdir(), 'release-template-standalone-'));
  try {
    const script = join(root, 'release-template.mjs');
    const template = join(root, 'template.ec2.json');
    copyFileSync(fileURLToPath(new URL('./release-template.mjs', import.meta.url)), script);
    copyFileSync(templatePath, template);
    const printed = JSON.parse(
      execFileSync(
        process.execPath,
        [
          script,
          '--template',
          template,
          '--image',
          imageId,
          '--bucket',
          bucket,
          '--out',
          join(root, 'out.json'),
        ],
        { encoding: 'utf8' }
      )
    );
    assert.equal(printed.manifest.imageId, imageId);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the command writes the rendered template and prints the release fields', () => {
  const root = mkdtempSync(join(tmpdir(), 'release-template-test-'));
  try {
    const out = join(root, 'template.json');
    const printed = JSON.parse(
      execFileSync(
        process.execPath,
        [
          fileURLToPath(new URL('./release-template.mjs', import.meta.url)),
          '--template',
          templatePath,
          '--image',
          imageId,
          '--bucket',
          bucket,
          '--out',
          out,
        ],
        { encoding: 'utf8' }
      )
    );
    assert.equal(printed.sha256, createHash('sha256').update(readFileSync(out)).digest('hex'));
    assert.equal(printed.manifest.template.key, printed.key);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
