import { createHash, X509Certificate } from 'node:crypto';
import { chmod, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';

const MAX_DOCUMENT_BYTES = 262_144;

export function parseLaunchDocument(bytes, expectedDeadlineAt, now = Date.now()) {
  if (bytes.byteLength > MAX_DOCUMENT_BYTES) throw new Error('AWS launch document is too large');
  let input;
  try {
    input = JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    throw new Error('Invalid AWS launch document');
  }
  if (
    !input ||
    input.format !== 1 ||
    !Number.isSafeInteger(input.deadlineAt) ||
    (expectedDeadlineAt !== undefined && input.deadlineAt !== expectedDeadlineAt) ||
    input.deadlineAt <= now ||
    input.deadlineAt > now + 15 * 60_000 ||
    !Array.isArray(input.argv) ||
    input.argv.length < 1 ||
    input.argv.length > 64 ||
    !input.argv[0] ||
    input.argv.some(value => typeof value !== 'string' || value.includes('\0')) ||
    !input.env ||
    typeof input.env !== 'object' ||
    Array.isArray(input.env) ||
    Object.keys(input.env).length > 1024 ||
    Object.entries(input.env).some(
      ([name, value]) =>
        !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || typeof value !== 'string' || value.includes('\0')
    )
  ) {
    throw new Error('Invalid AWS launch document');
  }
  return { argv: input.argv, env: input.env };
}

export function parseLaunchEnvelope(input) {
  if (
    !input ||
    typeof input !== 'object' ||
    typeof input.url !== 'string' ||
    typeof input.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(input.sha256) ||
    !Number.isSafeInteger(input.deadlineAt) ||
    input.deadlineAt <= Date.now() ||
    input.deadlineAt > Date.now() + 15 * 60_000
  )
    throw new Error('Invalid AWS launch envelope');
  const url = new URL(input.url);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    !/^[a-z0-9-]+\.s3\.us-east-1\.amazonaws\.com$/.test(url.hostname) ||
    !/^\/kilo\/launch\/[A-Za-z0-9_-]+\.json$/.test(url.pathname)
  )
    throw new Error('Invalid AWS launch location');
  let proxy;
  if (input.proxy !== undefined) {
    if (typeof input.proxy !== 'string' || input.proxy.length > 4096)
      throw new Error('Invalid AWS launch proxy');
    proxy = new URL(input.proxy);
    if (
      proxy.protocol !== 'http:' ||
      proxy.port !== '3128' ||
      proxy.pathname !== '/' ||
      proxy.search ||
      proxy.hash
    )
      throw new Error('Invalid AWS launch proxy');
  }
  return {
    url: url.href,
    sha256: input.sha256,
    deadlineAt: input.deadlineAt,
    ...(proxy ? { proxy: proxy.href } : {}),
  };
}

export async function readLaunchDocument(envelope, fetcher = fetch) {
  const response = await fetcher(envelope.url, {
    redirect: 'error',
    signal: AbortSignal.timeout(Math.min(30_000, envelope.deadlineAt - Date.now())),
  });
  if (!response.ok || !response.body) throw new Error('AWS launch download failed');
  let size = 0;
  const chunks = [];
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_DOCUMENT_BYTES) throw new Error('AWS launch document is too large');
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => {});
    throw new Error('AWS launch download failed');
  } finally {
    reader.releaseLock();
  }
  const bytes = Buffer.concat(chunks, size);
  if (createHash('sha256').update(bytes).digest('hex') !== envelope.sha256)
    throw new Error('AWS launch integrity check failed');
  return parseLaunchDocument(bytes, envelope.deadlineAt);
}

/** The public proxy CA extends public roots. It never replaces the ordinary HTTPS trust store. */
export async function installProxyTrust(env, options = {}) {
  const pem = env.KILO_AWS_EGRESS_CA_CERTIFICATE;
  if (pem === undefined) return env;
  if (typeof pem !== 'string' || pem.length > 16_384 || !new X509Certificate(pem).ca)
    throw new Error('Invalid AWS proxy CA');
  const publicRoots = await readFile(
    options.publicRootsPath ?? '/etc/ssl/certs/ca-certificates.crt',
    'utf8'
  );
  if (!publicRoots.includes('-----BEGIN CERTIFICATE-----'))
    throw new Error('AWS public trust store unavailable');
  const directory = await mkdtemp(join(options.tempRoot ?? tmpdir(), 'kilo-aws-trust-'));
  // These files contain public certificates. The runtime workload can use them after dropping root.
  await chmod(directory, 0o755);
  const extra = join(directory, 'proxy-ca.pem');
  const combined = join(directory, 'public-and-proxy.pem');
  await writeFile(extra, pem, { mode: 0o644 });
  await writeFile(combined, publicRoots + '\n' + pem, { mode: 0o644 });
  const { KILO_AWS_EGRESS_CA_CERTIFICATE: _publicCertificate, ...rest } = env;
  return {
    ...rest,
    NODE_EXTRA_CA_CERTS: extra,
    SSL_CERT_FILE: combined,
    GIT_SSL_CAINFO: combined,
    CURL_CA_BUNDLE: combined,
  };
}

export async function startLaunchDocument(input) {
  const envelope = parseLaunchEnvelope(input);
  await startRuntime(await readLaunchDocument(envelope), 'inherit');
}

async function startRuntime(document, stdin, trust) {
  // Supply the complete environment explicitly. Image-build or platform credentials cannot be inherited.
  const child = spawn(document.argv[0], document.argv.slice(1), {
    env: await installProxyTrust(document.env, trust),
    stdio: [stdin, 'inherit', 'inherit'],
  });
  process.on('SIGTERM', () => child.kill('SIGTERM'));
  child.on('error', () => process.exit(1));
  child.on('exit', code => process.exit(code ?? 1));
}

const STACK_PROXY_PORT = 3129;
const POLL_MS = 1_000;
const STOP_HEADER = 'x-kilo-stop-token';
const FINAL_LAUNCH_ERRORS = new Set([
  'Invalid AWS launch document',
  'AWS launch allocation is no longer available',
]);

/** The stack's DHCP options name the proxy as the only DNS server, so its address is the VM's DNS. */
export async function stackProxyAddress(path = '/run/systemd/resolve/resolv.conf') {
  const match = /^nameserver\s+(10\.\d{1,3}\.\d{1,3}\.\d{1,3})\s*$/m.exec(
    await readFile(path, 'utf8')
  );
  if (!match) throw new Error('AWS stack proxy address unavailable');
  return match[1];
}

async function readBounded(response) {
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > MAX_DOCUMENT_BYTES) throw new Error('AWS launch document is too large');
  return bytes;
}

/**
 * Reads the CA and this VM's launch document from the stack proxy, then runs the workload. The
 * proxy selects the document by this VM's source address. A 403 or 404 means the Worker has not
 * granted this start yet, so the VM keeps polling; the Worker's startup deadline bounds the wait.
 */
export async function loadLaunchFromProxy(input = {}) {
  const fetcher = input.fetch ?? fetch;
  const pause = input.wait ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const now = input.now ?? Date.now;
  for (;;) {
    try {
      const base = `http://${await (input.address ?? stackProxyAddress)()}:${STACK_PROXY_PORT}`;
      const get = path =>
        fetcher(base + path, { redirect: 'error', signal: AbortSignal.timeout(10_000) });
      const authority = await get('/ca.pem');
      if (!authority.ok) throw new Error('AWS stack proxy CA unavailable');
      const certificate = new TextDecoder().decode(await readBounded(authority));
      const launch = await get('/launch');
      if (launch.status === 200) {
        // An expired or malformed document is final: polling again returns the same document.
        const stopProof = launch.headers.get(STOP_HEADER);
        const document = parseLaunchDocument(await readBounded(launch), undefined, now());
        return {
          base,
          ...(stopProof ? { stopProof } : {}),
          document: {
            ...document,
            env: { ...document.env, KILO_AWS_EGRESS_CA_CERTIFICATE: certificate },
          },
        };
      }
      if (launch.status === 410) {
        await launch.body?.cancel().catch(() => {});
        throw new Error('AWS launch allocation is no longer available');
      }
      await launch.body?.cancel();
    } catch (error) {
      if (error instanceof Error && FINAL_LAUNCH_ERRORS.has(error.message)) throw error;
    }
    await pause(POLL_MS);
  }
}

function unitCgroupRoot(membership) {
  const segments = membership.split('/').filter(Boolean);
  const unitIndex = segments.findLastIndex(segment => /\.(?:service|scope)$/.test(segment));
  if (unitIndex >= 0) return '/' + segments.slice(0, unitIndex + 1).join('/');
  // A delegated runtime subgroup under a non-systemd cgroup still drains its owner.
  if (segments.at(-1) === 'kilo-runtime') {
    const owner = segments.slice(0, -1);
    return '/' + owner.join('/');
  }
  return membership;
}

function isMissingCgroupError(error) {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error.code === 'ENOENT' || error.code === 'ENODEV')
  );
}

async function collectCgroupPids(directory, self, pids, root = true) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (root || !isMissingCgroupError(error)) throw error;
    return;
  }
  try {
    for (const line of (await readFile(`${directory}/cgroup.procs`, 'utf8')).split('\n')) {
      if (!line) continue;
      const pid = Number(line);
      if (Number.isSafeInteger(pid) && pid > 0 && pid !== self) pids.add(pid);
    }
  } catch (error) {
    if (root || !isMissingCgroupError(error)) throw error;
  }
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      await collectCgroupPids(join(directory, entry.name), self, pids, false);
    }
  }
}

/** Waits until this process is the last one in its systemd unit, sending SIGTERM to the others. */
export async function drainUnitProcesses(input = {}) {
  const procRoot = input.procRoot ?? '/proc';
  const cgroupRoot = input.cgroupRoot ?? '/sys/fs/cgroup';
  const self = input.pid ?? process.pid;
  const kill = input.kill ?? ((pid, signal) => process.kill(pid, signal));
  const pause = input.wait ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const entry = (await readFile(`${procRoot}/self/cgroup`, 'utf8'))
    .split('\n')
    .find(line => line.startsWith('0::/'));
  if (!entry) throw new Error('Unit cgroup unavailable');
  const root = cgroupRoot + unitCgroupRoot(entry.slice(3));
  const signalled = new Set();
  for (;;) {
    const pids = new Set();
    await collectCgroupPids(root, self, pids);
    if (pids.size === 0) return;
    for (const pid of pids) {
      if (signalled.has(pid)) continue;
      signalled.add(pid);
      try {
        kill(pid, 'SIGTERM');
      } catch {}
    }
    await pause(200);
  }
}

/** The sandbox VM unit. A stop forwards SIGTERM, and a clean exit after it records a clean stop. */
export async function startLaunchFromProxy(input = {}) {
  const fetcher = input.fetch ?? fetch;
  const spawnChild = input.spawn ?? spawn;
  const exit = input.exit ?? (code => process.exit(code));
  const registerSignal =
    input.onSignal ??
    (handler => {
      process.on('SIGTERM', handler);
      return () => process.removeListener('SIGTERM', handler);
    });
  const { base, stopProof, document } = await loadLaunchFromProxy(input);
  const child = spawnChild(document.argv[0], document.argv.slice(1), {
    env: await installProxyTrust(document.env, { tempRoot: input.tempRoot ?? '/run/kilo-boot' }),
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  let stopping = false;
  const removeSignal = registerSignal(() => {
    stopping = true;
    child.kill('SIGTERM');
  });
  try {
    const code = await new Promise(resolve => {
      child.on('error', () => resolve(1));
      child.on('exit', exitCode => resolve(exitCode));
    });
    if (!stopping) return exit(code ?? 1);
    // A clean stop means every workload process exited before systemd's kill timeout. Processes
    // that outlived the runtime get SIGTERM too; if they do not exit, systemd kills the unit and no
    // marker is written. Flush the workspace first: the Worker captures images only after a clean stop.
    await (input.drain ?? drainUnitProcesses)();
    await new Promise(resolve =>
      spawnChild('sync', { stdio: 'ignore' }).on('close', resolve).on('error', resolve)
    );
    const response = await fetcher(base + '/stopped', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      ...(stopProof ? { headers: { [STOP_HEADER]: stopProof } } : {}),
    }).catch(() => undefined);
    await response?.body?.cancel();
    exit(0);
  } finally {
    removeSignal();
  }
}
