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
  const image = versions(toolset, /^([A-Z0-9_]+)="([^"]+)"$/gm);
  const container = versions(dockerfile, /^ARG ([A-Z0-9_]+)="([^"]+)"$/gm);
  for (const name of [
    'NODE_VERSION',
    'BUN_VERSION',
    'PNPM_VERSION',
    'GLAB_VERSION',
    'GH_VERSION',
    'GH_STACK_VERSION',
    'GLAB_SHA256',
    'GH_SHA256',
    'NODE_SHA256',
    'BUN_SHA256',
    'PNPM_SHA256',
    'GH_STACK_SHA256',
  ]) {
    assert.ok(image[name], `${name} missing from toolset.sh`);
    assert.equal(image[name], container[name], name);
  }
  const extra = packages(toolset).filter(name => !packages(dockerfile).includes(name));
  // The VM also runs the stack proxy's DNS sinkhole and the host firewall tools.
  assert.deepEqual(extra, ['dnsmasq-base', 'nftables']);
  assert.deepEqual(
    packages(dockerfile).filter(name => !packages(toolset).includes(name)),
    []
  );
});

test('the container base image is pinned by digest and has no build-context inputs', () => {
  const from =
    /^FROM --platform=\$\{SANDBOX_PLATFORM\} docker\.io\/library\/debian:trixie-slim@sha256:([0-9a-f]{64})$/m.exec(
      dockerfile
    );
  assert.ok(from, 'FROM must pin debian:trixie-slim by manifest-list sha256 digest');
  assert.doesNotMatch(dockerfile, /^\s*(?:COPY|ADD)\s/m);
});

test('every binary and package download is pinned to architecture-specific sha256 digests', () => {
  const digests = versions(dockerfile, /^ARG ([A-Z0-9_]+_SHA256(?:_ARM64)?)="([^"]+)"$/gm);
  const required = [
    'GLAB_SHA256',
    'GLAB_SHA256_ARM64',
    'GH_SHA256',
    'GH_SHA256_ARM64',
    'NODE_SHA256',
    'NODE_SHA256_ARM64',
    'BUN_SHA256',
    'BUN_SHA256_ARM64',
    'PNPM_SHA256',
    'GH_STACK_SHA256',
    'GH_STACK_SHA256_ARM64',
  ];
  for (const name of required) {
    assert.match(digests[name] ?? '', /^[0-9a-f]{64}$/, `${name} must be a sha256 digest`);
  }
  for (const name of required.filter(name => !name.endsWith('_ARM64'))) {
    assert.equal(digests[name], versions(toolset, /^([A-Z0-9_]+)="([^"]+)"$/gm)[name], name);
  }
  for (const target of [
    '/tmp/glab.deb',
    '/tmp/gh.tar.gz',
    '/tmp/gh-stack',
    '/tmp/node.tar.xz',
    '/tmp/bun.zip',
    '/tmp/pnpm.tgz',
  ]) {
    const escaped = target.replaceAll('.', '\\.');
    assert.match(
      dockerfile,
      new RegExp(`echo "\\$\\{[^}]+\\}  ${escaped}" \\| sha256sum -c -;`),
      `${target} must be verified before use`
    );
    assert.match(
      dockerfile,
      new RegExp(`curl -fsSL [^;]*\\s-o ${escaped}(?=[\\s;])`),
      `${target} must be written by curl -o before verification`
    );
  }
  for (const target of [
    '$work/glab.deb',
    '$work/gh.tar.gz',
    '$work/gh-stack',
    '$work/node.tar.xz',
    '$work/bun.zip',
    '$work/pnpm.tgz',
  ]) {
    const escaped = target.replaceAll('$', '\\$').replaceAll('.', '\\.');
    assert.match(
      toolset,
      new RegExp(`echo "\\$\\{[^}]+\\}  ${escaped}" \\| sha256sum -c -`),
      `${target} must be verified before use`
    );
    assert.match(
      toolset,
      new RegExp(`curl -fsSL [^;]*\\s-o "${escaped}"(?=[\\s;])`),
      `${target} must be written by curl -o before verification`
    );
  }
});

test('every download is HTTPS-only, writes to an explicit file, and cannot downgrade redirects', () => {
  for (const [label, text] of [
    ['container', dockerfile],
    ['EC2 image', toolset],
  ]) {
    const joined = text.replace(/\\\n\s*/g, ' ');
    const downloads = [...joined.matchAll(/curl -fsSL\b[^;\n]*/g)].map(([line]) => line);
    assert.ok(downloads.length >= 6, `${label} should download all pinned artifacts`);
    for (const line of downloads) {
      assert.match(line, /--proto '=https'/, `${label}: ${line}`);
      assert.match(line, /--proto-redir '=https'/, `${label}: ${line}`);
      assert.match(line, /--tlsv1\.3/, `${label}: ${line}`);
      assert.match(
        line,
        /\s-o \S+/,
        `${label}: curl must write its download to an explicit file: ${line}`
      );
      assert.doesNotMatch(
        line,
        /\s-O\b|--remote-name\b/,
        `${label}: curl -O takes no filename: ${line}`
      );
    }
    assert.doesNotMatch(text, /^\s*wget\s+-/m, `${label} must not download with wget`);
  }
});

test('pnpm is installed from its verified npm tarball without lifecycle scripts', () => {
  assert.match(
    dockerfile,
    /"https:\/\/registry\.npmjs\.org\/pnpm\/-\/pnpm-\$\{PNPM_VERSION\}\.tgz"/
  );
  assert.match(dockerfile, /npm install -g --offline --ignore-scripts \/tmp\/pnpm\.tgz/);
  assert.match(toolset, /"https:\/\/registry\.npmjs\.org\/pnpm\/-\/pnpm-\$\{PNPM_VERSION\}\.tgz"/);
  assert.match(toolset, /npm install -g --offline --ignore-scripts "\$work\/pnpm\.tgz"/);
  assert.doesNotMatch(dockerfile, /npm install -g pnpm@/);
  assert.doesNotMatch(toolset, /npm install -g "pnpm@/);
});
