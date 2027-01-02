import { execFileSync, execSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { localGitEnvelopeVars } from './auth/state';
import {
  applyPortOffset,
  candidatePortOffsets,
  clearDevLogs,
  excludeServices,
  parseServiceList,
  resolveTargets,
  getService,
  getGroups,
  getAlwaysOnGroupIds,
  getGroupServiceNames,
  getPortMap,
  resolveGroups,
  topologicalSort,
  portOffset,
  readPersistedPortOffset,
  writePersistedPortOffset,
  resolveSessionNextAuthUrl,
  resolveDeletionMockSessionEnv,
  planTunnelRestart,
  services,
} from './services';
import { acquireProcessLock, withProcessLockAsync } from './process-lock';
import {
  manifestPath,
  readManifest,
  manifestServiceNames,
  restartSelection,
  type Manifest,
  type ManifestEntry,
} from './manifest';
import { currentComposeProject, syncInfraEnv } from './infra-env';
import { syncEnvVars } from './env-sync';
import { getWranglerRegistryPath } from './wrangler-registry';
import {
  getSessionName,
  sessionExists,
  findOtherKiloDevSessions,
  createSession,
  setSessionEnvironment,
  killSession,
  attachSession,
  sendKeys,
  selectWindow,
  listWindows,
  splitWindowHorizontal,
  setMainLeftLayout,
  joinPane,
  selectPane,
  setPaneTitle,
  enablePaneBorders,
  isTmuxAvailable,
  findServicePane,
  paneHasRunningService,
  captureServicePane,
  pipeServicePane,
} from './tmux';
import type { PaneInfo } from './tmux';
import { detectLanIp, prepareMobileEnvironment } from './mobile-env';
import { isPortlessServiceHealthy } from './tunnel-health';
import { describeForeignPortOwners, foreignPortOwners, listPortOwners } from './compose-port-owner';
import type { PortOwner } from './compose-port-owner';
import { probeDockerApi } from './docker-api-probe';
import {
  findRepoRoot,
  startServiceInTmux,
  startInfra,
  buildInfraDownArgs,
  readEnvValue,
  readEnvMtime,
  waitForEnvValueChange,
  buildFollowLogPipeCommand,
  buildLogPipeCommand,
  probePort,
  waitForPort,
  restartServiceInTmux,
  buildStartCommand,
  snapshotCloudAgentPublicTunnelEnv,
  waitForCloudAgentPublicTunnelCapture,
} from './runner';
import { shellQuote } from './shell';

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

type PortScanOptions = {
  portProbe?: typeof probePort;
  dockerProbe?: typeof probeDockerApi;
  /** Compose project whose published infra ports are this stack's own. */
  ownProject?: string;
  /**
   * One `docker ps` snapshot, shared across candidate offsets. `undefined` —
   * docker did not answer — skips the infra scan entirely.
   */
  portOwners?: PortOwner[];
};

type PortScan = {
  conflicts: string[];
  reusedHostServices: Set<string>;
  /** Subset of `conflicts` on infra ports — moving off those loses a database. */
  infraConflicts?: string[];
  foreignInfraOwners?: PortOwner[];
};

// Scan the resolved services' full computed port set for occupants. The
// shared kiloclaw-docker-tcp bridge on 23750 is reused (not a conflict) when
// the listener really is the Docker API.
async function findPortConflicts(
  serviceNames: string[],
  options: PortScanOptions = {}
): Promise<PortScan> {
  const portProbe = options.portProbe ?? probePort;
  const dockerProbe = options.dockerProbe ?? probeDockerApi;
  const conflicts: string[] = [];
  const infraConflicts: string[] = [];
  const foreignInfraOwners: PortOwner[] = [];
  const reusedHostServices = new Set<string>();
  for (const name of serviceNames) {
    const service = getService(name);
    if (service.port <= 0) continue;
    // Infra ports used to be skipped here. An offset whose app ports are all
    // free can still have another compose project sitting on its postgres, and
    // `docker compose up` then fails with a bare "port is already allocated" —
    // which is how an auto-selected offset ends up unusable. A container of
    // *this* worktree's own project is not a conflict: it is the database the
    // stack is meant to use.
    if (service.type === 'infra') {
      // Without a container listing there is no way to tell this worktree's own
      // postgres from a squatter, and convicting every occupied infra port
      // would refuse starts that a slow `docker ps` alone should never block.
      if (options.portOwners === undefined) continue;
      if (!(await portProbe(service.port))) continue;
      const owner = options.portOwners.find(entry => entry.port === service.port);
      if (owner !== undefined && owner.project === options.ownProject) continue;
      if (owner !== undefined) foreignInfraOwners.push(owner);
      conflicts.push(`${name}:${service.port}`);
      infraConflicts.push(`${name}:${service.port}`);
      continue;
    }
    const ports = [
      { label: name, port: service.port },
      ...(service.type === 'worker'
        ? [{ label: `${name}-inspector`, port: service.port + 10_000 }]
        : []),
    ];
    for (const candidate of ports) {
      if (!(await portProbe(candidate.port))) continue;
      if (
        name === 'kiloclaw-docker-tcp' &&
        candidate.port === service.port &&
        (await dockerProbe(candidate.port))
      ) {
        reusedHostServices.add(name);
      } else {
        conflicts.push(`${candidate.label}:${candidate.port}`);
      }
    }
  }
  return { conflicts, reusedHostServices, infraConflicts, foreignInfraOwners };
}

// Next.js rejects the X11 range. Keep automatic worktree offsets away from it
// for every resolved listener, including worker inspector ports.
const RESERVED_PORT_RANGES: readonly [number, number][] = [[6000, 6063]];

function reservedPort(port: number): boolean {
  return RESERVED_PORT_RANGES.some(([start, end]) => port >= start && port <= end);
}

function findReservedPorts(serviceNames: string[]): string[] {
  const reserved: string[] = [];
  for (const name of serviceNames) {
    const service = getService(name);
    if (service.port > 0 && reservedPort(service.port)) {
      reserved.push(`${name}:${service.port}`);
    }
    if (service.type === 'worker' && reservedPort(service.port + 10_000)) {
      reserved.push(`${name}-inspector:${service.port + 10_000}`);
    }
  }
  return reserved;
}

function processIdentity(pid: number): string | undefined {
  try {
    return (
      execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8',
      })
        .replace(/\s+/g, ' ')
        .trim() || undefined
    );
  } catch {
    return undefined;
  }
}

async function acquirePortOffsetLease(
  serviceNames: string[],
  explicit: boolean,
  repoRoot: string,
  sessionName: string,
  leasesRoot = path.join(os.tmpdir(), 'kilo-port-offset-leases'),
  scanPorts: typeof findPortConflicts = findPortConflicts,
  /** Offset this worktree last started on — the one holding its database. */
  persistedOffset?: number
): Promise<Set<string>> {
  const startingOffset = portOffset;
  const candidates = explicit
    ? [startingOffset]
    : [startingOffset, ...candidatePortOffsets(startingOffset)];
  fs.mkdirSync(leasesRoot, { recursive: true });
  // One snapshot for all 50 candidates: `docker ps` per candidate would cost
  // seconds, and container ownership does not change mid-scan.
  const portOwners = listPortOwners();

  for (const candidate of candidates) {
    applyPortOffset(candidate);
    if (!explicit && findReservedPorts(serviceNames).length > 0) continue;
    const claimPath = path.join(leasesRoot, `${candidate}.json`);
    let release: () => Promise<void>;
    try {
      release = await acquireProcessLock(
        path.join(leasesRoot, `${candidate}.lock`),
        `port offset ${candidate}`
      );
    } catch {
      if (explicit)
        throw new Error(`KILO_PORT_OFFSET ${candidate} is being started by another worktree`);
      continue;
    }
    try {
      let claim: { identity?: string; pid?: number; session?: string } | undefined;
      try {
        claim = JSON.parse(fs.readFileSync(claimPath, 'utf8'));
      } catch {
        fs.rmSync(claimPath, { force: true });
      }
      const pendingPid = claim?.pid;
      const pending =
        typeof pendingPid === 'number' &&
        Number.isInteger(pendingPid) &&
        pendingPid > 0 &&
        typeof claim?.identity === 'string' &&
        processIdentity(pendingPid) === claim.identity;
      if ((claim?.session && sessionExists(claim.session)) || pending) {
        if (explicit)
          throw new Error(`KILO_PORT_OFFSET ${candidate} is reserved by another worktree`);
        continue;
      }
      fs.rmSync(claimPath, { force: true });

      const scan = await scanPorts(serviceNames, {
        ownProject: currentComposeProject(repoRoot, candidate),
        portOwners,
      });
      if (scan.conflicts.length > 0) {
        if (explicit) {
          throw new Error(
            [
              `Refusing to share occupied worktree service ports: ${scan.conflicts.join(', ')}.`,
              ...describeForeignPortOwners(scan.foreignInfraOwners ?? []).map(line => `  ${line}`),
              '  Stop the owning worktree or set a distinct KILO_PORT_OFFSET.',
            ].join('\n')
          );
        }
        // Moving off the offset this worktree last started on means a new
        // compose project, a new volume, and an empty database — a start that
        // looks fine and confuses later. Only infra ports carry that cost, so
        // stop and name the occupant instead of quietly reshuffling.
        const blockedInfra = scan.infraConflicts ?? [];
        if (candidate === persistedOffset && blockedInfra.length > 0) {
          throw new Error(
            [
              `Port offset ${candidate} holds this stack's database, but its infrastructure ports are taken: ${blockedInfra.join(', ')}.`,
              ...describeForeignPortOwners(scan.foreignInfraOwners ?? []).map(line => `  ${line}`),
              '  Free them and retry. To start on another offset instead — a fresh, empty',
              '  database — rerun with KILO_PORT_OFFSET=<n>.',
            ].join('\n')
          );
        }
        continue;
      }
      const temp = `${claimPath}.${process.pid}.tmp`;
      const identity = processIdentity(process.pid);
      if (!identity) throw new Error('Could not identify the port-offset starter process');
      fs.writeFileSync(
        temp,
        JSON.stringify({
          identity,
          pid: process.pid,
          repoRoot,
          session: sessionName,
        })
      );
      fs.renameSync(temp, claimPath);
      return scan.reusedHostServices;
    } finally {
      await release();
    }
  }

  applyPortOffset(startingOffset);
  throw new Error('No free worktree port offset is available');
}

async function releasePortOffsetClaims(
  repoRoot: string,
  sessionName: string,
  leasesRoot = path.join(os.tmpdir(), 'kilo-port-offset-leases'),
  lockWaitMs = 5000,
  removeClaim = (claimPath: string) => fs.rmSync(claimPath, { force: true })
): Promise<void> {
  let entries: string[];
  try {
    entries = fs.readdirSync(leasesRoot).filter(entry => /^\d+\.json$/.test(entry));
  } catch {
    return;
  }
  for (const entry of entries) {
    const offset = entry.slice(0, -5);
    let release: () => Promise<void>;
    try {
      release = await acquireProcessLock(
        path.join(leasesRoot, `${offset}.lock`),
        `port offset ${offset}`,
        lockWaitMs
      );
    } catch {
      console.warn(`Skipping busy port offset ${offset} claim; it will be reclaimed when stale`);
      continue;
    }
    try {
      const claimPath = path.join(leasesRoot, entry);
      let claim: { repoRoot?: string; session?: string };
      try {
        claim = JSON.parse(fs.readFileSync(claimPath, 'utf8'));
      } catch {
        continue;
      }
      if (claim.repoRoot === repoRoot && claim.session === sessionName) removeClaim(claimPath);
    } catch (error) {
      console.warn(
        `Could not remove port offset ${offset} claim; it will be reclaimed when stale: ${
          error instanceof Error ? error.message : error
        }`
      );
    } finally {
      try {
        await release();
      } catch (error) {
        console.warn(
          `Could not release port offset ${offset} cleanup lock: ${
            error instanceof Error ? error.message : error
          }`
        );
      }
    }
  }
}

function determineEnabledGroups(serviceNames: string[]): string[] {
  const nameSet = new Set(serviceNames);
  const enabled: string[] = [];
  for (const group of getGroups()) {
    const members = getGroupServiceNames(group.id);
    if (members.length > 0 && members.every(m => nameSet.has(m))) {
      enabled.push(group.id);
    }
  }
  return enabled;
}

const RESET = '\x1b[0m';
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const GREEN = '\x1b[32m';
const CAPTURE_TIMEOUT_MS = 30_000;

function isCaptureServiceRunning(sessionName: string, serviceName: string): boolean {
  const pane = findServicePane(sessionName, serviceName);
  return pane !== undefined && paneHasRunningService(sessionName, pane);
}

/**
 * Infra ports of `serviceNames` that a *different* compose project publishes.
 *
 * Offsets are not exclusive across worktrees: another stack's containers can
 * still hold this offset's ports after our own `dev:stop`. Docker's own error
 * ("port is already allocated") names neither the owner nor the fix.
 */
function collidingInfraPorts(repoRoot: string, serviceNames: string[]): string[] {
  const ports = serviceNames
    .filter(name => getService(name).type === 'infra')
    .map(name => getService(name).port)
    .filter(port => port > 0);
  if (ports.length === 0) return [];
  return describeForeignPortOwners(
    foreignPortOwners(ports, currentComposeProject(repoRoot, portOffset))
  );
}

/**
 * Tears down this worktree's containers at the offset it no longer uses.
 *
 * Nothing else ever names that project again — `dev/.env` is about to be
 * rewritten to the new one and `dev:stop` only downs what that file names — so
 * without this the old containers run forever, holding the old offset's ports
 * against whoever picks it up next. `down` keeps volumes, so returning to that
 * offset still finds the data.
 */
function removeStaleComposeProject(repoRoot: string, previousOffset: number | undefined): void {
  // Offset 0 is the shared default project; other checkouts may be using it.
  if (previousOffset === undefined || previousOffset <= 0 || previousOffset === portOffset) return;
  const project = currentComposeProject(repoRoot, previousOffset);
  const [cmd, cmdArgs] = buildInfraDownArgs(project);
  console.log(`${DIM}Removing containers left at offset ${previousOffset} (${project})${RESET}`);
  try {
    execFileSync(cmd, cmdArgs, { cwd: repoRoot, stdio: 'ignore' });
  } catch {
    console.warn(
      `⚠ Could not remove ${project}. Free its ports with: docker compose -p ${project} down`
    );
  }
}

export function runtimeLocalBundleEnv(value: string | undefined): {
  selected: string | undefined;
  sessionEnv: Record<string, string | undefined>;
  restartEnv: Record<string, string>;
} {
  const selected = value === undefined || value === '' ? undefined : value;
  return {
    selected,
    sessionEnv: { RUNTIME_LOCAL_BUNDLE: selected },
    restartEnv: { RUNTIME_LOCAL_BUNDLE: selected ?? '' },
  };
}

export function isRuntimeLocalBundleService(serviceName: string): boolean {
  return serviceName === 'cloud-agent-next' || serviceName === 'cloud-agent-next-http';
}

function findCloudAgentReloadTarget(
  sessionName: string,
  selection: readonly string[]
): string | undefined {
  const candidates = [
    planTunnelRestart(selection).reloadTarget,
    'cloud-agent-next',
    'cloud-agent-next-http',
  ];
  return candidates.find(
    (name): name is string => name !== undefined && findServicePane(sessionName, name) !== undefined
  );
}

async function cmdUp(args: string[], repoRoot: string): Promise<string | undefined> {
  const noAttach = args.includes('--no-attach');
  const reuseRunning = args.includes('--reuse-running');
  const withoutArg = args.findLast(arg => arg.startsWith('--without='));
  const withoutSource = withoutArg === undefined ? 'KILO_DEV_WITHOUT' : '--without';
  const without = parseServiceList(
    withoutArg === undefined ? process.env.KILO_DEV_WITHOUT : withoutArg.slice('--without='.length)
  );
  const targets = args.filter(
    arg => arg !== '--no-attach' && arg !== '--reuse-running' && !arg.startsWith('--without=')
  );

  if (!isTmuxAvailable()) {
    console.error('tmux is not installed. Install it with: brew install tmux');
    process.exit(1);
  }

  try {
    execSync('docker info', { stdio: 'ignore' });
  } catch {
    console.error('Docker is not running. Start Docker Desktop and try again.');
    process.exit(1);
  }

  if (!fs.existsSync(path.join(repoRoot, 'node_modules'))) {
    console.error('node_modules not found. Run: pnpm install');
    process.exit(1);
  }

  const envLocalPath = path.join(repoRoot, '.env.local');
  if (!fs.existsSync(envLocalPath)) {
    throw new Error('.env.local not found. Run pnpm dev:setup-env.');
  }

  // Always start core (always-on) groups; additional targets are merged in
  const coreServices = resolveGroups(getAlwaysOnGroupIds());
  const extraServices = targets.length === 0 ? [] : resolveTargets(targets);
  let serviceNames = topologicalSort([...new Set([...coreServices, ...extraServices])]);
  if (without.length > 0) {
    const exclusion = excludeServices(serviceNames, without);
    serviceNames = exclusion.serviceNames;
    if (exclusion.skipped.length > 0) {
      console.log(`${DIM}Skipping (${withoutSource}): ${exclusion.skipped.join(', ')}${RESET}`);
    }
    for (const [name, missing] of exclusion.dependents) {
      console.warn(`⚠ ${name} runs without ${missing.join(', ')}; calls to them will fail.`);
    }
  }

  const skipStripe = process.env.SKIP_STRIPE_API ?? readEnvValue(envLocalPath, 'SKIP_STRIPE_API');
  const stripeKey =
    process.env.STRIPE_SECRET_KEY ?? readEnvValue(envLocalPath, 'STRIPE_SECRET_KEY');
  if (skipStripe === 'true' || !stripeKey) {
    serviceNames = serviceNames.filter(name => name !== 'stripe');
  }
  if (serviceNames.includes('stripe')) {
    try {
      execSync('stripe --version', { stdio: 'ignore' });
    } catch {
      console.warn('⚠ stripe CLI not found on PATH — skipping Stripe webhook forwarder.');
      console.warn('  Install it with: brew install stripe/stripe-cli/stripe');
      serviceNames = serviceNames.filter(name => name !== 'stripe');
    }
  }

  const sessionName = getSessionName();
  const runtimeBundle = runtimeLocalBundleEnv(process.env.RUNTIME_LOCAL_BUNDLE);
  let sessionAlreadyRunning = sessionExists(sessionName);
  if (
    sessionAlreadyRunning &&
    !reuseRunning &&
    serviceNames.every(name => findServicePane(sessionName, name) === undefined)
  ) {
    console.log(`Session ${sessionName} has no running services — recreating it.`);
    killSession(sessionName);
    sessionAlreadyRunning = false;
  }

  // An explicit KILO_PORT_OFFSET is honored as-is. Otherwise, when the
  // hash/persisted offset's ports are held by a foreign occupant (another
  // worktree's stack, macOS AirPlay on 5000/7000), probe +100 candidate
  // offsets and take the first whose full computed port set is free. Never
  // silently share. The chosen offset is persisted before startup so later
  // port-computing commands agree even if startup is interrupted.
  const offsetIsExplicit =
    process.env.KILO_PORT_OFFSET !== undefined && process.env.KILO_PORT_OFFSET !== 'auto';
  let reusedHostServices = new Set<string>();
  if (!sessionAlreadyRunning) {
    const originalOffset = portOffset;
    // Read before the lease writes over it: it names the offset whose compose
    // project holds this worktree's containers right now.
    const previousOffset = readPersistedPortOffset(repoRoot);
    reusedHostServices = await acquirePortOffsetLease(
      serviceNames,
      offsetIsExplicit,
      repoRoot,
      sessionName,
      undefined,
      undefined,
      previousOffset
    );
    if (portOffset !== originalOffset)
      console.log(`${DIM}Auto-selected port offset ${portOffset}${RESET}`);
    // Persist before tmux or any service exists: a killed partial startup still
    // leaves every later command on the ports the children inherited.
    writePersistedPortOffset(repoRoot, portOffset);
    removeStaleComposeProject(repoRoot, previousOffset);
  }

  process.env.KILO_PORT_OFFSET = String(portOffset);

  // After the offset is final: Compose and the app env must name the same
  // database. An offset worktree runs its own containers on its own ports.
  for (const line of syncInfraEnv(repoRoot)) console.log(`${DIM}${line}${RESET}`);

  // Repeated bundle setup calls reuse a complete stack without refreshing
  // secrets or restarting live panes.
  if (sessionAlreadyRunning && reuseRunning) {
    const manifest = readManifest(repoRoot);
    const missing = await missingRunningServices(manifest, sessionName, serviceNames, {
      repoRoot,
      waitMs: 30_000,
      pollMs: 500,
    });
    if (missing.length > 0)
      throw new Error(
        `Cannot reuse session ${sessionName}; requested services are missing or stayed down for 30s: ${missing.join(', ')}. ` +
          'Do not rerun without --reuse-running while another verifier may use the stack. Retry the same command once; if it still fails, stop every shard, stop the stack, and start a fresh round.'
      );
    console.log(`Reusing running session ${sessionName} without restarting services.`);
    return noAttach ? undefined : sessionName;
  }

  const otherSessions = findOtherKiloDevSessions();
  if (otherSessions.length > 0) {
    console.warn(`⚠ Other kilo-dev sessions are running: ${otherSessions.join(', ')}`);
    if (portOffset > 0) {
      console.warn(`  This worktree uses port offset ${portOffset}`);
    } else {
      console.warn(
        '  Port conflicts are likely. Set KILO_PORT_OFFSET=auto or stop other sessions.'
      );
    }
  }

  if (portOffset > 0) {
    console.log(`${DIM}Port offset: ${portOffset} (KILO_PORT_OFFSET)${RESET}`);
  }

  const mobileEnv: Record<string, string> = {};
  if (serviceNames.includes('mobile')) {
    const host = process.env.MOBILE_DEV_HOST || detectLanIp();
    if (!host) {
      throw new Error('Could not detect LAN IP. Set MOBILE_DEV_HOST explicitly.');
    }
    Object.assign(mobileEnv, prepareMobileEnvironment(repoRoot, host).sessionEnv);
  }

  const envResult = await syncEnvVars({ repoRoot, yes: true, targets: serviceNames });
  if (!envResult.ok) {
    throw new Error('Failed to prepare required local service environment');
  }

  if (serviceNames.includes('cloud-agent-public-tunnels')) {
    try {
      execSync('cloudflared --version', { stdio: 'ignore' });
    } catch {
      console.error('cloudflared is not installed. Install it with: brew install cloudflared');
      process.exit(1);
    }
  }

  if (sessionAlreadyRunning) {
    setSessionEnvironment(sessionName, runtimeBundle.sessionEnv);
    for (const name of serviceNames) {
      const service = getService(name);
      if (service.type !== 'worker' || !findServicePane(sessionName, name)) continue;
      const outcome = await restartServiceInTmux(
        sessionName,
        name,
        isRuntimeLocalBundleService(name) ? runtimeBundle.restartEnv : undefined,
        serviceNames
      );
      if (outcome === 'gave-up') throw new Error(`${name} did not restart with refreshed secrets`);
    }
    if (Object.keys(mobileEnv).length > 0) {
      setSessionEnvironment(sessionName, mobileEnv);
      const nextjsPane = findServicePane(sessionName, 'nextjs');
      if (nextjsPane) {
        // The selection keeps the mock's CA export on the relaunched command.
        const outcome = await restartServiceInTmux(sessionName, 'nextjs', undefined, serviceNames);
        if (outcome === 'gave-up')
          throw new Error('nextjs did not restart with refreshed mobile URLs');
      }
      const mobilePane = findServicePane(sessionName, 'mobile');
      if (mobilePane) {
        const outcome = await restartServiceInTmux(sessionName, 'mobile', mobileEnv);
        if (outcome === 'gave-up')
          throw new Error('mobile did not restart with refreshed mobile URLs');
      }
    }
    if (
      serviceNames.includes('cloud-agent-public-tunnels') &&
      !findServicePane(sessionName, 'cloud-agent-public-tunnels')
    ) {
      const previous = snapshotCloudAgentPublicTunnelEnv(repoRoot);
      startServiceInTmux(sessionName, 'cloud-agent-public-tunnels', undefined, serviceNames);
      const captured = await waitForCloudAgentPublicTunnelCapture(
        repoRoot,
        previous,
        CAPTURE_TIMEOUT_MS
      );
      if (!captured) {
        throw new Error(
          'Public sandbox tunnel URLs were not captured. Check the cloud-agent-public-tunnels window.'
        );
      }
      const reloadTarget = findCloudAgentReloadTarget(sessionName, serviceNames);
      if (reloadTarget) {
        const outcome = await restartServiceInTmux(
          sessionName,
          reloadTarget,
          runtimeBundle.restartEnv,
          serviceNames
        );
        if (outcome === 'gave-up') {
          throw new Error(`${reloadTarget} did not restart with public tunnel URLs`);
        }
      }
    }
    console.log(
      noAttach
        ? `Session ${sessionName} already running.`
        : `Session ${sessionName} already running — attaching.`
    );
    return noAttach ? undefined : sessionName;
  }

  if (serviceNames.includes('kiloclaw-docker-tcp')) {
    try {
      execSync('which socat', { stdio: 'ignore' });
    } catch {
      console.error('socat is not installed. Install it with: brew install socat');
      process.exit(1);
    }
  }

  // Grafana boots fine without the token; only dashboard queries fail. Treat
  // this as advisory so devs poking around the repo don't get blocked. Check
  // .env.local in addition to the shell so the warning doesn't fire when the
  // token is set in the file (docker compose picks it up via the filtered
  // compose secrets env file built from .env.local).
  if (serviceNames.includes('grafana')) {
    const tokenFromShell = process.env.CF_AE_TOKEN;
    const tokenFromFile = readEnvValue(envLocalPath, 'CF_AE_TOKEN');
    if (!tokenFromShell && !tokenFromFile) {
      console.warn('⚠ CF_AE_TOKEN not set — Grafana will boot but AE queries will fail.');
      console.warn('  Create a CF user API token with "All accounts → Account Analytics: Read",');
      console.warn('  then add CF_AE_TOKEN=<token> to .env.local. See dev/grafana/README.md.');
    }
  }

  const hasInfra = serviceNames.some(name => getService(name).type === 'infra');
  if (hasInfra) {
    for (const line of collidingInfraPorts(repoRoot, serviceNames)) {
      console.warn(`⚠ ${line}`);
    }
    console.log(`${BOLD}Starting infrastructure…${RESET}`);
    await startInfra(repoRoot, serviceNames);
    console.log();
  }

  clearDevLogs(repoRoot);

  // Pass critical runtime env into the session so panes see this worktree's
  // values even when an existing tmux server is shared with sibling worktrees.
  const wranglerRegistryPath = getWranglerRegistryPath(repoRoot);
  const pnpmHome = process.env.PNPM_HOME;
  const processPath = process.env.PATH ?? '';
  const sessionPath =
    pnpmHome !== undefined &&
    pnpmHome !== '' &&
    !processPath.split(path.delimiter).includes(pnpmHome)
      ? `${pnpmHome}${path.delimiter}${processPath}`
      : processPath;
  const sessionEnv: Record<string, string> = {
    ...mobileEnv,
    KILO_PORT_OFFSET: String(portOffset),
    PATH: sessionPath,
    WRANGLER_REGISTRY_PATH: wranglerRegistryPath,
    RUNTIME_LOCAL_BUNDLE: runtimeBundle.selected ?? '',
  };
  if (serviceNames.includes('nextjs')) Object.assign(sessionEnv, localGitEnvelopeVars(true));
  for (const key of ['PNPM_HOME', 'COREPACK_HOME', 'npm_execpath']) {
    const value = process.env[key];
    if (value !== undefined && value !== '') {
      sessionEnv[key] = value;
    }
  }
  if (process.env.PORT !== undefined && process.env.PORT !== '') {
    sessionEnv.PORT = String(getService('nextjs').port);
  }
  const sessionNextAuthUrl = resolveSessionNextAuthUrl({
    portOffset,
    serviceNames,
    nextjsPort: getService('nextjs').port,
  });
  if (sessionNextAuthUrl !== undefined) {
    sessionEnv.NEXTAUTH_URL = sessionNextAuthUrl;
  }
  // The enriched tRPC timing line carries the client dimensions and the
  // per-call `x-kilo-request-id` that joins it with the app's client_latency
  // sample, and mobile traffic logs at 100% while other clients stay sampled.
  // Emit it in local development without an operator remembering the switch;
  // production keeps its own deployment setting.
  if (serviceNames.includes('nextjs')) {
    sessionEnv.TRPC_TIMING_LOGGING = '1';
  }
  if (process.env.DEBUG_SHOW_DEV_UI !== undefined && process.env.DEBUG_SHOW_DEV_UI !== '') {
    sessionEnv.DEBUG_SHOW_DEV_UI = process.env.DEBUG_SHOW_DEV_UI;
  }
  if (process.env.SKIP_STRIPE_API !== undefined && process.env.SKIP_STRIPE_API !== '') {
    sessionEnv.SKIP_STRIPE_API = process.env.SKIP_STRIPE_API;
  }
  if (
    process.env.NEXT_PUBLIC_POSTHOG_KEY !== undefined &&
    process.env.NEXT_PUBLIC_POSTHOG_KEY !== ''
  ) {
    sessionEnv.NEXT_PUBLIC_POSTHOG_KEY = process.env.NEXT_PUBLIC_POSTHOG_KEY;
  }
  const deletionMockEnv = resolveDeletionMockSessionEnv({
    serviceNames,
    mockPort: getService('deletion-mock').port,
  });
  if (deletionMockEnv) Object.assign(sessionEnv, deletionMockEnv);
  createSession(sessionName, sessionEnv);

  const SIDEBAR_WIDTH = 40;

  // The fake-LLM Worker is a capture service too: the public-tunnel service
  // probes it before publishing and exits if it is not answering, so it must be
  // started and ready before the tunnel capture runs.
  const captureServiceSet = new Set([
    'kiloclaw-tunnel',
    'stripe',
    'bitbucket-webhook-tunnel',
    'cloud-agent-public-tunnels',
    'fake-llm-worker',
  ]);
  const captureServices = serviceNames.filter(n => captureServiceSet.has(n));
  const authServices = serviceNames.filter(name => getService(name).group === 'local-auth');
  const otherServices = serviceNames.filter(
    n => !captureServiceSet.has(n) && !authServices.includes(n)
  );
  const startedServices: string[] = [];
  let kiloclawTunnelCaptured = true;

  for (const name of authServices) {
    startServiceInTmux(sessionName, name, sessionEnv, serviceNames);
    startedServices.push(name);
    await waitForPort(getService(name).port, name, CAPTURE_TIMEOUT_MS);
  }

  if (captureServices.length > 0) {
    const oldValues = new Map<string, string | undefined>();
    const oldMtimes = new Map<string, number | undefined>();
    if (captureServices.includes('kiloclaw-tunnel')) {
      const tunnelEnvPath = path.join(repoRoot, 'services/kiloclaw/.dev.vars');
      oldValues.set('tunnel', readEnvValue(tunnelEnvPath, 'KILOCODE_API_BASE_URL'));
      oldValues.set('checkin', readEnvValue(tunnelEnvPath, 'KILOCLAW_CHECKIN_URL'));
      oldValues.set('kilochat', readEnvValue(tunnelEnvPath, 'KILOCHAT_BASE_URL'));
      oldMtimes.set('tunnel', readEnvMtime(tunnelEnvPath));
      oldMtimes.set('checkin', readEnvMtime(tunnelEnvPath));
      oldMtimes.set('kilochat', readEnvMtime(tunnelEnvPath));
    }
    if (captureServices.includes('stripe')) {
      const stripeEnvPath = path.join(repoRoot, 'apps/web/.env.development.local');
      oldValues.set('stripe', readEnvValue(stripeEnvPath, 'STRIPE_WEBHOOK_SECRET'));
      oldMtimes.set('stripe', readEnvMtime(stripeEnvPath));
    }
    if (captureServices.includes('bitbucket-webhook-tunnel')) {
      const appEnvPath = path.join(repoRoot, 'apps/web/.env.development.local');
      oldValues.set(
        'bitbucket-webhook-tunnel',
        readEnvValue(appEnvPath, 'BITBUCKET_CODE_REVIEW_WEBHOOK_BASE_URL')
      );
      oldMtimes.set('bitbucket-webhook-tunnel', readEnvMtime(appEnvPath));
    }
    const previousPublicTunnelSnapshot = captureServices.includes('cloud-agent-public-tunnels')
      ? snapshotCloudAgentPublicTunnelEnv(repoRoot)
      : undefined;

    // Start the fake-LLM Worker and wait for it to answer before any tunnel
    // capture: the tunnels refuse to publish the fake when the guard probe
    // cannot authenticate against it.
    if (captureServices.includes('fake-llm-worker')) {
      startServiceInTmux(sessionName, 'fake-llm-worker', sessionEnv, serviceNames);
      startedServices.push('fake-llm-worker');
      await waitForPort(getService('fake-llm-worker').port, 'fake-llm-worker', CAPTURE_TIMEOUT_MS);
    }

    for (const name of captureServices) {
      if (name === 'fake-llm-worker') continue;
      startServiceInTmux(sessionName, name, sessionEnv, serviceNames);
      startedServices.push(name);
      await sleep(300);
    }

    console.log(`${BOLD}Waiting for capture services...${RESET}`);
    const waits: Promise<void>[] = [];

    if (captureServices.includes('kiloclaw-tunnel')) {
      waits.push(
        Promise.all([
          waitForEnvValueChange(
            path.join(repoRoot, 'services/kiloclaw/.dev.vars'),
            'KILOCODE_API_BASE_URL',
            oldValues.get('tunnel'),
            CAPTURE_TIMEOUT_MS,
            oldMtimes.get('tunnel'),
            () => isCaptureServiceRunning(sessionName, 'kiloclaw-tunnel')
          ),
          waitForEnvValueChange(
            path.join(repoRoot, 'services/kiloclaw/.dev.vars'),
            'KILOCLAW_CHECKIN_URL',
            oldValues.get('checkin'),
            CAPTURE_TIMEOUT_MS,
            oldMtimes.get('checkin'),
            () => isCaptureServiceRunning(sessionName, 'kiloclaw-tunnel')
          ),
          waitForEnvValueChange(
            path.join(repoRoot, 'services/kiloclaw/.dev.vars'),
            'KILOCHAT_BASE_URL',
            oldValues.get('kilochat'),
            CAPTURE_TIMEOUT_MS,
            oldMtimes.get('kilochat'),
            () => isCaptureServiceRunning(sessionName, 'kiloclaw-tunnel')
          ),
        ]).then(([gatewayReady, checkinReady, kiloChatReady]) => {
          kiloclawTunnelCaptured = gatewayReady && checkinReady && kiloChatReady;
          if (kiloclawTunnelCaptured) {
            console.log('  KiloClaw tunnel URLs captured');
            return;
          }

          if (!gatewayReady) {
            console.warn(
              '  KILOCODE_API_BASE_URL not captured after 30s - kiloclaw startup will wait for a retry'
            );
          }
          if (!checkinReady) {
            console.warn(
              '  KILOCLAW_CHECKIN_URL not captured after 30s - kiloclaw startup will wait for a retry'
            );
          }
          if (!kiloChatReady) {
            console.warn(
              '  KILOCHAT_BASE_URL not captured after 30s - kiloclaw startup will wait for a retry'
            );
          }
        })
      );
    }

    if (captureServices.includes('stripe')) {
      waits.push(
        waitForEnvValueChange(
          path.join(repoRoot, 'apps/web/.env.development.local'),
          'STRIPE_WEBHOOK_SECRET',
          oldValues.get('stripe'),
          CAPTURE_TIMEOUT_MS,
          oldMtimes.get('stripe'),
          () => isCaptureServiceRunning(sessionName, 'stripe')
        ).then(ready => {
          if (ready) {
            console.log('  Stripe webhook secret captured');
          } else {
            console.warn('  Stripe secret not captured after 30s - check stripe window');
          }
        })
      );
    }

    if (captureServices.includes('bitbucket-webhook-tunnel')) {
      waits.push(
        waitForEnvValueChange(
          path.join(repoRoot, 'apps/web/.env.development.local'),
          'BITBUCKET_CODE_REVIEW_WEBHOOK_BASE_URL',
          oldValues.get('bitbucket-webhook-tunnel'),
          CAPTURE_TIMEOUT_MS,
          oldMtimes.get('bitbucket-webhook-tunnel'),
          () => isCaptureServiceRunning(sessionName, 'bitbucket-webhook-tunnel')
        ).then(ready => {
          if (ready) {
            console.log('  Bitbucket webhook tunnel URL captured');
          } else {
            console.warn(
              '  Bitbucket webhook tunnel URL not captured after 30s - check bitbucket-webhook-tunnel window'
            );
          }
        })
      );
    }

    if (previousPublicTunnelSnapshot) {
      waits.push(
        waitForCloudAgentPublicTunnelCapture(
          repoRoot,
          previousPublicTunnelSnapshot,
          CAPTURE_TIMEOUT_MS
        ).then(captured => {
          if (captured) {
            console.log('  Public sandbox tunnel URLs captured');
          } else {
            console.warn(
              '  Public sandbox tunnel URLs not captured after 30s - check cloud-agent-public-tunnels window'
            );
          }
        })
      );
    }

    await Promise.all(waits);
    console.log();
  }

  const skippedServices: string[] = [];
  for (const name of otherServices) {
    if (reusedHostServices.has(name)) {
      console.log(`Reusing host ${name} on ${getService(name).port}`);
      startedServices.push(name);
      continue;
    }
    const dependsOnKiloclaw = getService(name).dependsOn.includes('kiloclaw');
    if (!kiloclawTunnelCaptured && (name === 'kiloclaw' || dependsOnKiloclaw)) {
      skippedServices.push(name);
      continue;
    }

    startServiceInTmux(sessionName, name, sessionEnv, serviceNames);
    startedServices.push(name);
    await sleep(300);
  }

  if (skippedServices.length > 0) {
    console.warn(
      `Skipped startup for ${skippedServices.join(', ')} until KILOCODE_API_BASE_URL, KILOCLAW_CHECKIN_URL, and KILOCHAT_BASE_URL are captured.`
    );
    console.warn('Start or restart these services after the tunnel URL is ready.');
  }

  // Join the preferred service's pane into window 0 as pane 1 (right column).
  // join-pane moves the pane process — no ghost shells.
  let initialViewedService = '';
  if (startedServices.length > 0) {
    const preferred = startedServices.includes('nextjs') ? 'nextjs' : startedServices[0];
    const windows = listWindows(sessionName);
    const preferredWin = windows.find(w => w.name === preferred);
    if (preferredWin) {
      joinPane(sessionName, preferredWin.index, 0, 0, 0, 'h');
      initialViewedService = preferred;
    }
  } else {
    // No services — create an empty right pane so window 0 has a split
    splitWindowHorizontal(sessionName, 0);
  }

  // Use main-vertical layout so the sidebar stays at SIDEBAR_WIDTH even after terminal resizes.
  setMainLeftLayout(sessionName, 0, SIDEBAR_WIDTH);

  enablePaneBorders(sessionName, 0);
  if (initialViewedService) {
    setPaneTitle(sessionName, 0, 1, initialViewedService);
  }

  const enabledGroupIds = determineEnabledGroups(startedServices);
  const dashboardArgs = [
    JSON.stringify(startedServices),
    initialViewedService,
    JSON.stringify(enabledGroupIds),
  ];
  const dashboardCmd = `node --import tsx dev/local/dashboard.tsx ${dashboardArgs.map(a => JSON.stringify(a)).join(' ')}`;
  sendKeys(sessionName, 0, dashboardCmd, 0);

  selectPane(sessionName, 0, 0);
  selectWindow(sessionName, 0);

  writeManifest(repoRoot, sessionName, wranglerRegistryPath, startedServices);

  console.log(
    `${GREEN}Started ${startedServices.length} services in session ${sessionName}${RESET}`
  );
  return noAttach ? undefined : sessionName;
}

type ServiceStatus = 'up' | 'down';

type StatusEntry = {
  name: string;
  port: number;
  status: ServiceStatus;
  group: string;
};

function writeManifest(
  repoRoot: string,
  sessionName: string,
  wranglerRegistryPath: string,
  serviceNames: string[]
): void {
  const manifest: Manifest = {
    session: sessionName,
    portOffset,
    wranglerRegistryPath,
    services: serviceNames.map(name => {
      const svc = getService(name);
      const port = name === 'nextjs' ? (readNextjsDevPort(repoRoot) ?? svc.port) : svc.port;
      return { name, port, group: svc.group, type: svc.type };
    }),
  };
  fs.writeFileSync(manifestPath(repoRoot), JSON.stringify(manifest, null, 2));
}

async function missingRunningServices(
  manifest: Manifest | undefined,
  sessionName: string,
  requested: string[],
  checks: {
    repoRoot?: string;
    findPane?: typeof findServicePane;
    isPaneRunning?: typeof paneHasRunningService;
    probe?: typeof probePort;
    waitMs?: number;
    pollMs?: number;
  } = {}
): Promise<string[]> {
  if (manifest?.session !== sessionName) return requested;
  const entries = new Map(
    manifest.services.flatMap(service =>
      typeof service?.name === 'string' ? [[service.name, service] as const] : []
    )
  );
  const findPane = checks.findPane ?? findServicePane;
  const isPaneRunning = checks.isPaneRunning ?? paneHasRunningService;
  const probe = checks.probe ?? probePort;
  const repoRoot = checks.repoRoot ?? process.cwd();
  const missing = requested.filter(name => getService(name).type !== 'infra' && !entries.has(name));
  let pending = requested.filter(name => getService(name).type === 'infra' || entries.has(name));
  const check = async (names: string[]): Promise<string[]> => {
    const down = await Promise.all(
      names.map(async name => {
        const service = getService(name);
        if (service.type === 'infra') return service.port <= 0 || !(await probe(service.port));
        const entry = entries.get(name);
        if (!entry) return true;
        const port =
          name === 'nextjs'
            ? (readNextjsDevPort(repoRoot) ?? entry.port ?? service.port)
            : (entry.port ?? service.port);
        if (name === 'kiloclaw-docker-tcp') return !(await probeDockerApi(port));
        const pane = findPane(sessionName, name);
        if (!pane) return true;
        return port === 0 ? !isPaneRunning(sessionName, pane) : !(await probe(port));
      })
    );
    return names.filter((_, index) => down[index]);
  };
  const deadline = Date.now() + (checks.waitMs ?? 0);
  while (pending.length > 0) {
    pending = await check(pending);
    if (pending.length === 0 || Date.now() >= deadline) break;
    await sleep(checks.pollMs ?? 100);
  }
  return [...missing, ...pending];
}

function readNextjsDevPort(repoRoot: string): number | undefined {
  try {
    const raw = fs.readFileSync(path.join(repoRoot, '.dev-port'), 'utf-8').trim();
    const port = Number(raw);
    if (Number.isInteger(port) && port > 0 && port <= 65535) return port;
  } catch {
    return undefined;
  }
  return undefined;
}

function getManifestEntry(
  manifest: Manifest | undefined,
  serviceName: string
): ManifestEntry | undefined {
  return manifest?.services.find(entry => entry.name === serviceName);
}

/**
 * Liveness for a service that listens on no port (tunnels, stripe).
 *
 * `pane_current_command` used to answer this and reported `zsh` — the start
 * wrapper — as "not running" while the service was alive. For tunnels the
 * captured public URL is the source of truth: cloudflared stays in the pane
 * tree while it retries a hostname that no longer resolves. Stripe and a
 * tunnel that has not captured yet fall back to the process tree.
 */
async function isPortlessServiceUp(
  repoRoot: string,
  sessionName: string,
  serviceName: string,
  pane: PaneInfo
): Promise<boolean> {
  return isPortlessServiceHealthy(repoRoot, serviceName, paneHasRunningService(sessionName, pane));
}

function resolvedDefaultPorts(offset: number): Record<string, number> {
  const originalOffset = portOffset;
  try {
    if (offset !== originalOffset) {
      applyPortOffset(offset);
    }
    const ports: Record<string, number> = {};
    for (const [name, port] of getPortMap()) {
      if (port > 0) ports[name] = port;
    }
    return ports;
  } finally {
    if (portOffset !== originalOffset) {
      applyPortOffset(originalOffset);
    }
  }
}

async function cmdStatus(repoRoot: string, isJson = false): Promise<void> {
  const sessionName = getSessionName();
  const manifest = readManifest(repoRoot);
  const activeManifest = manifest?.session === sessionName ? manifest : undefined;
  const statusPortOffset = activeManifest?.portOffset ?? portOffset;
  const defaultPorts = resolvedDefaultPorts(statusPortOffset);
  if (!sessionExists(sessionName)) {
    if (isJson) {
      console.log(
        JSON.stringify({
          session: sessionName,
          portOffset: statusPortOffset,
          services: [],
          defaultPorts,
        })
      );
    } else {
      console.log('No dev session running');
    }
    return;
  }

  const runningServices = [...services.keys()].flatMap(name => {
    const pane = findServicePane(sessionName, name);
    return pane ? [{ name, pane }] : [];
  });
  if (runningServices.length === 0) {
    if (isJson) {
      console.log(
        JSON.stringify({
          session: sessionName,
          portOffset: statusPortOffset,
          services: [],
          defaultPorts,
        })
      );
    } else {
      console.log('No services running');
    }
    return;
  }

  const entries: StatusEntry[] = await Promise.all(
    runningServices.map(async ({ name, pane }): Promise<StatusEntry> => {
      const svc = getService(name);
      const manifestEntry = getManifestEntry(activeManifest, name);
      const port =
        name === 'nextjs'
          ? (readNextjsDevPort(repoRoot) ?? manifestEntry?.port ?? svc.port)
          : (manifestEntry?.port ?? svc.port);
      const isUp =
        port === 0
          ? await isPortlessServiceUp(repoRoot, sessionName, name, pane)
          : await probePort(port);
      const status: ServiceStatus = isUp ? 'up' : 'down';
      return {
        name,
        port,
        status,
        group: manifestEntry?.group ?? svc.group,
      };
    })
  );

  // A foreign compose project on our infra ports is why an infra service reads
  // down here and why the next dev:start fails on "port already allocated".
  const warnings = collidingInfraPorts(
    repoRoot,
    runningServices.map(service => service.name)
  );

  if (isJson) {
    const result = {
      session: sessionName,
      portOffset: statusPortOffset,
      services: entries,
      defaultPorts,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
    console.log(JSON.stringify(result));
    return;
  }

  const nameWidth = Math.max(...entries.map(e => e.name.length), 8);
  const portWidth = 6;
  console.log(`${'SERVICE'.padEnd(nameWidth)}  PORT    STATUS`);
  for (const e of entries) {
    const portStr = e.port > 0 ? `:${e.port}` : 'n/a';
    console.log(`${e.name.padEnd(nameWidth)}  ${portStr.padEnd(portWidth)}  ${e.status}`);
  }
  for (const line of warnings) console.warn(`⚠ ${line}`);
}

// Metro's jest-haste-map cache ($TMPDIR/metro-file-map-*) persists per project
// root across dependency relayouts and then serves stale module instances
// (deterministic white screen + metroRequire stack overflow). Clearing this
// worktree's file-map on every mobile restart makes the recovery automatic.
function clearStaleMetroFileMaps(repoRoot: string): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(os.tmpdir());
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.startsWith('metro-file-map-')) continue;
    const full = path.join(os.tmpdir(), entry);
    try {
      if (!fs.statSync(full).isFile()) continue;
      if (!fs.readFileSync(full).includes(repoRoot)) continue;
      fs.rmSync(full, { force: true });
      console.log(`Cleared stale Metro file-map ${entry}`);
    } catch {
      // Another worktree's file or a race with Metro — leave it.
    }
  }
}

/**
 * Print the exact command that starts a service, env prefix included.
 *
 * Typing a bare `pnpm run dev` in a service pane is not a restart: worker
 * commands carry `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_*`, without
 * which wrangler dials the default :5432 — another worktree's postgres, or
 * nothing. Prefer `dev:restart`; use this when the pane must be driven by hand.
 */
function cmdStartCommand(serviceName: string, repoRoot: string): void {
  if (!services.has(serviceName)) {
    console.error(`Unknown service: ${serviceName}`);
    process.exit(1);
  }
  const svc = getService(serviceName);
  if (svc.type === 'infra') {
    console.error(`${serviceName} is an infrastructure service; use docker compose`);
    process.exit(1);
  }

  // The printed line bakes in ports and the Hyperdrive URLs of *this* offset.
  // Printing a line for a different stack than the one running would recreate
  // the bug this command exists to prevent, so refuse instead.
  const manifest = readManifest(repoRoot);
  if (manifest && manifest.portOffset !== portOffset) {
    console.error(
      `Port offset mismatch: this shell resolves ${portOffset}, the running stack uses ${manifest.portOffset}.\n` +
        `Re-run with KILO_PORT_OFFSET=${manifest.portOffset} to print the command for the running stack.`
    );
    process.exit(1);
  }

  // `pnpm --filter {./dir}` resolves the filter against the cwd, so the repo
  // root has to be explicit; commands that already cd into the service dir
  // must not be prefixed twice.
  // The selection the stack recorded carries the mock's CA export
  // (`serviceCommand`), so a pane driven by this line behaves like the pane the
  // stack started. A missing or empty manifest falls back to the always-on
  // core selection, and the downgrade is worth a line on stderr because a
  // narrowed start would differ from it.
  const selection = restartSelection(repoRoot);
  if (manifestServiceNames(manifest)?.length !== selection.length) {
    console.error(
      `No usable manifest in dev/logs — derived the command from the always-on core selection. ` +
        `If this stack started with --without, run it from the stack's own pane instead.`
    );
  }
  const command = buildStartCommand(serviceName, selection);
  console.log(command.startsWith('cd ') ? command : `cd ${shellQuote(repoRoot)} && ${command}`);
}

async function cmdRestart(serviceName: string, repoRoot: string): Promise<void> {
  if (!services.has(serviceName)) {
    console.error(`Unknown service: ${serviceName}`);
    process.exit(1);
  }

  const svc = getService(serviceName);
  if (svc.type === 'infra') {
    console.error(`dev:restart does not support infrastructure service: ${serviceName}`);
    process.exit(1);
  }

  const sessionName = getSessionName();
  if (!sessionExists(sessionName)) {
    console.error('No dev session running');
    process.exit(1);
  }

  const pane = findServicePane(sessionName, serviceName);
  if (!pane) {
    console.error(`Service ${serviceName} is not running`);
    process.exit(1);
  }

  const runtimeBundle = runtimeLocalBundleEnv(process.env.RUNTIME_LOCAL_BUNDLE);
  setSessionEnvironment(sessionName, runtimeBundle.sessionEnv);

  let restartEnv: Record<string, string> | undefined;
  if (serviceName === 'mobile') {
    const host = process.env.MOBILE_DEV_HOST || detectLanIp();
    if (!host) throw new Error('Could not detect LAN IP. Set MOBILE_DEV_HOST explicitly.');
    restartEnv = prepareMobileEnvironment(repoRoot, host).sessionEnv;
    setSessionEnvironment(sessionName, restartEnv);
    clearStaleMetroFileMaps(repoRoot);
  } else if (isRuntimeLocalBundleService(serviceName)) {
    restartEnv = runtimeBundle.restartEnv;
  }

  const previousTunnels =
    serviceName === 'cloud-agent-public-tunnels'
      ? snapshotCloudAgentPublicTunnelEnv(repoRoot)
      : undefined;

  console.log(`Restarting ${serviceName} (waiting for the old process to shut down)...`);
  // The relaunch and any recreate rebuild the command from the selection, so it
  // has to be the one the stack started with. A missing or empty manifest falls
  // back to the always-on core group — visible on stderr, because a start narrowed with
  // `--without` would rebuild a wider command than it ran.
  const manifest = readManifest(repoRoot);
  const selection = restartSelection(repoRoot);
  if (manifestServiceNames(manifest)?.length !== selection.length) {
    console.error(
      `No usable manifest in dev/logs — rebuilding ${serviceName} from the always-on core selection.`
    );
  }
  const outcome = await restartServiceInTmux(sessionName, serviceName, restartEnv, selection);
  if (outcome === 'gave-up') {
    console.error(`${serviceName} did not shut down in time; not relaunched`);
    process.exit(1);
  }
  console.log(`Restarted ${serviceName}`);

  if (previousTunnels === undefined) return;
  console.log('Waiting for new public tunnel URLs...');
  const captured = await waitForCloudAgentPublicTunnelCapture(
    repoRoot,
    previousTunnels,
    CAPTURE_TIMEOUT_MS
  );
  if (!captured) {
    console.warn(
      'Public tunnel URLs were not recaptured. cloud-agent-next still has the previous WORKER_URL.'
    );
    return;
  }
  const reloadTarget = findCloudAgentReloadTarget(sessionName, selection);
  if (reloadTarget === undefined) return;
  console.log(`Reloading ${reloadTarget} with the new tunnel URLs...`);
  const workerOutcome = await restartServiceInTmux(
    sessionName,
    reloadTarget,
    runtimeBundle.restartEnv,
    selection
  );
  if (workerOutcome === 'gave-up') {
    console.warn(`${reloadTarget} did not restart with the new tunnel URLs`);
    return;
  }
  console.log(`Reloaded ${reloadTarget}`);
}

function cmdCapture(serviceName: string, linesArg: string | undefined): void {
  if (!services.has(serviceName)) throw new Error(`Unknown service: ${serviceName}`);
  const lines = linesArg === undefined ? 200 : Number(linesArg);
  if (!Number.isInteger(lines) || lines < 1 || lines > 10_000) {
    throw new Error(`Invalid line count: ${linesArg}`);
  }
  process.stdout.write(captureServicePane(getSessionName(), serviceName, lines));
}

function cmdCaptureFollow(serviceName: string, outputPath?: string): void {
  if (!services.has(serviceName)) throw new Error(`Unknown service: ${serviceName}`);
  const logPath = path.join(findRepoRoot(), 'dev', 'logs', `${serviceName}.log`);
  if (outputPath === undefined) {
    pipeServicePane(getSessionName(), serviceName, buildLogPipeCommand(logPath));
    console.log(`Stopped continuous capture for ${serviceName}`);
    return;
  }
  const resolved = path.resolve(outputPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.closeSync(fs.openSync(resolved, 'a'));
  pipeServicePane(getSessionName(), serviceName, buildFollowLogPipeCommand(logPath, resolved));
  console.log(`Capturing ${serviceName} continuously to ${resolved}`);
}

async function cmdStop(repoRoot: string, force: boolean): Promise<void> {
  const sessionName = getSessionName();

  if (sessionExists(sessionName)) {
    killSession(sessionName);
    console.log(`Killed tmux session ${sessionName}`);
  }
  await releasePortOffsetClaims(repoRoot, sessionName);

  // A worktree that published dev/.env owns its Compose project, so its
  // containers are nobody else's — always tear them down. Without that file the
  // worktree shares the default project, and a teardown would drop another
  // worktree's database connections; skip it while siblings are active.
  const ownsComposeProject = fs.existsSync(path.join(repoRoot, 'dev', '.env'));
  const otherSessions = ownsComposeProject ? [] : findOtherKiloDevSessions();
  if (otherSessions.length > 0 && !force) {
    console.log(
      `Leaving Docker infrastructure running (other sessions active: ${otherSessions.join(', ')})`
    );
    console.log('  Pass --force to tear down shared containers anyway.');
  } else {
    console.log('Stopping Docker infrastructure…');
    try {
      const [cmd, args] = buildInfraDownArgs();
      execFileSync(cmd, args, { cwd: repoRoot, stdio: 'inherit' });
    } catch {
      // Nothing running is the common case and harmless. A real failure leaves
      // containers holding this offset's ports with the claim already released,
      // so say so instead of reporting a clean stop.
      console.warn(
        '⚠ docker compose down did not complete — containers may still hold this offset.'
      );
      console.warn('  Check with: docker compose -f dev/docker-compose.yml ps');
    }
  }

  console.log(`${GREEN}All services stopped.${RESET}`);
}

async function cmdEnv(args: string[], repoRoot: string): Promise<void> {
  const check = args.includes('--check') || args.includes('check');
  const missingSecretsOnly = args.includes('--missing-secrets-only');

  // Runs before the sync: worker and Next.js env values are derived from this
  // worktree's ports, and a fresh worktree has published none yet.
  if (!check) {
    for (const line of syncInfraEnv(repoRoot)) console.log(line);
  }

  const yes = args.includes('--yes') || args.includes('-y');
  const targets = args.filter(a => !a.startsWith('-') && a !== 'check');

  const result = await syncEnvVars({
    repoRoot,
    check,
    missingSecretsOnly,
    yes,
    targets: targets.length > 0 ? targets : undefined,
  });

  if (!result.ok) {
    process.exit(1);
  }
}

function printUsage(): void {
  console.log(`
Usage:
  dev:start [--no-attach] [--reuse-running] [--without=a,b] [targets...]
                          Start services (default: core)
                          --reuse-running never restarts an existing complete stack
                          --without skips the named services (default: $KILO_DEV_WITHOUT;
                          --without= starts everything)
  dev:stop [--force]      Stop all services (skips shared Docker infra if
                          other kilo-dev sessions are running; --force overrides)
  dev:status [--json]     Show running services and their ports
  dev:restart <service>   Restart a running service
  dev:start-command <service>
                          Print the full start command (env prefix included) for
                          driving a service pane by hand
  dev:capture <service> [lines]
                          Capture a service pane wherever the dashboard moved it
  dev:capture <service> --follow <file>
  dev:capture <service> --stop-follow
                          Start or stop continuous capture on the resolved pane
  dev:env [targets...]    Sync env vars (.dev.vars + .env.development.local)
  dev:env --check         Validate env vars (CI mode)
  dev:env -y              Sync without confirmation
  dev:env --missing-secrets-only
                          Create missing Secrets Store entries without refreshing existing ones

Targets: app, agents, code-review, security-agent, mobile, all, or any service/group name
Multiple targets can be specified: dev:start kiloclaw security-agent`);
}

async function main() {
  const args = process.argv.slice(2);
  const command = args[0];
  const repoRoot = findRepoRoot();

  switch (command) {
    case 'up':
      {
        const sessionToAttach = await withProcessLockAsync(
          path.join(repoRoot, 'dev', 'logs', 'start.lock'),
          'dev:start',
          () => cmdUp(args.slice(1), repoRoot),
          1_200_000
        );
        if (sessionToAttach) {
          if (process.stdin.isTTY) {
            attachSession(sessionToAttach);
          } else {
            // tmux needs a controlling terminal; without one `attach-session`
            // exits non-zero and the started services look like a failed start.
            console.log(
              `Not a TTY; services are running. Attach with: tmux attach -t ${sessionToAttach}`
            );
          }
        }
      }
      break;
    case 'stop':
      await withProcessLockAsync(
        path.join(repoRoot, 'dev', 'logs', 'start.lock'),
        'dev:start/stop',
        () => cmdStop(repoRoot, args.includes('--force') || args.includes('-f')),
        1_200_000
      );
      break;
    case 'status':
      await cmdStatus(repoRoot, args.includes('--json'));
      break;
    case 'restart': {
      const serviceName = args[1];
      if (!serviceName) {
        console.error('Usage: dev:restart <service>');
        process.exit(1);
      }
      await cmdRestart(serviceName, repoRoot);
      break;
    }
    case 'start-command': {
      const serviceName = args[1];
      if (!serviceName) {
        console.error('Usage: dev:start-command <service>');
        process.exit(1);
      }
      cmdStartCommand(serviceName, repoRoot);
      break;
    }
    case 'capture': {
      const serviceName = args[1];
      if (!serviceName)
        throw new Error('Usage: dev:capture <service> [lines|--follow <file>|--stop-follow]');
      if (args[2] === '--follow') {
        if (!args[3] || args.length !== 4)
          throw new Error('Usage: dev:capture <service> --follow <file>');
        cmdCaptureFollow(serviceName, args[3]);
      } else if (args[2] === '--stop-follow') {
        if (args.length !== 3) throw new Error('Usage: dev:capture <service> --stop-follow');
        cmdCaptureFollow(serviceName);
      } else {
        if (args.length > 3) throw new Error('Usage: dev:capture <service> [lines]');
        cmdCapture(serviceName, args[2]);
      }
      break;
    }
    case 'env':
      await cmdEnv(args.slice(1), repoRoot);
      break;
    default:
      if (command) {
        console.error(`Unknown command: ${command}`);
      }
      printUsage();
      process.exit(1);
  }
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);
if (isMain) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}

export {
  acquirePortOffsetLease,
  findPortConflicts,
  missingRunningServices,
  releasePortOffsetClaims,
  resolvedDefaultPorts,
};
