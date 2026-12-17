import { createHash, verify } from 'node:crypto';
import { canonicalProxyReleasePayload } from './sign-proxy-release.mjs';

export function requireRelease(ok, reason) {
  if (!ok) throw new Error(reason);
}

export function digest(bytes) {
  requireRelease(bytes.length > 0 && bytes.length <= 16 * 1024 * 1024, 'artifact size');
  return createHash('sha256').update(bytes).digest('hex');
}

function manifest(io, bytes, protocol, keyId) {
  const sha256 = digest(bytes);
  // The updater deduplicates by digest. The same bytes must always report the same version.
  const version = 'p' + protocol + '.' + Buffer.from(sha256, 'hex').toString('base64url');
  return { format: 1, version, url: io.url(sha256), sha256, keyId };
}

async function publish(io, bytes, unsigned) {
  const { sha256 } = unsigned;
  const signature = await io.sign(canonicalProxyReleasePayload(unsigned));
  const raw = JSON.stringify({ ...unsigned, signature });
  validate(io, raw);
  await io.upload(sha256, bytes);
  await io.checkArtifact(sha256);
  return raw;
}

function validate(io, raw) {
  const m = JSON.parse(raw);
  requireRelease(
    Object.keys(m).sort().join() === 'format,keyId,sha256,signature,url,version' &&
      m.format === 1 &&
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
      Object.hasOwn(io.keys, m.keyId) &&
      typeof m.signature === 'string' &&
      /^[A-Za-z0-9+/]{86}==$/.test(m.signature) &&
      verify(
        null,
        canonicalProxyReleasePayload(m),
        io.keys[m.keyId],
        Buffer.from(m.signature, 'base64')
      ),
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

async function baseline(io, target, next, protocol) {
  const raw = await io.read(target);
  const previous = validate(io, raw);
  requireRelease(
    (previous.sha256 === next.sha256) === (previous.version === next.version),
    'ambiguous version'
  );
  await io.checkArtifact(previous.sha256, previous.url);
  const health = await io.health(target);
  const link = health?.link;
  requireRelease(
    fresh(link, io.now()) &&
      link.version === previous.version &&
      compatible(health, link.protocol) &&
      compatible(health, protocol),
    'baseline or compatibility'
  );
  return { target, raw, protocol: link.protocol };
}

// Sample all stacks in the wave together. A reconnect or stalled heartbeat resets the window.
async function sustain(io, entries, after) {
  const samples = new Map();
  const deadline = io.now() + 240000;
  while (io.now() < deadline) {
    await io.sleep(15000);
    const ready = await Promise.all(
      entries.map(async ({ target, raw, protocol, other }) => {
        const health = await io.health(target).catch(() => null);
        const link = health?.link;
        const last = samples.get(target);
        if (
          !compatible(health, protocol) ||
          !compatible(health, other) ||
          !fresh(link, io.now()) ||
          link.heartbeat <= after ||
          link.protocol !== protocol ||
          link.version !== JSON.parse(raw).version
        ) {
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
      return;
    }
  }
  throw new Error('health timeout');
}

async function restore(io, state) {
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
      console.error('Stack restore failed');
    }
  }
  if (restored.length) await sustain(io, restored, io.now());
  requireRelease(restored.length === state.pending.length, 'rollback incomplete');
  await io.save({ run: state.run, pending: [] });
  console.log('Rollback verified');
}

export async function release(io, request) {
  const state = await io.load();
  requireRelease(
    Number.isSafeInteger(state.run) && Array.isArray(state.pending),
    'invalid journal'
  );
  if (state.pending.length) {
    inventory(state.pending.map(entry => entry.target));
    await restore(io, state);
    if (request) throw new Error('interrupted release recovered');
  }
  if (!request) return;
  const { run, protocol, bytes, keyId } = request;
  requireRelease(
    Number.isSafeInteger(run) && run > state.run && Number.isSafeInteger(protocol) && protocol > 0,
    'stale release'
  );
  const targets = inventory(request.targets);
  const next = manifest(io, bytes, protocol, keyId);
  const plan = [];
  for (const target of targets) plan.push(await baseline(io, target, next, protocol));
  const pending = [];
  await io.save({ run, pending });
  if (
    plan.every(entry => JSON.parse(entry.raw).sha256 === next.sha256 && entry.protocol === protocol)
  )
    return;
  const candidate = { raw: await publish(io, bytes, next), protocol };
  try {
    for (let i = 0; i < plan.length;) {
      const wave = plan.slice(i, i + (i === 0 ? 1 : 2));
      console.log(i === 0 ? 'Checking internal production' : 'Checking production wave');
      for (const entry of wave) {
        const current = await baseline(io, entry.target, next, protocol);
        requireRelease(
          current.raw === entry.raw && current.protocol === entry.protocol,
          'baseline changed'
        );
        // Include unchanged stacks for a stable internal-first recovery order.
        pending.push(entry);
        await io.save({ run, pending, candidate });
        if (entry.raw !== candidate.raw) await io.write(entry.target, candidate.raw);
      }
      await sustain(
        io,
        pending.map(e => ({ target: e.target, ...candidate, other: e.protocol })),
        io.now()
      );
      i += wave.length;
    }
    await io.save({ run, pending: [] });
    console.log('Production rollout verified');
  } catch (error) {
    // Reload after an ambiguous write, including the final commit.
    const latest = await io.load();
    if (latest.run === run && latest.pending.length) await restore(io, latest);
    throw error;
  }
}
