import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { liveVersion } from '../deploy-bundle.mjs';
import { jsoncToJson } from '../jsonc.mjs';

const IMAGE_SETTINGS = {
  FLY_IMAGE_TAG: /^img-[a-f0-9]{12}$/u,
  FLY_IMAGE_DIGEST: /^sha256:[a-f0-9]{64}$/u,
  OPENCLAW_VERSION: /^\d{4}\.\d{1,2}\.\d{1,2}$/u,
};

const VERSION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

function kiloClawScript(config) {
  if (config.name !== 'kiloclaw' || !/^[a-f0-9]{32}$/u.test(config.account_id)) {
    throw new Error('Expected the production KiloClaw Worker config');
  }
  return `/accounts/${config.account_id}/workers/scripts/kiloclaw`;
}

async function servingVersionId(script, get) {
  const deployments = await get(`${script}/deployments`);
  const { versionId } = liveVersion(deployments?.deployments ?? deployments);
  if (!VERSION_ID.test(versionId)) {
    throw new Error('Cannot establish the single serving KiloClaw version');
  }
  return versionId;
}

async function readImage(script, get, versionId, role) {
  const version = await get(`${script}/versions/${versionId}`);
  if (version?.id !== versionId || !Array.isArray(version.resources?.bindings)) {
    throw new Error(`Cannot read bindings from the ${role} KiloClaw version`);
  }
  const image = {};
  for (const [name, pattern] of Object.entries(IMAGE_SETTINGS)) {
    const matches = version.resources.bindings.filter(binding => binding?.name === name);
    const [binding] = matches;
    if (
      matches.length !== 1 ||
      binding.type !== 'plain_text' ||
      typeof binding.text !== 'string' ||
      !pattern.test(binding.text) ||
      binding.text.trim() !== binding.text
    ) {
      throw new Error(`The ${role} KiloClaw version does not have a valid ${name}`);
    }
    image[name] = binding.text;
  }
  return image;
}

export async function preserveKiloClawImage(config, get) {
  const script = kiloClawScript(config);
  const versionId = await servingVersionId(script, get);
  const image = await readImage(script, get, versionId, 'serving');
  return { ...config, vars: { ...config.vars, ...image } };
}

export async function verifyKiloClawPinnedImage(config, get, pinnedId) {
  if (!VERSION_ID.test(pinnedId)) throw new Error('Expected a pinned KiloClaw version UUID');
  const script = kiloClawScript(config);
  const servingId = await servingVersionId(script, get);
  const serving = await readImage(script, get, servingId, 'serving');
  if (pinnedId === servingId) return;
  const pinned = await readImage(script, get, pinnedId, 'pinned');
  for (const name of Object.keys(IMAGE_SETTINGS)) {
    if (serving[name] !== pinned[name]) {
      throw new Error(`Pinned KiloClaw version differs from the serving version in ${name}`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = 'services/kiloclaw/wrangler.jsonc';
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token) throw new Error('No Cloudflare deploy token');
  const config = JSON.parse(jsoncToJson(readFileSync(file, 'utf8')));
  const get = async path => {
    const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok)
      throw new Error(`Could not read KiloClaw deployment: HTTP ${response.status}`);
    const body = await response.json().catch(() => null);
    if (body?.success !== true)
      throw new Error('Could not verify the KiloClaw deployment response');
    return body.result;
  };
  const pinnedId = process.argv[2];
  if (pinnedId === undefined) {
    const updated = await preserveKiloClawImage(config, get);
    writeFileSync(file, `${JSON.stringify(updated, null, 2)}\n`);
  } else {
    await verifyKiloClawPinnedImage(config, get, pinnedId);
  }
}
