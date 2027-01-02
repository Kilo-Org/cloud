import { shellQuote } from '../kilo/utils.js';
import { CONTROL_PLANE_NATIVE_LOGS_ENV } from '../shared/control-diagnostics.js';
import {
  CONTROL_PLANE_COMMIT_READ_TIMEOUT_SUBTYPE_ENV,
  CONTROL_WORKLOAD_ENV_VARS,
  NETWORK_ENV_VARS,
} from '../shared/runtime-environment.js';
import { CONTROL_SANDBOX_PROVIDER_ENV } from '../shared/sandbox-provider.js';
import {
  CONTROL_PLANE_SUPERVISOR,
  GIT_CREDENTIAL_HELPER,
  GIT_SIGNING_HELPER,
  RUNTIME_BUN_PATH,
  RUNTIME_DISTRIBUTION,
  RUNTIME_PROCESS_PATH,
  RUNTIME_RESERVED_ROOT,
  SANDBOX_LOG_DIRECTORY,
  WRAPPER_BUNDLES,
  runtimeInstallPath,
} from '../shared/runtime-distribution.js';
import { NATIVE_MAIN_PROCESS_ARGV } from '../sandbox-containers/main-process.js';
import type { ProviderStartupCommand } from './provider.js';
import { RUNTIME_ARCHIVE_SCANNER_SOURCE } from './runtime-archive.js';
import {
  encodeRuntimeRelease,
  parseRuntimeRelease,
  RUNTIME_BASE_ABI,
  RUNTIME_BASE_BUN_VERSION,
  RUNTIME_FETCH_ATTEMPTS,
  RUNTIME_FETCH_RETRY_DELAY_MS,
  RUNTIME_FETCH_STALL_MS,
  RUNTIME_HARD_MAX_EXPANDED_BYTES,
  runtimeReleaseHarness,
  type RuntimeReleaseDescriptor,
} from './runtime-release.js';
import { SANDBOX_SNAPSHOT_RESTORE_CONFIRMED_ENV } from '../shared/control-plane-protocol.js';
import {
  STARTUP_FAILURES,
  STARTUP_FAILURE_DIAGNOSTIC_CONTRACT,
  STARTUP_FAILURE_LOCK_PROCESS_NAMES,
  STARTUP_FAILURE_LOCK_STATES,
  STARTUP_FAILURE_STAGES,
  STARTUP_FAILURE_UNKNOWN,
} from './startup-failure.js';

const [ACQUIRED_LOCK, HELD_LOCK, FREE_LOCK, PROBE_FAILED_LOCK] = STARTUP_FAILURE_LOCK_STATES;
const [
  PREPARE_STAGE,
  COMPATIBLE_STAGE,
  COLLECT_STAGE,
  ARCHIVE_STAGE,
  EXTRACT_STAGE,
  RELEASE_STAGE,
  LINK_STAGE,
  PREFLIGHT_STAGE,
  LOCK_STAGE,
  INSTALL_STAGE,
  SUPERVISOR_STAGE,
  PROBE_STAGE,
] = STARTUP_FAILURE_STAGES;
const UNKNOWN = STARTUP_FAILURE_UNKNOWN;

const exitCodes = Object.fromEntries(
  Object.entries(STARTUP_FAILURES).map(([code, value]) => [code, value.exitCode])
);
const aliases = [
  ...WRAPPER_BUNDLES.map(bundle => runtimeInstallPath(bundle.installName)),
  runtimeInstallPath(CONTROL_PLANE_SUPERVISOR.installName),
  GIT_CREDENTIAL_HELPER.realPath,
  GIT_CREDENTIAL_HELPER.linkPath,
  GIT_SIGNING_HELPER.realPath,
  GIT_SIGNING_HELPER.linkPath,
];

// Only launch-owned values cross into host tools and the selected runtime.
const inheritedEnv = [
  'SANDBOX_CONTROL_URL',
  'SANDBOX_CONTROL_CREDENTIAL',
  SANDBOX_SNAPSHOT_RESTORE_CONFIRMED_ENV,
  'CONTROL_PLANE_ALLOCATION_ID',
  'PROVIDER_INSTANCE_ID',
  'WRAPPER_LOG_PATH',
  'CONTROL_LOG_UPLOAD_URL',
  'CONTROL_LOG_UPLOAD_GRANT',
  'CONTROL_WRAPPER_INSTANCE_ID',
  'CLOUD_AGENT_SENTRY_DSN',
  'CLOUD_AGENT_SENTRY_ENVIRONMENT',
  'SANDBOX_TRANSFER_URL',
  'SANDBOX_TRANSFER_GRANT',
  ...CONTROL_WORKLOAD_ENV_VARS,
  CONTROL_PLANE_NATIVE_LOGS_ENV,
  CONTROL_PLANE_COMMIT_READ_TIMEOUT_SUBTYPE_ENV,
  'SANDBOX_INTERCEPT_HTTPS',
  CONTROL_SANDBOX_PROVIDER_ENV,
  'KILO_PLATFORM',
  'KILO_DISABLE_AUTOUPDATE',
  'KILO_DEBUG_SESSION_INGEST',
];

// Optional trust settings must stay absent when the launch did not supply them.
const optionalInheritedEnv = NETWORK_ENV_VARS;

const INSTALLER = String.raw`
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
const C = JSON.parse(process.env.KILO_RUNTIME_BOOTSTRAP);
const EXIT = C.exitCodes;
class Failure extends Error {
  constructor(code) { super(code); this.code = code; }
}
function fail(code) { throw new Failure(code); }
let stage = ${JSON.stringify(PREPARE_STAGE)};
function step(name) { stage = name; }
function deadline() { if (Date.now() >= C.deadlineAt) fail('deadline_exceeded'); }
function stat(file) {
  try { return fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function realDirectory(directory) {
  let current = '/';
  for (const part of path.resolve(directory).split('/').filter(Boolean)) {
    current = path.join(current, part);
    let entry = stat(current);
    if (entry === null) {
      try { fs.mkdirSync(current); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      entry = stat(current);
    }
    if (!entry || entry.isSymbolicLink() || !entry.isDirectory()) fail('artifact_invalid');
  }
}
function hash(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
function safePath(base, relative) {
  if (!relative || relative.startsWith('/') || relative.split('/').some(part => !part || part === '.' || part === '..')) fail('artifact_invalid');
  return path.join(base, relative);
}
function atomicLink(target, link) {
  const old = stat(link);
  if (old && old.isDirectory()) fail('artifact_invalid');
  const temporary = link + '.tmp-' + randomUUID();
  fs.symlinkSync(target, temporary);
  fs.renameSync(temporary, link);
}
function prepare() {
  step(${JSON.stringify(PREPARE_STAGE)});
  deadline();
  realDirectory(C.root);
  realDirectory(C.logDirectory);
  for (const directory of ['archives', 'cli', 'control', 'releases']) realDirectory(path.join(C.root, directory));
  const lock = stat(path.join(C.root, '.setup.lock'));
  if (lock && (!lock.isFile() || lock.isSymbolicLink())) fail('artifact_invalid');
}
function compatible() {
  step(${JSON.stringify(COMPATIBLE_STAGE)});
  const d = C.descriptor;
  const bun = spawnSync(C.bunPath, ['--version'], { encoding: 'utf8', timeout: Math.max(1, C.deadlineAt - Date.now()) });
  deadline();
  let libc;
  try { libc = process.report.getReport().header.glibcVersionRuntime ? 'glibc' : 'musl'; }
  catch { fail('base_incompatible'); }
  if (d.abi !== C.baseAbi || process.platform !== d.platform.os || process.arch !== d.platform.arch || libc !== d.platform.libc || process.versions.node.split('.')[0] !== C.nodeMajor || bun.status !== 0 || bun.stdout.trim() !== C.bun) fail('base_incompatible');
  if (d.platform.cpu === 'modern' && !/(^|\s)avx2(\s|$)/.test(fs.readFileSync('/proc/cpuinfo', 'utf8').replace(/:/g, ' '))) fail('base_incompatible');
}
async function pause(ms) {
  await new Promise(resolve => setTimeout(resolve, Math.max(0, Math.min(ms, C.deadlineAt - Date.now()))));
  deadline();
}
// Transport faults, 5xx responses and corrupted transfers retry with backoff within the attempt budget.
async function download(artifact) {
  let failure = 'artifact_unavailable';
  for (let attempt = 0; attempt < C.fetchAttempts; attempt++) {
    if (attempt > 0) await pause(C.fetchRetryDelayMs * attempt);
    deadline();
    const stalled = new AbortController();
    let idle;
    const progress = () => { clearTimeout(idle); idle = setTimeout(() => stalled.abort(), C.fetchStallMs); };
    try {
      progress();
      const response = await fetch(C.artifactBaseUrl + artifact.sha256, {
        headers: { Authorization: 'Bearer ' + C.grant }, redirect: 'error',
        signal: AbortSignal.any([AbortSignal.timeout(Math.max(1, C.deadlineAt - Date.now())), stalled.signal]),
      });
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel(); fail('artifact_unauthorized');
      }
      if (!response.ok) { await response.body?.cancel(); continue; }
      if (!response.body) fail('artifact_invalid');
      const reader = response.body.getReader();
      const chunks = [];
      let length = 0;
      try {
        for (;;) {
          deadline();
          const { value, done } = await reader.read();
          if (done) break;
          progress();
          length += value.length;
          if (length > artifact.transferBytes) break;
          chunks.push(value);
        }
      } finally { await reader.cancel(); }
      const bytes = Buffer.concat(chunks);
      if (length !== artifact.transferBytes || hash(bytes) !== artifact.sha256) { failure = 'artifact_invalid'; continue; }
      return bytes;
    } catch (error) {
      if (error instanceof Failure) throw error;
      deadline();
    } finally { clearTimeout(idle); }
  }
  fail(failure);
}
async function archive(artifact) {
  step(${JSON.stringify(ARCHIVE_STAGE)});
  const file = path.join(C.root, 'archives', artifact.sha256 + '.tar.zst');
  const existing = stat(file);
  if (existing && existing.isFile() && !existing.isSymbolicLink() && existing.size === artifact.transferBytes) {
    const bytes = fs.readFileSync(file);
    if (hash(bytes) === artifact.sha256) return bytes;
  }
  if (existing) {
    if (existing.isDirectory()) fail('artifact_invalid');
    fs.unlinkSync(file);
  }
  const bytes = await download(artifact);
  const temporary = file + '.tmp-' + randomUUID();
  fs.writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 });
  fs.renameSync(temporary, file);
  const keep = new Set(C.descriptor.artifacts.map(value => value.sha256 + '.tar.zst'));
  try {
    const current = JSON.parse(fs.readFileSync(path.join(C.root, 'active', 'descriptor.json'), 'utf8'));
    for (const value of current.artifacts) keep.add(value.sha256 + '.tar.zst');
  } catch {}
  for (const name of fs.readdirSync(path.join(C.root, 'archives'))) {
    if (/^[a-f0-9]{64}\.tar\.zst$/.test(name) && !keep.has(name)) fs.unlinkSync(path.join(C.root, 'archives', name));
  }
  return bytes;
}
async function extract(artifact) {
  const bytes = await archive(artifact);
  step(${JSON.stringify(EXTRACT_STAGE)});
  deadline();
  let scan;
  try {
    const overhead = artifact.fileCount * 8192 + 1024 * 1024;
    const tar = zlib.zstdDecompressSync(bytes, { maxOutputLength: Math.min(C.descriptor.caps.maxExpandedBytes + overhead, C.maxExpandedBytes) });
    scan = scanRuntimeArchive(tar);
  } catch { fail('artifact_invalid'); }
  if (scan.fileCount !== artifact.fileCount || scan.expandedBytes !== artifact.expandedBytes) fail('artifact_invalid');
  const namespace = path.join(C.root, artifact.role, artifact.sha256);
  realDirectory(namespace);
  const staging = fs.mkdtempSync(path.join(namespace, '.staging-'));
  fs.chmodSync(staging, 0o755);
  for (const file of scan.files) {
    deadline();
    const target = safePath(staging, file.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.bytes, { flag: 'wx', mode: file.mode & 0o755 });
  }
  const target = path.join(namespace, randomUUID());
  fs.renameSync(staging, target);
  return target;
}
function previousRelease() {
  const active = path.join(C.root, 'active');
  const entry = stat(active);
  if (!entry) return null;
  if (!entry.isSymbolicLink()) fail('artifact_invalid');
  const target = path.resolve(C.root, fs.readlinkSync(active));
  if (!target.startsWith(path.join(C.root, 'releases') + '/')) fail('artifact_invalid');
  return target;
}
function collect(keep) {
  step(${JSON.stringify(COLLECT_STAGE)});
  // The shell holds the allocation's flock through supervisor exec. No other
  // live runtime can be using these directories while setup holds this lock.
  const referenced = new Set();
  const archives = new Set(C.descriptor.artifacts.map(value => value.sha256 + '.tar.zst'));
  for (const release of keep) {
    for (const role of ['cli', 'control']) {
      try {
        const target = fs.realpathSync(path.join(release, role));
        referenced.add(target);
        archives.add(path.basename(path.dirname(target)) + '.tar.zst');
      } catch {}
    }
  }
  for (const role of ['cli', 'control']) {
    const root = path.join(C.root, role);
    for (const digest of fs.readdirSync(root)) {
      if (!/^[a-f0-9]{64}$/.test(digest)) continue;
      const namespace = path.join(root, digest);
      const entry = stat(namespace);
      if (!entry || entry.isSymbolicLink() || !entry.isDirectory()) continue;
      for (const name of fs.readdirSync(namespace)) {
        const directory = path.join(namespace, name);
        if (!referenced.has(directory)) fs.rmSync(directory, { recursive: true, force: true });
      }
      if (fs.readdirSync(namespace).length === 0) fs.rmdirSync(namespace);
    }
  }
  const releases = path.join(C.root, 'releases');
  for (const name of fs.readdirSync(releases)) {
    if (!/^[a-f0-9]{64}$/.test(name)) continue;
    const namespace = path.join(releases, name);
    const entry = stat(namespace);
    if (!entry || entry.isSymbolicLink() || !entry.isDirectory()) continue;
    for (const generation of fs.readdirSync(namespace)) {
      const directory = path.join(namespace, generation);
      if (!keep.includes(directory)) fs.rmSync(directory, { recursive: true, force: true });
    }
    if (fs.readdirSync(namespace).length === 0) fs.rmdirSync(namespace);
  }
  const cache = path.join(C.root, 'archives');
  for (const name of fs.readdirSync(cache)) {
    if ((/^[a-f0-9]{64}\.tar\.zst$/.test(name) && !archives.has(name)) || /^[a-f0-9]{64}\.tar\.zst\.tmp-[a-f0-9-]+$/.test(name)) fs.unlinkSync(path.join(cache, name));
  }
}
async function install() {
  prepare(); compatible();
  // The previous-release read belongs to the release step, not to base
  // compatibility: a corrupt active link must not look like an image problem.
  step(${JSON.stringify(RELEASE_STAGE)});
  const previous = previousRelease();
  collect(previous ? [previous] : []);
  const cliArtifact = C.descriptor.artifacts.find(artifact => artifact.role === 'cli');
  const controlArtifact = C.descriptor.artifacts.find(artifact => artifact.role === 'control');
  const cli = await extract(cliArtifact);
  const control = await extract(controlArtifact);
  deadline();
  step(${JSON.stringify(RELEASE_STAGE)});
  const releaseId = hash(JSON.stringify(C.descriptor));
  const namespace = path.join(C.root, 'releases', releaseId);
  realDirectory(namespace);
  const staging = fs.mkdtempSync(path.join(namespace, '.staging-'));
  fs.chmodSync(staging, 0o755);
  fs.writeFileSync(path.join(staging, 'descriptor.json'), JSON.stringify(C.descriptor), {
    flag: 'wx',
    mode: 0o644,
  });
  fs.symlinkSync(cli, path.join(staging, 'cli'));
  fs.symlinkSync(control, path.join(staging, 'control'));
  const release = path.join(namespace, randomUUID());
  fs.renameSync(staging, release);
  // Every alias resolves through active, including during the first install.
  step(${JSON.stringify(LINK_STAGE)});
  atomicLink(release, path.join(C.root, 'active'));
  for (const alias of C.aliases) {
    realDirectory(path.dirname(alias));
    const helper =
      alias === C.credentialHelperLink
        ? C.credentialHelper
        : alias === C.gitSignHelperLink
          ? C.gitSignHelper
          : alias;
    atomicLink(path.join(C.root, 'active', 'control', helper.slice(1)), alias);
  }
  collect(previous ? [release, previous] : [release]);
  process.stdout.write(safePath(cli, C.descriptor.cliExecutable));
}
try {
  if (process.argv.at(-1) === 'preflight') prepare();
  else await install();
} catch (error) {
  // The shell owns the failure report and captures this line from stdout, so a
  // filesystem that fails (for example a full disk) still delivers the stage.
  // The write is synchronous because the process exits immediately below.
  try {
    const diagnostic = { stage };
    if (process.argv.at(-1) !== 'preflight') diagnostic.lock = ${JSON.stringify(ACQUIRED_LOCK)};
    const code = error && typeof error === 'object' && typeof error.code === 'string' ? error.code : '';
    if (!(error instanceof Failure) && C.startupFailureDiagnostic.causeCodes.includes(code)) diagnostic.causeCode = code;
    fs.writeSync(1, JSON.stringify(diagnostic));
  } catch {}
  process.exit(error instanceof Failure ? EXIT[error.code] : EXIT.install_interrupted);
}
`;

const lockProbeSource = (processNames: Readonly<Record<string, string>>) => String.raw`
import fs from 'node:fs';
const [lock, stage] = process.argv.slice(1);
const known = ${JSON.stringify(processNames)};
const UNKNOWN = ${JSON.stringify(UNKNOWN)};
const deadline = Date.now() + 1000;
const result = { lock: ${JSON.stringify(FREE_LOCK)}, stage };
let scanned = 0;
let complete = true;
let first = null;
let firstLabel = UNKNOWN;
let unknownPid = null;
let unknown = false;
try {
  for (const name of fs.readdirSync('/proc')) {
    if (!/^[0-9]+$/.test(name)) continue;
    if (++scanned > 4096 || Date.now() > deadline) { complete = false; break; }
    let target;
    try { target = fs.readlinkSync('/proc/' + name + '/fd/9'); } catch { continue; }
    if (target !== lock) continue;
    // An open descriptor is not a holder: the bootstrap that lost the race also
    // has fd 9 open. Only an flock shows up as a lock line in fdinfo.
    let info;
    try { info = fs.readFileSync('/proc/' + name + '/fdinfo/9', 'utf8'); } catch { continue; }
    if (!/^lock:.*FLOCK/m.test(info)) continue;
    // Forked children share the descriptor and its lock, so every holder is
    // read and one holder outside the platform's names makes the whole result
    // unknown.
    let label = UNKNOWN;
    try {
      const processName = fs.readFileSync('/proc/' + name + '/comm', 'utf8').trim();
      if (Object.hasOwn(known, processName)) label = known[processName];
    } catch {}
    if (first === null) {
      first = Number(name);
      firstLabel = label;
    }
    if (label === UNKNOWN) {
      unknown = true;
      if (unknownPid === null) unknownPid = Number(name);
    }
  }
} catch { complete = false; }
if (!complete) result.lock = ${JSON.stringify(PROBE_FAILED_LOCK)};
else if (first !== null) {
  result.lock = ${JSON.stringify(HELD_LOCK)};
  // Pair the pid with the label it belongs to: an unknown label reports the
  // unknown holder, never the first (possibly known) one.
  result.holderPid = unknown ? unknownPid : first;
  result.holderCommand = unknown ? UNKNOWN : firstLabel;
}
process.stdout.write(JSON.stringify(result));
`;

const PROBE = String.raw`
import { spawnSync } from 'node:child_process';
const [cli, version, until] = process.argv.slice(1);
const deadline = Number(until);
if (Date.now() >= deadline) process.exit(${STARTUP_FAILURES.deadline_exceeded.exitCode});
try {
  const result = spawnSync(cli, ['--version'], { encoding: 'utf8', timeout: Math.max(1, deadline - Date.now()), maxBuffer: 65536, killSignal: 'SIGKILL' });
  if (Date.now() >= deadline) process.exit(${STARTUP_FAILURES.deadline_exceeded.exitCode});
  if (result.status !== 0 || result.stdout.trim() !== version) process.exit(${STARTUP_FAILURES.cli_probe_failed.exitCode});
} catch { process.exit(${STARTUP_FAILURES.cli_probe_failed.exitCode}); }
`;

const REPORT = String.raw`
const [url, allocationId, exit, diagnosticText] = process.argv.slice(1);
const codes = JSON.parse(process.argv.at(-1));
const contract = JSON.parse(process.argv.at(-2));
const code = Object.keys(codes).find(name => codes[name] === Number(exit)) || 'install_interrupted';
// Only the bounded facts the bootstrap observed; a malformed or unexpected
// value is omitted instead of failing the whole report.
const diagnostic = {};
try {
  const parsed = JSON.parse(diagnosticText);
  if (parsed && typeof parsed === 'object') {
    if (contract.lockStates.includes(parsed.lock)) diagnostic.lock = parsed.lock;
    if (Number.isInteger(parsed.holderPid) && parsed.holderPid > 0 && parsed.holderPid <= contract.lockHolderPidMax) diagnostic.lockHolderPid = parsed.holderPid;
    if (contract.lockHolderCommands.includes(parsed.holderCommand)) diagnostic.lockHolderCommand = parsed.holderCommand;
    if (contract.stages.includes(parsed.stage)) diagnostic.stage = parsed.stage;
    if (contract.causeCodes.includes(parsed.causeCode)) diagnostic.causeCode = parsed.causeCode;
  }
} catch {}
try {
  const response = await fetch(url, { method: 'POST', redirect: 'error',
    signal: AbortSignal.timeout(3000),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.SANDBOX_CONTROL_CREDENTIAL },
    body: JSON.stringify({ allocationId, code, ...diagnostic }),
  });
  await response.body?.cancel();
} catch {}
`;

export function renderRuntimeBootstrap(input: {
  descriptor: string | RuntimeReleaseDescriptor;
  artifactBaseUrl: string;
  reportUrl: string;
  allocationId: string;
  grant: string;
  deadlineAt: number;
  mainProcess?: 'environment-builder';
}): ProviderStartupCommand {
  const descriptor =
    typeof input.descriptor === 'string' ? parseRuntimeRelease(input.descriptor) : input.descriptor;
  encodeRuntimeRelease(descriptor);
  const artifactUrl = new URL(input.artifactBaseUrl);
  const reportUrl = new URL(input.reportUrl);
  if (
    !['http:', 'https:'].includes(artifactUrl.protocol) ||
    artifactUrl.origin !== reportUrl.origin ||
    artifactUrl.username ||
    artifactUrl.password ||
    artifactUrl.search ||
    artifactUrl.hash ||
    reportUrl.username ||
    reportUrl.password ||
    reportUrl.search ||
    reportUrl.hash
  )
    throw new Error('Invalid runtime startup URLs');
  if (!Number.isSafeInteger(input.deadlineAt)) throw new Error('Invalid runtime deadline');
  const mainArgv = NATIVE_MAIN_PROCESS_ARGV[input.mainProcess ?? 'supervisor'];
  const mainPath = mainArgv[1];
  const mainCommand = mainArgv.map((arg, index) => (index === 0 ? arg : shellQuote(arg))).join(' ');
  const config = JSON.stringify({
    ...input,
    descriptor,
    root: RUNTIME_RESERVED_ROOT,
    logDirectory: SANDBOX_LOG_DIRECTORY,
    aliases,
    exitCodes,
    startupFailureDiagnostic: STARTUP_FAILURE_DIAGNOSTIC_CONTRACT,
    nodeMajor: RUNTIME_DISTRIBUTION.nodeMajor,
    bun: RUNTIME_BASE_BUN_VERSION,
    bunPath: RUNTIME_BUN_PATH,
    baseAbi: RUNTIME_BASE_ABI,
    fetchAttempts: RUNTIME_FETCH_ATTEMPTS,
    fetchRetryDelayMs: RUNTIME_FETCH_RETRY_DELAY_MS,
    fetchStallMs: RUNTIME_FETCH_STALL_MS,
    maxExpandedBytes: RUNTIME_HARD_MAX_EXPANDED_BYTES,
    credentialHelper: GIT_CREDENTIAL_HELPER.realPath,
    credentialHelperLink: GIT_CREDENTIAL_HELPER.linkPath,
    gitSignHelper: GIT_SIGNING_HELPER.realPath,
    gitSignHelperLink: GIT_SIGNING_HELPER.linkPath,
  });
  const environment = [
    '/usr/bin/env',
    '-i',
    `PATH=${RUNTIME_PROCESS_PATH}`,
    'HOME=/root',
    'LANG=en_US.UTF-8',
    'LC_ALL=en_US.UTF-8',
    'DEBIAN_FRONTEND=noninteractive',
    ...inheritedEnv.map(name => `${name}="\${${name}:-}"`),
    ...optionalInheritedEnv.map(name => `\${${name}+"${name}=\${${name}}"}`),
  ].join(' ');
  const installer = shellQuote(`${RUNTIME_ARCHIVE_SCANNER_SOURCE}\n${INSTALLER}`);
  const node = `${environment} /usr/local/bin/node --input-type=module -e`;
  const installNode = `${environment} KILO_RUNTIME_BOOTSTRAP="$bootstrap_config" /usr/local/bin/node --input-type=module -e ${installer}`;
  const lockPath = `${RUNTIME_RESERVED_ROOT}/.setup.lock`;
  const lockProbe = shellQuote(lockProbeSource(STARTUP_FAILURE_LOCK_PROCESS_NAMES));
  const script = [
    'set -eu',
    'umask 022',
    `bootstrap_config=${shellQuote(config)}`,
    `lock_file=${shellQuote(lockPath)}`,
    'diag=""',
    'lock_state=""',
    `stage=${PREFLIGHT_STAGE}`,
    'startup_exit() {',
    '  startup_rc=$?',
    '  trap - 0',
    '  unset bootstrap_config',
    '  if [ "$startup_rc" -ne 0 ]; then',
    '    if [ -z "$diag" ]; then',
    '      if [ -n "$lock_state" ]; then',
    `        diag=$(printf '{"lock":"%s","stage":"%s"}' "$lock_state" "$stage")`,
    '      else',
    `        diag=$(printf '{"stage":"%s"}' "$stage")`,
    '      fi',
    '    fi',
    `    ${node} ${shellQuote(REPORT)} ${shellQuote(input.reportUrl)} ${shellQuote(input.allocationId)} "$startup_rc" "$diag" ${shellQuote(JSON.stringify(STARTUP_FAILURE_DIAGNOSTIC_CONTRACT))} ${shellQuote(JSON.stringify(exitCodes))} >/dev/null 2>&1 || :`,
    '  fi',
    '  exit "$startup_rc"',
    '}',
    'trap startup_exit 0',
    // Both installer calls print their diagnostic on stdout when they fail; the
    // shell keeps it for the report without writing to the filesystem.
    'preflight_rc=0',
    `preflight_out=$(${installNode} preflight) || preflight_rc=$?`,
    'if [ "$preflight_rc" -ne 0 ]; then diag=$preflight_out; exit "$preflight_rc"; fi',
    `stage=${LOCK_STAGE}`,
    'exec 9>"$lock_file"',
    `if /usr/bin/flock -n -E ${STARTUP_FAILURES.install_interrupted.exitCode} 9; then`,
    `  lock_state=${ACQUIRED_LOCK}`,
    'else',
    `  lock_rc=$?`,
    `  diag=$(${node} ${lockProbe} "$lock_file" ${LOCK_STAGE} 2>/dev/null) || diag=""`,
    `  if [ -z "$diag" ]; then diag='{"lock":"${PROBE_FAILED_LOCK}","stage":"${LOCK_STAGE}"}'; fi`,
    '  exit "$lock_rc"',
    'fi',
    `stage=${INSTALL_STAGE}`,
    'install_rc=0',
    `install_out=$(${installNode} install) || install_rc=$?`,
    'if [ "$install_rc" -ne 0 ]; then diag=$install_out; exit "$install_rc"; fi',
    'cli_path=$install_out',
    'unset bootstrap_config',
    `stage=${SUPERVISOR_STAGE}`,
    `if [ ! -f ${shellQuote(mainPath)} ]; then exit ${STARTUP_FAILURES.supervisor_missing.exitCode}; fi`,
    `stage=${PROBE_STAGE}`,
    `${node} ${shellQuote(PROBE)} "$cli_path" ${shellQuote(descriptor.cliVersion)} ${shellQuote(String(input.deadlineAt))}`,
    'trap - 0',
    `exec ${environment} KILO_RUNTIME_CLI_PATH="$cli_path" KILO_RUNTIME_HARNESS=${shellQuote(runtimeReleaseHarness(descriptor))} ${mainCommand}`,
  ].join('\n');
  return { argv: ['/bin/sh', '-c', script], deadlineAt: input.deadlineAt };
}
