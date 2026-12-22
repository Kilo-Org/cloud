import { createHash, randomInt, X509Certificate } from 'node:crypto';
import { chmod, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import {
  AWS_STACK_PROXY_VM_ADDRESS,
  AWS_STACK_PROXY_VM_PORT,
} from './aws-stack-proxy-constants.mjs';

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

const POLL_MS = 1_000;
const PRIVILEGED_PORT_MIN = 512;
const PRIVILEGED_PORT_MAX = 1023;
const MAX_PRIVILEGED_PORT_ATTEMPTS = 64;
const NULL_BODY_STATUSES = new Set([204, 205, 304]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function isRetryableLocalPortError(error) {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error.code === 'EADDRINUSE' || error.code === 'EADDRNOTAVAIL')
  );
}

function buildRequestHeaders(method, initHeaders) {
  const headers = {};
  if (initHeaders !== undefined) {
    for (const [key, value] of new Headers(initHeaders).entries()) {
      headers[key] = value;
    }
  }
  if (method === 'POST' && headers['content-length'] === undefined) {
    headers['content-length'] = '0';
  }
  return Object.keys(headers).length > 0 ? headers : undefined;
}

function sendPrivilegedRequest(requestFn, url, method, localPort, headers, redirect, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('AWS stack proxy request aborted'));
      return;
    }
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    const req = requestFn(
      {
        hostname: url.hostname,
        port: url.port ? Number(url.port) : 80,
        path: `${url.pathname}${url.search}`,
        method,
        localPort,
        agent: false,
        headers,
        signal,
      },
      res => {
        const status = res.statusCode ?? 0;
        if (REDIRECT_STATUSES.has(status) && redirect === 'error') {
          res.on('error', () => {
            // Drain/destroy errors after rejecting a redirect must not crash the launcher.
          });
          res.destroy();
          finish(reject, new Error('Unexpected redirect from AWS stack proxy'));
          return;
        }
        const headers = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (value === undefined) continue;
          if (Array.isArray(value)) {
            for (const entry of value) headers.append(key, entry);
          } else {
            headers.set(key, value);
          }
        }
        if (NULL_BODY_STATUSES.has(status)) {
          res.resume();
          res.once('end', () => finish(resolve, new Response(null, { status, headers })));
          res.once('error', error => finish(reject, error));
          return;
        }
        const chunks = [];
        let size = 0;
        res.on('data', chunk => {
          size += chunk.byteLength;
          if (size > MAX_DOCUMENT_BYTES) {
            res.destroy();
            finish(reject, new Error('AWS launch document is too large'));
            return;
          }
          chunks.push(chunk);
        });
        res.once('end', () => {
          const body = Buffer.concat(chunks, size);
          finish(resolve, new Response(body, { status, headers }));
        });
        res.once('error', error => finish(reject, error));
      }
    );
    req.once('error', error => finish(reject, error));
    req.end();
  });
}

/**
 * Issues plain HTTP requests to the stack proxy from a privileged TCP source port (< 1024).
 * Only root / CAP_NET_BIND_SERVICE processes on the EC2 host can bind these ports, separating
 * the root sandbox launcher from unprivileged kilo-workload processes on the same VM.
 */
export function createPrivilegedProxyFetch(options = {}) {
  const requestFn = options.request ?? httpRequest;
  const minPort = options.minPort ?? PRIVILEGED_PORT_MIN;
  const maxPort = options.maxPort ?? PRIVILEGED_PORT_MAX;
  const rand = options.randomInt ?? randomInt;
  const span = maxPort - minPort + 1;
  if (
    !Number.isInteger(minPort) ||
    !Number.isInteger(maxPort) ||
    minPort < 1 ||
    maxPort >= 1024 ||
    span < 1
  ) {
    throw new Error('Invalid privileged port range');
  }
  const attempts = Math.min(options.maxAttempts ?? MAX_PRIVILEGED_PORT_ATTEMPTS, span);
  return async function privilegedProxyFetch(urlInput, init = {}) {
    const url = new URL(urlInput);
    if (url.protocol !== 'http:') {
      throw new Error('Privileged proxy fetch supports http URLs only');
    }
    if (init.body !== undefined && init.body !== null) {
      throw new Error('Privileged proxy fetch does not support request bodies');
    }
    const method = (init.method ?? 'GET').toUpperCase();
    const headers = buildRequestHeaders(method, init.headers);
    const redirect = init.redirect ?? 'error';
    const start = rand(0, span);
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const localPort = minPort + ((start + attempt) % span);
      try {
        return await sendPrivilegedRequest(
          requestFn,
          url,
          method,
          localPort,
          headers,
          redirect,
          init.signal
        );
      } catch (error) {
        if (isRetryableLocalPortError(error) && attempt + 1 < attempts) continue;
        throw error;
      }
    }
    throw new Error('Unable to bind a privileged source port for AWS stack proxy');
  };
}

function defaultProxyFetch() {
  return typeof process.getuid === 'function' && process.getuid() === 0
    ? createPrivilegedProxyFetch()
    : fetch;
}

/** The stack's DHCP options name the proxy as the only DNS server, so its address is the VM's DNS. */
export async function stackProxyAddress(path = '/run/systemd/resolve/resolv.conf') {
  const content = await readFile(path, 'utf8');
  const nameservers = [...content.matchAll(/^nameserver\s+(\S+)\s*$/gm)].map(match => match[1]);
  if (
    nameservers.length === 0 ||
    nameservers.some(address => address !== AWS_STACK_PROXY_VM_ADDRESS)
  )
    throw new Error('AWS stack proxy address unavailable');
  return AWS_STACK_PROXY_VM_ADDRESS;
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
  const fetcher = input.fetch ?? defaultProxyFetch();
  const pause = input.wait ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const now = input.now ?? Date.now;
  for (;;) {
    try {
      const address = await (input.address ?? stackProxyAddress)();
      const base = `http://${address}:${AWS_STACK_PROXY_VM_PORT}`;
      const get = path =>
        fetcher(base + path, { redirect: 'error', signal: AbortSignal.timeout(10_000) });
      const authority = await get('/ca.pem');
      if (!authority.ok) throw new Error('AWS stack proxy CA unavailable');
      const certificate = new TextDecoder().decode(await readBounded(authority));
      const launch = await get('/launch');
      if (launch.status === 200) {
        // An expired or malformed document is final: polling again returns the same document.
        const document = parseLaunchDocument(await readBounded(launch), undefined, now());
        return {
          base,
          document: {
            ...document,
            env: { ...document.env, KILO_AWS_EGRESS_CA_CERTIFICATE: certificate },
          },
        };
      }
      await launch.body?.cancel();
    } catch (error) {
      if (error instanceof Error && error.message === 'Invalid AWS launch document') throw error;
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
      } catch {
        // Process exited between cgroup scan and signal delivery.
      }
    }
    await pause(200);
  }
}

/** The sandbox VM unit. A stop forwards SIGTERM, and a clean exit after it records a clean stop. */
export async function startLaunchFromProxy(input = {}) {
  const fetcher = input.fetch ?? defaultProxyFetch();
  const { base, document } = await loadLaunchFromProxy({ ...input, fetch: fetcher });
  const child = spawn(document.argv[0], document.argv.slice(1), {
    env: await installProxyTrust(document.env, { tempRoot: input.tempRoot ?? '/run/kilo-boot' }),
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  let stopping = false;
  process.on('SIGTERM', () => {
    stopping = true;
    child.kill('SIGTERM');
  });
  const code = await new Promise(resolve => {
    child.on('error', () => resolve(1));
    child.on('exit', exitCode => resolve(exitCode));
  });
  if (!stopping) process.exit(code ?? 1);
  // A clean stop means every workload process exited before systemd's kill timeout. Processes
  // that outlived the runtime get SIGTERM too; if they do not exit, systemd kills the unit and no
  // marker is written. Flush the workspace first: the Worker captures images only after a clean stop.
  await (input.drain ?? drainUnitProcesses)();
  await new Promise(resolve =>
    spawn('sync', { stdio: 'ignore' }).on('close', resolve).on('error', resolve)
  );
  const response = await fetcher(base + '/stopped', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  }).catch(() => undefined);
  await response?.body?.cancel();
  process.exit(0);
}
