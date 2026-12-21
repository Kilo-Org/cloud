import { createHash } from 'node:crypto';
import {
  MAX_RELEASE_BYTES,
  canonicalProxyReleasePayload,
  verifyProxyReleaseDigests,
  verifyProxyReleaseSignature,
} from '../../../../sandbox-egress/src/proxy-release.ts';

export function requireRelease(ok, reason) {
  if (!ok) throw new Error(reason);
}

export function digest(bytes) {
  requireRelease(bytes.length > 0 && bytes.length <= MAX_RELEASE_BYTES, 'artifact size');
  return createHash('sha256').update(bytes).digest('hex');
}

function manifest(io, bytes, protocol, keyId) {
  const sha256 = digest(bytes);
  // The updater deduplicates by digest. The same bytes must always report the same version.
  const version = 'p' + protocol + '.' + Buffer.from(sha256, 'hex').toString('base64url');
  return { format: 1, version, url: io.url(sha256), sha256, keyId };
}

async function publish(io, bytes, unsigned, checkArtifact) {
  const { sha256 } = unsigned;
  const signature = await io.sign(canonicalProxyReleasePayload(unsigned));
  const raw = JSON.stringify({ ...unsigned, signature });
  validate(io, raw);
  io.failureCode = 'proxy_publication_failed';
  await io.upload(sha256, bytes);
  await checkArtifact(unsigned, true);
  return raw;
}

function validSignatureFields(m) {
  const fields = Object.keys(m).sort().join();
  if (m.format === 1) {
    return (
      fields === 'format,keyId,sha256,signature,url,version' && typeof m.signature === 'string'
    );
  }
  if (
    m.format !== 2 ||
    typeof m.sha512 !== 'string' ||
    !/^[a-f0-9]{128}$/.test(m.sha512) ||
    typeof m.mlDsa87Signature !== 'string' ||
    m.mlDsa87Signature.length !== 6172
  ) {
    return false;
  }
  const required = 'format,keyId,mlDsa87Signature,sha256,sha512,url,version';
  if (m.ed25519 === undefined) return fields === required;
  return (
    fields === 'ed25519,' + required &&
    m.ed25519 !== null &&
    Object.keys(m.ed25519).sort().join() === 'keyId,signature' &&
    typeof m.ed25519.keyId === 'string' &&
    /^[A-Za-z0-9._-]{1,64}$/.test(m.ed25519.keyId) &&
    typeof m.ed25519.signature === 'string'
  );
}

function validate(io, raw) {
  const m = JSON.parse(raw);
  requireRelease(
    validSignatureFields(m) &&
      typeof m.version === 'string' &&
      m.version !== 'baked' &&
      /^[A-Za-z0-9._-]{1,64}$/.test(m.version) &&
      typeof m.sha256 === 'string' &&
      /^[a-f0-9]{64}$/.test(m.sha256) &&
      typeof m.url === 'string' &&
      (m.url === io.url(m.sha256) ||
        (io.baselineOrigin &&
          new URL(m.url).origin === io.baselineOrigin &&
          new URL(m.url).protocol === 'https:' &&
          !new URL(m.url).username &&
          !new URL(m.url).password)) &&
      typeof m.keyId === 'string' &&
      /^[A-Za-z0-9._-]{1,64}$/.test(m.keyId) &&
      verifyProxyReleaseSignature(m, io.keys),
    'untrusted manifest'
  );
  return m;
}

function inventory(targets) {
  requireRelease(
    Array.isArray(targets) &&
      targets.length >= 1 &&
      targets.length <= 9 &&
      new Set(targets.map(t => t.installation)).size === targets.length &&
      targets.every(
        (t, i) =>
          t.environment === 'production' &&
          t.optIn === true &&
          t.stage === (i === 0 ? 'internal' : 'production') &&
          /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(t.installation) &&
          /^\d{12}$/.test(t.account) &&
          /^[a-z]{2}-[a-z]+-\d$/.test(t.region)
      ),
    'invalid production enrollment'
  );
  return targets;
}

function compatible(health, protocol) {
  return (
    Number.isSafeInteger(health?.min) &&
    Number.isSafeInteger(health.max) &&
    Number.isSafeInteger(protocol) &&
    protocol >= health.min &&
    protocol <= health.max
  );
}

function fresh(link, now) {
  return (
    Number.isSafeInteger(link?.heartbeat) &&
    Number.isSafeInteger(link.connectedAt) &&
    link.connectedAt < link.heartbeat &&
    link.heartbeat <= now &&
    now - link.heartbeat < 30000
  );
}

async function baseline(io, target, next, protocol, checkArtifact) {
  const raw = await io.read(target);
  const previous = validate(io, raw);
  requireRelease(
    previous.sha256 === next.sha256 || previous.version !== next.version,
    'ambiguous version'
  );
  await checkArtifact(previous);
  const health = await io.health(target);
  const link = health?.link;
  requireRelease(
    fresh(link, io.now()) &&
      link.version === previous.version &&
      compatible(health, link.protocol) &&
      compatible(health, protocol),
    'baseline or compatibility'
  );
  const unchanged = previous.sha256 === next.sha256;
  requireRelease(
    !unchanged || link.protocol === protocol,
    'unexpected protocol for matching bytes'
  );
  return { target, raw, protocol: link.protocol, unchanged };
}

function healthy(health, entry, now) {
  const link = health?.link;
  return (
    compatible(health, entry.protocol) &&
    compatible(health, entry.other) &&
    fresh(link, now) &&
    link.protocol === entry.protocol &&
    link.version === JSON.parse(entry.raw).version
  );
}

// Sample all stacks in the wave together. A reconnect or stalled heartbeat resets the window.
async function sustain(io, entries, after) {
  const samples = new Map();
  const deadline = io.now() + 240000;
  while (io.now() < deadline) {
    await io.sleep(15000);
    const ready = await Promise.all(
      entries.map(async entry => {
        const { target } = entry;
        const health = await io.health(target).catch(() => null);
        const link = health?.link;
        const last = samples.get(target);
        if (!healthy(health, entry, io.now()) || link.heartbeat <= after) {
          samples.delete(target);
          return false;
        }
        const start =
          last &&
          last.connectedAt === link.connectedAt &&
          link.heartbeat > last.heartbeat &&
          link.heartbeat - last.heartbeat <= 30000
            ? last.start
            : link.heartbeat;
        samples.set(target, { start, heartbeat: link.heartbeat, connectedAt: link.connectedAt });
        return link.heartbeat - start >= 60000;
      })
    );
    if (ready.every(Boolean)) {
      for (const { target, raw } of entries)
        requireRelease((await io.read(target)) === raw, 'parameter changed');
      return samples;
    }
  }
  throw new Error('health timeout');
}

async function restore(io, state) {
  io.failureCode = 'proxy_recovery_failed';
  console.log('Restoring affected stacks');
  const restored = [];
  for (const entry of state.pending) {
    try {
      validate(io, entry.raw);
      const current = await io.read(entry.target);
      if (current === state.candidate.raw && current !== entry.raw)
        await io.write(entry.target, entry.raw);
      else requireRelease(current === entry.raw, 'unexpected owner');
      restored.push({ ...entry, other: entry.protocol });
    } catch {
      // Continue restoring independent stacks. Retain the entire journal for recovery.
      console.error(JSON.stringify({ code: 'proxy_stack_restore_failed' }));
    }
  }
  if (restored.length) await sustain(io, restored, io.now());
  requireRelease(restored.length === state.pending.length, 'rollback incomplete');
  await io.save({ run: state.run, pending: [] });
  console.log('Rollback verified');
}

export async function release(io, request) {
  io.failureCode = 'proxy_journal_failed';
  const state = await io.load();
  requireRelease(
    Number.isSafeInteger(state.run) && Array.isArray(state.pending),
    'invalid journal'
  );
  if (state.pending.length) {
    inventory(state.pending.map(entry => entry.target));
    await restore(io, state);
    io.failureCode = 'proxy_interruption_recovered';
    if (request) throw new Error('interrupted release recovered');
  }
  if (!request) return;
  const { run, protocol, bytes, keyId } = request;
  requireRelease(
    Number.isSafeInteger(run) && run > state.run && Number.isSafeInteger(protocol) && protocol > 0,
    'stale release'
  );
  io.failureCode = 'proxy_preflight_failed';
  const targets = inventory(request.targets);
  const next = manifest(io, bytes, protocol, keyId);
  io.failureCode = 'proxy_compatibility_failed';
  const verified = new Map();
  const checkArtifact = (manifest, force = false) => {
    const key = manifest.sha256 + '\0' + (manifest.sha512 ?? '') + '\0' + manifest.url;
    if (force) verified.delete(key);
    if (!verified.has(key)) {
      const check = io.downloadArtifact(manifest.url).then(bytes => {
        verifyProxyReleaseDigests(bytes, manifest);
      });
      verified.set(key, check);
      check.catch(() => {
        if (verified.get(key) === check) verified.delete(key);
      });
    }
    return verified.get(key);
  };
  const plan = [];
  for (const target of targets)
    plan.push(await baseline(io, target, next, protocol, checkArtifact));
  const pending = [];
  io.failureCode = 'proxy_journal_failed';
  await io.save({ run, pending });
  if (plan.every(entry => entry.unchanged)) return;
  io.failureCode = 'proxy_signing_failed';
  const candidate = { raw: await publish(io, bytes, next, checkArtifact), protocol };
  const promoted = [];
  let lastWindow = new Map();
  io.failureCode = 'proxy_rollout_failed';
  try {
    for (let i = 0; i < plan.length;) {
      const wave = plan.slice(i, i + (i === 0 ? 1 : 2));
      console.log(i === 0 ? 'Checking internal production' : 'Checking production wave');
      for (const entry of wave) {
        const current = await baseline(io, entry.target, next, protocol, checkArtifact);
        requireRelease(
          current.raw === entry.raw && current.protocol === entry.protocol,
          'baseline changed'
        );
      }
      // Preflight can take several network round trips. Check the prior waves again at the write boundary.
      const checks = await Promise.all(promoted.map(entry => io.health(entry.target)));
      requireRelease(
        checks.every((health, index) => {
          const entry = promoted[index];
          return (
            healthy(health, entry, io.now()) &&
            health.link.connectedAt === lastWindow.get(entry.target)?.connectedAt
          );
        }),
        'prior wave unhealthy'
      );
      for (const entry of wave) {
        // Include unchanged stacks for a stable internal-first recovery order.
        pending.push(entry);
        await io.save({ run, pending, candidate });
        if (!entry.unchanged) await io.write(entry.target, candidate.raw);
        promoted.push({
          target: entry.target,
          raw: entry.unchanged ? entry.raw : candidate.raw,
          protocol,
          other: entry.protocol,
        });
      }
      lastWindow = await sustain(io, promoted, io.now());
      i += wave.length;
    }
    await io.save({ run, pending: [] });
    console.log('Production rollout verified');
  } catch (error) {
    // Reload after an ambiguous write, including the final commit.
    io.failureCode = 'proxy_recovery_failed';
    const latest = await io.load();
    if (latest.run === run && latest.pending.length) await restore(io, latest);
    io.failureCode = 'proxy_rollout_failed';
    throw error;
  }
}
