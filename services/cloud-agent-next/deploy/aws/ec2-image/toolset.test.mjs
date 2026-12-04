import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const toolset = read('./toolset.sh');
const dockerfile = read('../../../Dockerfile.containers.runtime-free');

function versions(text, pattern) {
  return Object.fromEntries([...text.matchAll(pattern)].map(([, name, value]) => [name, value]));
}
function packages(text) {
  const block = /apt-get install -y --no-install-recommends\s*\\\n([\s\S]*?)(?:;|\n\S)/.exec(text);
  assert.ok(block, 'missing apt-get install block');
  return block[1]
    .split(/[\s\\]+/)
    .filter(Boolean)
    .sort();
}

test('the EC2 image toolset matches the Cloudflare container image', () => {
  const image = versions(toolset, /^([A-Z_]+)="([^"]+)"$/gm);
  const container = versions(dockerfile, /^ARG ([A-Z_]+)="([^"]+)"$/gm);
  for (const name of [
    'NODE_VERSION',
    'BUN_VERSION',
    'PNPM_VERSION',
    'GLAB_VERSION',
    'GH_VERSION',
    'GH_STACK_VERSION',
    'GH_STACK_SHA256',
  ])
    assert.equal(image[name], container[name], name);
  const extra = packages(toolset).filter(name => !packages(dockerfile).includes(name));
  // The VM also runs the stack proxy's DNS sinkhole and the host firewall tools.
  assert.deepEqual(extra, ['dnsmasq-base', 'nftables']);
  assert.deepEqual(
    packages(dockerfile).filter(name => !packages(toolset).includes(name)),
    []
  );
});
