import assert from 'node:assert/strict';
import { test } from 'node:test';
import { preserveKiloClawImage } from './ci/preserve-kiloclaw-image.mjs';

const id = '11111111-1111-4111-8111-111111111111';
const config = {
  name: 'kiloclaw',
  account_id: 'a'.repeat(32),
  vars: { FLY_IMAGE_TAG: 'latest', PROVIDER_SECRETS_SOURCE: 'sts' },
  services: [{ binding: 'STS', props: { caller: 'kiloclaw' } }],
};
const image = {
  FLY_IMAGE_TAG: 'img-abcdef012345',
  FLY_IMAGE_DIGEST: `sha256:${'f'.repeat(64)}`,
  OPENCLAW_VERSION: '2026.4.5',
};
const imageBindings = Object.entries(image).map(([name, text]) => ({
  name,
  text,
  type: 'plain_text',
}));
const serving = { deployments: [{ versions: [{ version_id: id, percentage: 100 }] }] };

function readDeployment(deployments = serving, bindings = imageBindings) {
  const path = `/accounts/${config.account_id}/workers/scripts/kiloclaw`;
  return async url => {
    if (url === `${path}/deployments`) return deployments;
    assert.equal(url, `${path}/versions/${id}`);
    return { id, resources: { bindings } };
  };
}

test('a worker-only deploy carries forward the serving image and keeps checked-in STS props', async () => {
  const updated = await preserveKiloClawImage(config, readDeployment());
  assert.deepEqual(updated, { ...config, vars: { ...config.vars, ...image } });
});

test('a split deployment does not supply a single production image', async () => {
  const split = { deployments: [{ versions: [{ version_id: id, percentage: 50 }] }] };
  await assert.rejects(preserveKiloClawImage(config, readDeployment(split)), /single serving/);
});

test('a mutable tag, missing digest, or non-plain setting blocks the deploy', async () => {
  for (const [index, replacement] of [
    [0, { name: 'FLY_IMAGE_TAG', type: 'plain_text', text: 'latest' }],
    [1, null],
    [2, { name: 'OPENCLAW_VERSION', type: 'secret_text', text: image.OPENCLAW_VERSION }],
  ]) {
    const bindings = imageBindings.map((entry, current) =>
      current === index ? replacement : entry
    );
    await assert.rejects(
      preserveKiloClawImage(config, readDeployment(serving, bindings)),
      new RegExp(imageBindings[index].name)
    );
  }
});
