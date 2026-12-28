import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ANDROID_PACKAGE_NAME,
  ANDROID_PLAY_INTEGRITY_CERT_FINGERPRINTS,
  androidReleaseWebAuthnOrigins,
} from '@kilocode/app-shared/universal-links';
import { LOCAL_STS_ISSUER, STS_ISSUERS } from '@kilocode/sts-contracts';
import {
  BENCHMARK_BOT,
  BENCHMARK_BOT_SCOPES,
  BITBUCKET_CODE_REVIEW_SCOPES,
  SANDBOX_V1_SCOPES,
  GATEWAY_CI_BOTS,
  KILO_CI_BOT_PAYER_ORGANIZATION_ID,
  RETIRED_GATEWAY_CI_BOT_WORKLOADS,
  UTS_BOT_TOKEN_MINT_WORKLOADS,
  UTS_MINT_DEPLOYMENTS,
  readSandboxV1Allowlist,
  type UtsEnvironment,
  utsScopeEntry,
  UTS_ENDPOINTS,
} from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { experimental_readRawConfig } from 'wrangler';
import { webAuthnRelatedOrigins } from '../../../../apps/web/src/lib/auth/webauthn-related-origins';
import {
  BUNDLED_PRODUCTION_CONTINUITY_SELECTOR,
  importContinuityFor,
} from '../../src/subjects/import-continuity';
import {
  FEED_CONFIG,
  FEED_E2E_CONFIG,
  FEED_MAX_LOG_SAMPLING_RATE,
  FEED_TEST_CONFIG,
  feedCompatibilityParityProblems,
  JOSE_UNHANDLED_REJECTION_DATE,
  JOSE_UNHANDLED_REJECTION_FLAG,
  MINT_CONFIG,
  MINT_DEV_CONFIG,
  MINT_TEST_CONFIG,
  parseWorkerConfig,
  repoRoot,
  TICKET_REDEEMER_BINDINGS,
  utsConfigProblems,
  workerConfigPaths,
  workerConfigProblems,
  type WorkerConfig,
} from './worker-configs';
import { webClientKeys } from '../../src/bff/client-auth';
import { botTokenPolicies } from '../../src/bot-token/policy';
import { workflowTokenPolicies, workflowTokenPoliciesFor } from '../../src/workflow-grants/policy';
import {
  CLOUDFLARE_ACCOUNT_ID,
  HYPERDRIVE_CONFIG_IDS,
  IMPORT_HYPERDRIVE_CONFIG_IDS,
  OPERATOR_HYPERDRIVE_CONFIG_IDS,
} from '../../src/rotation/config';
import { TICKET_REDEEMERS } from '../../src/tickets/routes';

/**
 * Reads a config with Wrangler's own JSON, JSONC and TOML parser, the one a deploy uses. It lives
 * in this test file because wrangler's published types re-export from `@cloudflare/workers-utils`,
 * which wrangler does not ship, so type-aware lint sees the function as `error` typed everywhere
 * but `*.test.ts` (as in services/sts/test/repo).
 */
const readWorkerConfig = (path: string) =>
  parseWorkerConfig(path, experimental_readRawConfig({ config: join(repoRoot, path) }).rawConfig);

const repoConfigs = () => workerConfigPaths(repoRoot).map(readWorkerConfig);
const configAt = (path: string) => readWorkerConfig(path);

const NO_TRACES = { observability: { enabled: true, traces: { enabled: false } } };

const consumer = (raw: Record<string, unknown>, path = 'services/consumer/wrangler.jsonc') =>
  parseWorkerConfig(path, { name: 'consumer', ...NO_TRACES, ...raw });

/** The repository's own UTS configs, with `edit` applied to the feed config. */
function withFeed(edit: (raw: Record<string, unknown>) => Record<string, unknown>): WorkerConfig[] {
  const feed = configAt(FEED_CONFIG);
  return [
    configAt(MINT_CONFIG),
    parseWorkerConfig(FEED_CONFIG, edit(structuredClone(feed.config))),
  ];
}

const mintBinding = (service: string, caller: string) => ({
  binding: 'UTS_MINT',
  service,
  entrypoint: 'SignerKeys',
  props: { caller },
});

describe('repository Worker configs', () => {
  it('uses the same Sandbox rollout in the issuer and the receiving Worker', () => {
    const schema = z.object({ vars: z.object({ SANDBOX_V1_ENABLED_IDS: z.string().optional() }) });
    const read = (path: string) =>
      readSandboxV1Allowlist(schema.parse(configAt(path).config).vars.SANDBOX_V1_ENABLED_IDS);
    const issuer = read(MINT_CONFIG);
    const receiver = read('services/cloud-agent-next/wrangler.jsonc');
    expect(issuer.any).toBe(receiver.any);
    if (!issuer.any) {
      expect(issuer.ids.size).toBe(receiver.ids.size);
      expect([...issuer.ids].every(id => receiver.ids.has(id))).toBe(true);
    }
  });

  it('reach UTS only the way the rules allow', () => {
    expect(workerConfigProblems(repoConfigs())).toEqual([]);
  });

  it('keep the two UTS Workers as configured: names, eu jurisdiction, placement, no traces', () => {
    expect(utsConfigProblems(repoConfigs())).toEqual([]);
  });

  it('deploy the mint Worker under exactly the names @kilocode/uts-contracts exports', () => {
    expect(UTS_MINT_DEPLOYMENTS).toEqual({
      production: 'uts',
      development: 'uts-local',
    });
    const mint = z.object({ name: z.string() }).parse(configAt(MINT_CONFIG).config);
    const dev = z.object({ name: z.string() }).parse(configAt(MINT_DEV_CONFIG).config);
    expect([mint.name, dev.name]).toEqual([
      UTS_MINT_DEPLOYMENTS.production,
      UTS_MINT_DEPLOYMENTS.development,
    ]);
  });
});

describe('UTS Durable Object classes', () => {
  it('fail a config outside the mint Worker that names the signer, key-set shard or feed class', () => {
    for (const className of ['UtsSignerDO', 'UtsKeySetDO', 'UtsFeedDO']) {
      const problems = workerConfigProblems([
        consumer({ durable_objects: { bindings: [{ name: 'OBJECTS', class_name: className }] } }),
      ]);
      expect(problems).toEqual([
        expect.stringContaining(`names UTS Durable Object class ${className}`),
      ]);
    }
  });

  it('fail a config that names the signer class in an env block or a preview', () => {
    const objects = {
      durable_objects: { bindings: [{ name: 'SIGNER', class_name: 'UtsSignerDO' }] },
    };
    expect(workerConfigProblems([consumer({ env: { dev: objects } })])).toHaveLength(1);
    expect(workerConfigProblems([consumer({ previews: objects })])).toHaveLength(1);
  });

  it('fail the feed Worker binding the signer class', () => {
    const problems = workerConfigProblems(
      withFeed(raw => ({
        ...raw,
        durable_objects: {
          bindings: [{ name: 'SIGNER', class_name: 'UtsSignerDO', script_name: 'uts' }],
        },
      }))
    );
    expect(problems).toEqual([expect.stringContaining('only services/uts/wrangler.jsonc')]);
  });

  it('fail any reference to a UTS script by name', () => {
    const references = [
      {
        durable_objects: {
          bindings: [{ name: 'X', class_name: 'Other', script_name: 'uts-local' }],
        },
      },
      { workflows: [{ binding: 'W', name: 'w', class_name: 'W', script_name: 'uts' }] },
      { tail_consumers: [{ service: 'uts-feed' }] },
      {
        migrations: [
          { tag: 'v1', transferred_classes: [{ from: 'A', from_script: 'uts', to: 'B' }] },
        ],
      },
      { exports: { A: { transfer_from: 'uts' } } },
    ];
    for (const raw of references) {
      expect(workerConfigProblems([consumer(raw)])).toEqual([
        expect.stringContaining('UTS classes and handlers are internal'),
      ]);
    }
  });
});

describe('the SignerKeys and FeedReads entrypoints', () => {
  it('fails any other config that binds the mint Worker, at any entrypoint', () => {
    for (const binding of [
      mintBinding('uts', 'consumer'),
      { binding: 'UTS', service: 'uts-local' },
      mintBinding('uts-local', 'uts-feed-local'),
      { ...mintBinding('uts', 'consumer'), entrypoint: 'FeedReads' },
    ]) {
      expect(workerConfigProblems([consumer({ services: [binding] })])).toEqual([
        expect.stringContaining('only the feed Worker may'),
      ]);
    }
  });

  it('fails a feed config that does not bind SignerKeys and FeedReads once each', () => {
    const configs = repoConfigs().filter(worker => worker.path !== FEED_CONFIG);
    const feed = configAt(FEED_CONFIG);
    const signerKeysOnly = parseWorkerConfig(FEED_CONFIG, {
      ...feed.config,
      services: [mintBinding('uts', 'uts-feed')],
    });
    expect(utsConfigProblems([...configs, signerKeysOnly])).toEqual([
      expect.stringContaining('(top level): binds the mint Worker at SignerKeys; expected'),
    ]);
  });
});

describe('Session Sync TicketRedeemer bindings', () => {
  const path = 'services/session-sync/wrangler.jsonc';
  const binding = {
    binding: 'UTS_TICKETS',
    service: 'uts',
    entrypoint: 'TicketRedeemer',
    props: { caller: 'session-sync' },
  };
  const local = { ...binding, service: 'uts-local', props: { caller: 'session-sync-local' } };

  it('limits the entrypoint to the reviewed production and local blocks', () => {
    expect(
      workerConfigProblems([
        consumer(
          {
            name: 'session-sync',
            services: [binding],
            env: { local: { name: 'session-sync-local', services: [local] } },
          },
          path
        ),
      ])
    ).toEqual([]);
    expect(
      workerConfigProblems([
        consumer({ name: 'session-sync', services: [binding] }, 'services/other/wrangler.jsonc'),
      ])
    ).toEqual([expect.stringContaining('only the feed Worker may')]);
    for (const raw of [
      { services: [{ ...binding, entrypoint: 'FeedReads' }] },
      { services: [{ ...binding, service: 'other' }] },
      { services: [{ ...binding, environment: 'local' }] },
      { services: [{ ...binding, props: { caller: 'other' } }] },
      { services: [{ ...binding, props: { caller: 'session-sync', extra: true } }] },
      { previews: { services: [binding] } },
      { env: { local: { services: [binding] } } },
      { env: { dev: { name: 'session-sync-local', services: [local] } } },
    ]) {
      expect(workerConfigProblems([consumer({ name: 'session-sync', ...raw }, path)])).toEqual([
        expect.stringContaining('is not the Session Sync TicketRedeemer binding for this block'),
      ]);
    }
  });
});

describe('the FeedReader entrypoint', () => {
  const readerBinding = (service: string, caller: unknown) => ({
    binding: 'UTS_FEED',
    service,
    entrypoint: 'FeedReader',
    props: { caller },
  });

  it('lets Kilo MCP read the feed as kilo-mcp, and its dev deployment only as kilo-mcp-dev', () => {
    const kiloMcp = (devCaller: string) =>
      consumer(
        {
          name: 'kilo-mcp',
          services: [readerBinding('uts-feed', 'kilo-mcp')],
          env: {
            dev: {
              name: 'kilo-mcp-dev',
              services: [readerBinding('uts-feed', devCaller)],
            },
          },
        },
        'services/kilo-mcp/wrangler.jsonc'
      );
    expect(workerConfigProblems([kiloMcp('kilo-mcp-dev')])).toEqual([]);
    expect(workerConfigProblems([kiloMcp('kilo-mcp')])).toEqual([
      expect.stringContaining('sets props.caller "kilo-mcp"'),
    ]);
  });

  it('lets another config bind the feed Worker at FeedReader under its own name', () => {
    expect(
      workerConfigProblems([consumer({ services: [readerBinding('uts-feed', 'consumer')] })])
    ).toEqual([]);
    expect(
      workerConfigProblems([
        consumer({
          env: {
            local: {
              name: 'consumer-local',
              services: [readerBinding('uts-feed-local', 'consumer-local')],
            },
          },
        }),
      ])
    ).toEqual([]);
  });

  it('fails a reader that poses as another caller, carries no props, or binds the default entrypoint', () => {
    const problemsOf = (binding: Record<string, unknown>) =>
      workerConfigProblems([consumer({ services: [binding] })]);
    expect(problemsOf(readerBinding('uts-feed', 'o11y'))).toEqual([
      expect.stringContaining('sets props.caller "o11y"'),
    ]);
    const { props: _props, ...propless } = readerBinding('uts-feed', 'consumer');
    expect(problemsOf(propless)).toEqual([expect.stringContaining('sets props.caller undefined')]);
    const { entrypoint: _entrypoint, ...atDefault } = readerBinding('uts-feed', 'consumer');
    expect(problemsOf(atDefault)).toEqual([
      expect.stringContaining('binds entrypoint (default); bind FeedReader'),
    ]);
    expect(problemsOf(readerBinding('uts-feed-canary', 'consumer'))).toEqual([
      expect.stringContaining('not a feed Worker deployment'),
    ]);
  });

  it('fails a reader in a preview and the mint Worker reading the feed this way', () => {
    expect(
      workerConfigProblems([
        consumer({ previews: { services: [readerBinding('uts-feed', 'consumer')] } }),
      ])
    ).toEqual([expect.stringContaining('a preview runs unreviewed code')]);
    const mint = configAt(MINT_CONFIG);
    const reading = parseWorkerConfig(MINT_CONFIG, {
      ...mint.config,
      services: [readerBinding('uts-feed', 'uts')],
    });
    expect(workerConfigProblems([reading])).toEqual([
      expect.stringContaining('binds the feed Worker; a UTS Worker does not'),
    ]);
  });
});

describe('the TicketRedeemer entrypoint', () => {
  const CLOUD_AGENT = 'services/cloud-agent-next/wrangler.jsonc';
  const redeemer = (service: string, props: unknown = { caller: 'cloud-agent-next' }) => ({
    binding: 'UTS_TICKET_REDEEMER',
    service,
    entrypoint: 'TicketRedeemer',
    props,
  });
  const cloudAgent = (top: unknown, dev: unknown, path = CLOUD_AGENT) =>
    consumer(
      {
        name: 'cloud-agent-next',
        services: [top],
        env: { dev: { name: 'cloud-agent-next-dev', services: [dev] } },
      },
      path
    );

  it('names only callers UTS lets redeem in the same environment', () => {
    const environments: Record<string, UtsEnvironment> = {
      [UTS_MINT_DEPLOYMENTS.production]: 'production',
      [UTS_MINT_DEPLOYMENTS.development]: 'development',
    };
    for (const blocks of TICKET_REDEEMER_BINDINGS.values()) {
      for (const { service, caller } of blocks.values()) {
        expect(Object.keys(TICKET_REDEEMERS[environments[service]])).toContain(caller);
      }
    }
  });

  it('lets Cloud Agent Next bind it as itself, at the mint deployment of each block', () => {
    expect(workerConfigProblems([cloudAgent(redeemer('uts'), redeemer('uts-local'))])).toEqual([]);
  });

  it('fails another config, a preview, a wrong deployment, a wrong caller or extra props', () => {
    expect(
      workerConfigProblems([
        cloudAgent(redeemer('uts'), redeemer('uts-local'), 'services/other/wrangler.jsonc'),
      ])
    ).toEqual([
      expect.stringContaining('only the feed Worker may'),
      expect.stringContaining('only the feed Worker may'),
    ]);
    const withPreview = cloudAgent(redeemer('uts'), redeemer('uts-local'));
    expect(
      workerConfigProblems([
        parseWorkerConfig(CLOUD_AGENT, {
          ...withPreview.config,
          previews: { services: [redeemer('uts')] },
        }),
      ])
    ).toEqual([expect.stringContaining('previews: UTS_TICKET_REDEEMER binds the UTS mint Worker')]);
    expect(workerConfigProblems([cloudAgent(redeemer('uts-local'), redeemer('uts'))])).toEqual([
      expect.stringContaining('binds uts-local; this block must bind uts'),
      expect.stringContaining('binds uts; this block must bind uts-local'),
    ]);
    expect(
      workerConfigProblems([
        cloudAgent(
          redeemer('uts', { caller: 'session-ingest' }),
          redeemer('uts-local', { caller: 'cloud-agent-next', policy: 'x' })
        ),
      ])
    ).toEqual([
      expect.stringContaining('expected exactly {"caller":"cloud-agent-next"}'),
      expect.stringContaining('expected exactly {"caller":"cloud-agent-next"}'),
    ]);
  });

  it('does not open the other mint entrypoints to the same caller', () => {
    expect(
      workerConfigProblems([
        cloudAgent(
          { ...redeemer('uts'), entrypoint: 'SignerKeys' },
          { ...redeemer('uts-local'), entrypoint: undefined }
        ),
      ])
    ).toEqual([
      expect.stringContaining('only the feed Worker may'),
      expect.stringContaining('only the feed Worker may'),
    ]);
  });

  it('fails Cloud Agent Next when a block renames, drops or repeats the redeemer binding', () => {
    expect(
      workerConfigProblems([
        cloudAgent({ ...redeemer('uts'), binding: 'UTS_REDEEMER' }, redeemer('uts-local')),
      ])
    ).toEqual([
      expect.stringContaining('(top level): binds UTS_TICKET_REDEEMER 0 times'),
      expect.stringContaining(
        'UTS_REDEEMER binds TicketRedeemer; name the binding UTS_TICKET_REDEEMER'
      ),
    ]);
    expect(
      workerConfigProblems([
        consumer(
          {
            name: 'cloud-agent-next',
            services: [redeemer('uts')],
            env: { dev: { name: 'cloud-agent-next-dev', services: [] } },
          },
          CLOUD_AGENT
        ),
      ])
    ).toEqual([expect.stringContaining('(env.dev): binds UTS_TICKET_REDEEMER 0 times')]);
    expect(
      workerConfigProblems([
        consumer({ name: 'cloud-agent-next', services: [redeemer('uts')] }, CLOUD_AGENT),
      ])
    ).toEqual([expect.stringContaining('(env.dev): binds UTS_TICKET_REDEEMER 0 times')]);
    expect(
      workerConfigProblems([
        consumer(
          {
            name: 'cloud-agent-next',
            services: [redeemer('uts'), redeemer('uts')],
            env: { dev: { name: 'cloud-agent-next-dev', services: [redeemer('uts-local')] } },
          },
          CLOUD_AGENT
        ),
      ])
    ).toEqual([expect.stringContaining('(top level): binds UTS_TICKET_REDEEMER 2 times')]);
  });

  it('fails Cloud Agent Next when the redeemer binding names a service that is not the UTS mint Worker', () => {
    expect(
      workerConfigProblems([cloudAgent(redeemer('other-worker'), redeemer('uts-local'))])
    ).toEqual([
      expect.stringContaining(
        '(top level): UTS_TICKET_REDEEMER binds other-worker; bind uts at TicketRedeemer'
      ),
    ]);
    expect(
      workerConfigProblems([
        cloudAgent(redeemer('uts'), {
          ...redeemer('uts-feed-local', { caller: 'cloud-agent-next-dev' }),
          entrypoint: 'FeedReader',
        }),
      ])
    ).toEqual([
      expect.stringContaining(
        '(env.dev): UTS_TICKET_REDEEMER binds uts-feed-local; bind uts-local at TicketRedeemer'
      ),
    ]);
    expect(workerConfigProblems([cloudAgent(redeemer('uts'), redeemer('uts-other'))])).toEqual([
      expect.stringContaining('binds uts-other; this block must bind uts-local'),
    ]);
  });
});

describe('feed Worker bindings of the mint Worker', () => {
  it('fails a feed block whose caller is not its own deployed name, or that carries no props', () => {
    const problems = workerConfigProblems(
      withFeed(raw => ({ ...raw, services: [mintBinding('uts', 'uts-feed-local')] }))
    );
    expect(problems).toEqual([expect.stringContaining('sets props.caller "uts-feed-local"')]);
    const { props: _props, ...withoutProps } = mintBinding('uts', 'uts-feed');
    const propless = workerConfigProblems(withFeed(raw => ({ ...raw, services: [withoutProps] })));
    expect(propless).toEqual([expect.stringContaining('sets props.caller undefined')]);
  });

  it('fails a feed block that binds another environment of the mint Worker', () => {
    const problems = workerConfigProblems(
      withFeed(raw => ({ ...raw, services: [mintBinding('uts-local', 'uts-feed')] }))
    );
    expect(problems).toEqual([expect.stringContaining('this block must bind uts')]);
  });

  it('fails a feed binding at the default or another entrypoint, or through a preview', () => {
    const { entrypoint: _entrypoint, ...atDefault } = mintBinding('uts', 'uts-feed');
    for (const [binding, entrypoint] of [
      [atDefault, '(default)'],
      [{ ...atDefault, entrypoint: 'Admin' }, 'Admin'],
    ] as const) {
      const problems = workerConfigProblems(withFeed(raw => ({ ...raw, services: [binding] })));
      expect(problems).toEqual([expect.stringContaining(`binds entrypoint ${entrypoint}`)]);
    }
    const preview = workerConfigProblems(
      withFeed(raw => ({ ...raw, previews: { services: [mintBinding('uts', 'uts-feed')] } }))
    );
    expect(preview).toEqual([expect.stringContaining('a preview runs unreviewed code')]);
  });
});

describe('UTS names and hostnames', () => {
  it('fail another config that deploys under a UTS name', () => {
    expect(workerConfigProblems([consumer({ name: 'uts-local' })])).toEqual([
      expect.stringContaining('only the UTS configs deploy UTS names'),
    ]);
    expect(workerConfigProblems([consumer({ name: 'uts', env: {} })])).toHaveLength(1);
  });

  it('fail another config that routes a UTS hostname', () => {
    for (const pattern of ['uts.kiloapps.io', 'uts-feed.kiloapps.io/*', '*.kiloapps.io']) {
      expect(
        workerConfigProblems([consumer({ routes: [{ pattern, zone_name: 'kiloapps.io' }] })]).length
      ).toBeGreaterThan(0);
    }
  });
});

describe('the UTS configs themselves', () => {
  const configWith = (
    path: string,
    edit: (raw: WorkerConfig['config']) => Record<string, unknown>
  ) => [
    ...repoConfigs().filter(worker => worker.path !== path),
    parseWorkerConfig(path, edit(structuredClone(configAt(path).config))),
  ];
  const mintWith = (edit: (raw: Record<string, unknown>) => Record<string, unknown>) =>
    configWith(MINT_CONFIG, edit);
  it('requires public-only fetches in the deployed mint Worker', () => {
    expect(configAt(MINT_CONFIG).config.compatibility_flags).toContain(
      'global_fetch_strictly_public'
    );
  });

  it('pins Android app identity and signing digests to app-shared', () => {
    const vars = z.record(z.string(), z.unknown()).parse(configAt(MINT_CONFIG).config.vars);
    expect(vars.WEBAUTHN_ANDROID_ORIGINS).toBe(androidReleaseWebAuthnOrigins().join(','));
    expect(vars.ATTEST_PLAY_INTEGRITY_PACKAGE_NAME).toBe(ANDROID_PACKAGE_NAME);
    expect(vars.ATTEST_PLAY_INTEGRITY_CERT_DIGESTS).toBe(
      ANDROID_PLAY_INTEGRITY_CERT_FINGERPRINTS.join(',')
    );
  });

  it('pins production passkeys to the app host, with the UTS issuer origin as its related origin', () => {
    const vars = z.record(z.string(), z.unknown()).parse(configAt(MINT_CONFIG).config.vars);
    const rpId = vars.WEBAUTHN_RP_ID;
    const origins = vars.WEBAUTHN_ORIGINS;
    expect(typeof rpId).toBe('string');
    expect(origins).toBe(UTS_ENDPOINTS.production.issuer);
    // The relying-party identifier is the app host, never the issuer host: the two stay distinct.
    expect(rpId).not.toBe(new URL(UTS_ENDPOINTS.production.issuer).hostname);
    expect(
      webAuthnRelatedOrigins({
        appUrl: `https://${String(rpId)}`,
        vercelEnv: 'production',
        vercelTargetEnv: 'production',
        requestHost: String(rpId),
      })
    ).toEqual({ origins: [UTS_ENDPOINTS.production.issuer] });
  });

  it('fail traces enabled in any block', () => {
    const problems = utsConfigProblems(
      mintWith(raw => ({
        ...raw,
        observability: {
          enabled: true,
          logs: { enabled: true, invocation_logs: true, destinations: ['axiom-uts-logs'] },
          traces: { enabled: true },
          redact_query_string: true,
        },
      }))
    );
    expect(problems).toEqual([expect.stringContaining('traces.enabled resolves to true')]);
  });

  it('fail a mint block whose logs keep query strings, where a callback carries its code', () => {
    const problems = utsConfigProblems(
      mintWith(raw => ({
        ...raw,
        observability: {
          enabled: true,
          logs: { enabled: true, invocation_logs: true, destinations: ['axiom-uts-logs'] },
          traces: { enabled: false },
        },
      }))
    );
    expect(problems).toEqual([
      `${MINT_CONFIG} (top level): observability.redact_query_string resolves to undefined; it must be true`,
    ]);
  });

  it('fail a mint block that enables or omits logpush, which exports unredacted callback query strings', () => {
    expect(utsConfigProblems(mintWith(raw => ({ ...raw, logpush: true })))).toEqual([
      `${MINT_CONFIG} (top level): logpush resolves to true; it must be false`,
    ]);
    expect(
      utsConfigProblems(
        mintWith(raw => {
          const copy = { ...raw };
          delete copy.logpush;
          return copy;
        })
      )
    ).toEqual([`${MINT_CONFIG} (top level): logpush resolves to undefined; it must be false`]);
  });

  it('pin the mint Worker production OTel log destination to axiom-uts-logs', () => {
    expect(
      utsConfigProblems(
        mintWith(raw => ({
          ...raw,
          observability: {
            enabled: true,
            logs: { enabled: true, invocation_logs: true, destinations: ['other-dest'] },
            traces: { enabled: false },
            redact_query_string: true,
          },
        }))
      )
    ).toEqual([
      `${MINT_CONFIG} (top level): observability.logs.destinations resolves to ["other-dest"]; expected ["axiom-uts-logs"]`,
    ]);
  });
  it('fail a deployed mint block without the eu jurisdiction or the Frankfurt placement', () => {
    const problems = utsConfigProblems(
      mintWith(raw => ({
        ...raw,
        vars: { UTS_ENVIRONMENT: 'production', DO_JURISDICTION: 'none' },
        placement: { mode: 'smart' },
      }))
    );
    expect(problems).toEqual([
      expect.stringContaining('(top level): DO_JURISDICTION must be eu'),
      expect.stringContaining('(top level): placement.region resolves to undefined'),
    ]);
  });

  it('fail a deployed mint block that runs the development entry', () => {
    const problems = utsConfigProblems(mintWith(raw => ({ ...raw, main: 'src/dev-index.ts' })));
    expect(problems).toEqual([
      expect.stringContaining('(top level): main resolves to src/dev-index.ts'),
    ]);
  });

  it('fail a mint config whose deployments drift from the deployment list', () => {
    const problems = utsConfigProblems(
      mintWith(raw => ({
        ...raw,
        vars: { UTS_ENVIRONMENT: 'development', DO_JURISDICTION: 'eu' },
      }))
    );
    expect(problems).toEqual(
      expect.arrayContaining([expect.stringContaining('deploys uts=development')])
    );
  });

  it('fail a deployed mint block that sets SECRETS_SOURCE or binds another STS', () => {
    const problems = utsConfigProblems(
      mintWith(raw => ({
        ...raw,
        vars: { ...z.record(z.string(), z.unknown()).parse(raw.vars), SECRETS_SOURCE: 'worker' },
        services: [
          {
            binding: 'STS',
            service: 'sts-other',
            entrypoint: 'SecretsBroker',
            props: { caller: 'uts' },
          },
        ],
      }))
    );
    expect(problems).toEqual([
      expect.stringContaining(
        '(top level): sets SECRETS_SOURCE; runtime secrets come only from STS'
      ),
      expect.stringContaining(
        '(top level): binds STS as sts-other/SecretsBroker/uts; expected sts/SecretsBroker/uts'
      ),
    ]);
  });

  it('fail SECRETS_SOURCE in every block of every UTS config, the local and test configs included', () => {
    const Vars = z.record(z.string(), z.unknown()).optional();
    const withSource = (raw: Record<string, unknown>) => ({
      ...raw,
      vars: { ...Vars.parse(raw.vars), SECRETS_SOURCE: 'sts' },
    });
    for (const path of [MINT_DEV_CONFIG, MINT_TEST_CONFIG, FEED_CONFIG, FEED_TEST_CONFIG]) {
      expect(utsConfigProblems(configWith(path, withSource))).toEqual([
        `${path} (top level): sets SECRETS_SOURCE; runtime secrets come only from STS`,
      ]);
    }
  });

  describe('production sign-in client ids', () => {
    it('keep a production Discord client id, when set, on the production registration', () => {
      // Unset is the rollback state; a set id must be the production registration's.
      const vars = z.record(z.string(), z.unknown()).parse(configAt(MINT_CONFIG).config.vars);
      expect([undefined, '1576007028156006440']).toContain(vars.SIGNIN_DISCORD_CLIENT_ID);
    });
  });

  it('fail the development entry in any config but the development config', () => {
    const local = {
      name: 'uts-local',
      main: 'src/dev-index.ts',
      vars: { UTS_ENVIRONMENT: 'development', DO_JURISDICTION: 'none' },
    };
    const withLocal = mintWith(raw => ({
      ...raw,
      env: { local },
    }));
    expect(workerConfigProblems(withLocal)).toEqual([
      expect.stringContaining(
        '(env.local) runs services/uts/src/dev-index.ts; only services/uts/wrangler.dev.jsonc may'
      ),
    ]);
    expect(utsConfigProblems(withLocal)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('deploys uts-local=development, uts=production'),
        expect.stringContaining('(env.local): main resolves to src/dev-index.ts'),
      ])
    );
    const other = consumer({ main: 'src/dev-index.ts' }, 'services/uts/wrangler.other.jsonc');
    expect(workerConfigProblems([other])).toEqual([
      expect.stringContaining('runs services/uts/src/dev-index.ts'),
    ]);
  });

  it('fail a development config that could deploy, route, or run another entry', () => {
    const devWith = (edit: (raw: Record<string, unknown>) => Record<string, unknown>) =>
      utsConfigProblems(configWith(MINT_DEV_CONFIG, edit));
    expect(devWith(({ build: _build, ...raw }) => raw)).toEqual([
      expect.stringContaining('build.command must be the command that fails'),
    ]);
    expect(devWith(raw => ({ ...raw, workers_dev: true }))).toEqual([
      expect.stringContaining('workers_dev must be false'),
    ]);
    expect(devWith(raw => ({ ...raw, routes: [{ pattern: 'dev.example.com/*' }] }))).toEqual([
      expect.stringContaining('the development config has no routes'),
    ]);
    expect(devWith(raw => ({ ...raw, main: 'src/index.ts' }))).toEqual([
      expect.stringContaining('main is src/index.ts; expected src/dev-index.ts'),
    ]);
    expect(
      devWith(raw => ({
        ...raw,
        env: { other: { name: 'uts-other', vars: { UTS_ENVIRONMENT: 'production' } } },
      }))
    ).toEqual([expect.stringContaining('deploys uts-local=development, uts-other=production')]);
  });

  it('lets Wrangler bundle the deployed config, and refuse to deploy or upload the development config', () => {
    const outdir = mkdtempSync(join(tmpdir(), 'uts-dry-run-'));
    const wrangler = (args: string[]) =>
      spawnSync(join(repoRoot, 'services/uts/node_modules/.bin/wrangler'), args, {
        cwd: join(repoRoot, 'services/uts'),
        encoding: 'utf8',
        env: { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_COMMAND: '' },
      });
    try {
      const deployed = wrangler(['deploy', '--dry-run', '--outdir', outdir]);
      expect(deployed.status, deployed.stderr).toBe(0);
      for (const command of [['deploy'], ['versions', 'upload']]) {
        const refused = wrangler([
          ...command,
          '--dry-run',
          '-c',
          'wrangler.dev.jsonc',
          '--outdir',
          outdir,
        ]);
        expect(refused.status).not.toBe(0);
        expect(`${refused.stdout}${refused.stderr}`).toContain(
          'wrangler.dev.jsonc runs only under wrangler dev; deploy wrangler.jsonc'
        );
      }
    } finally {
      rmSync(outdir, { recursive: true, force: true });
    }
  }, 120_000);

  it('fail a mint block that produces to any queue but its own UTS audit queue', () => {
    const problems = utsConfigProblems(
      mintWith(raw => ({
        ...raw,
        queues: { producers: [{ binding: 'AUDIT_QUEUE', queue: 'kilo-audit' }] },
      }))
    );
    expect(problems).toEqual([
      expect.stringContaining(
        '(top level): produces to AUDIT_QUEUE=kilo-audit; expected AUDIT_QUEUE=kilo-audit-uts'
      ),
    ]);
  });

  it('fail placement on the feed Worker', () => {
    const configs = repoConfigs().filter(worker => worker.path !== FEED_CONFIG);
    const feed = configAt(FEED_CONFIG);
    const placed = parseWorkerConfig(FEED_CONFIG, {
      ...feed.config,
      placement: { region: 'aws:eu-central-1' },
    });
    expect(utsConfigProblems([...configs, placed])).toHaveLength(2);
  });

  it('fail a UTS test config that deploys under any name but its own', () => {
    for (const [path, edit] of [
      [MINT_TEST_CONFIG, { name: 'uts' }],
      [FEED_TEST_CONFIG, { env: { other: { name: 'uts-other' } } }],
    ] as const) {
      const configs = repoConfigs().filter(worker => worker.path !== path);
      const renamed = parseWorkerConfig(path, { ...configAt(path).config, ...edit });
      expect(utsConfigProblems([...configs, renamed])).toEqual([
        expect.stringContaining(`${path} deploys`),
      ]);
    }
  });

  // jose's `verifyCompact` returns a promise it does not await, so a caught verification failure
  // reaches workerd as a briefly unhandled rejection; workerd stops reporting it from the
  // compatibility date that makes `unhandled_rejection_after_microtask_checkpoint` the default and
  // refuses an explicit listing there (panva/jose#892). The flag therefore goes with a date before
  // that one, so a config behaves the same before and after it.
  const withFlag = (raw: WorkerConfig['config'], date: string) => {
    raw.compatibility_date = date;
    raw.compatibility_flags = [...(raw.compatibility_flags ?? []), JOSE_UNHANDLED_REJECTION_FLAG];
    for (const block of Object.values(raw.env ?? {})) {
      block.compatibility_flags?.push(JOSE_UNHANDLED_REJECTION_FLAG);
    }
    return raw;
  };

  // The feed Worker verifies STS tokens with jose for its HTTPS feed (src/https-auth.ts), so its
  // configs follow the same rule.
  const JOSE_BLOCKS: ReadonlyMap<string, readonly string[]> = new Map([
    [MINT_CONFIG, ['(top level)']],
    [MINT_DEV_CONFIG, ['(top level)']],
    [MINT_TEST_CONFIG, ['(top level)']],
    [FEED_CONFIG, ['(top level)', '(env.local)']],
    [FEED_TEST_CONFIG, ['(top level)']],
  ]);

  it('fail a jose-verifying config that drops below the fix without listing the flag', () => {
    for (const [path, blocks] of JOSE_BLOCKS) {
      const problems = utsConfigProblems(
        configWith(path, raw => ({ ...raw, compatibility_date: '2025-06-01' }))
      );
      expect(problems.map(problem => problem.split(':')[0])).toEqual(
        blocks.map(block => `${path} ${block}`)
      );
      expect(
        problems.every(problem => problem.includes(`must list ${JOSE_UNHANDLED_REJECTION_FLAG}`))
      ).toBe(true);
    }
  });

  it('accept a jose-verifying config before the fix that lists the flag', () => {
    for (const path of JOSE_BLOCKS.keys()) {
      const problems = utsConfigProblems(configWith(path, raw => withFlag(raw, '2025-06-01')));
      expect(problems).toEqual([]);
    }
  });

  it('fail a jose-verifying config that lists the flag where workerd makes it the default', () => {
    for (const [path, blocks] of JOSE_BLOCKS) {
      const problems = utsConfigProblems(
        configWith(path, raw => withFlag(raw, JOSE_UNHANDLED_REJECTION_DATE))
      );
      expect(problems.map(problem => problem.split(':')[0])).toEqual(
        blocks.map(block => `${path} ${block}`)
      );
      expect(problems.every(problem => problem.includes('drop it'))).toBe(true);
    }
  });

  it('fail a jose-verifying config that leaves the compatibility date out', () => {
    for (const path of JOSE_BLOCKS.keys()) {
      const problems = utsConfigProblems(
        configWith(path, ({ compatibility_date: _date, ...raw }) => raw)
      );
      expect(problems.length).toBeGreaterThan(0);
      expect(
        problems.every(problem => problem.includes('compatibility_date resolves to undefined'))
      ).toBe(true);
    }
  });

  it('names the HTTPS feed STS issuer of each block', () => {
    const feed = configAt(FEED_CONFIG).config;
    const varsOf = (vars: Record<string, unknown> | undefined) => vars?.STS_URL;
    expect(varsOf(feed.vars)).toBe(STS_ISSUERS.production);
    expect(varsOf(feed.env?.local?.vars)).toBe(LOCAL_STS_ISSUER);
  });

  it('binds the HTTPS rate limiters only to the deployed production feed', () => {
    const feed = configAt(FEED_CONFIG).config;
    expect(feed.ratelimits).toEqual([
      {
        name: 'HTTPS_FEED_LIMITER',
        namespace_id: '1035',
        simple: { limit: 3600, period: 10 },
      },
      {
        name: 'HTTPS_FEED_UPSTREAM_LIMITER',
        namespace_id: '1036',
        simple: { limit: 40, period: 10 },
      },
    ]);
    expect(feed.env?.local?.ratelimits).toBeUndefined();
  });

  it('keeps one kilo-web public key in the deployed environment', async () => {
    const jwks = configAt(MINT_CONFIG).config.vars?.KILO_WEB_CLIENT_JWKS;
    const keys = await webClientKeys({ KILO_WEB_CLIENT_JWKS: z.string().parse(jwks) });
    if (keys.status !== 'ready') throw new Error(`production: ${keys.status} kilo-web JWKS`);
    expect(keys.keys.size).toBe(1);
  });

  it('accepts only valid bot-token policies', () => {
    const VarsSchema = z
      .object({
        vars: z
          .object({
            BOT_TOKEN_POLICIES: z.string().optional(),
            UTS_ENVIRONMENT: z.string().optional(),
          })
          .optional(),
      })
      .loose();
    const mint = experimental_readRawConfig({ config: join(repoRoot, MINT_CONFIG) }).rawConfig;
    const production = botTokenPolicies(VarsSchema.parse(mint).vars ?? {}, utsScopeEntry);
    if (production.status !== 'on') throw new Error(`production: ${production.status}`);
    const ciBotWorkloads = (
      Object.keys(GATEWAY_CI_BOTS) as Array<keyof typeof GATEWAY_CI_BOTS>
    ).filter(
      workload => !(RETIRED_GATEWAY_CI_BOT_WORKLOADS as readonly string[]).includes(workload)
    );
    expect(production.policies).toHaveLength(6 + ciBotWorkloads.length);
    expect(production.policies).toEqual(
      expect.arrayContaining([
        {
          workload: 'kwf-e2e-runner',
          account: 'bot-internal-kwf-scanner',
          org: KILO_CI_BOT_PAYER_ORGANIZATION_ID,
          scopes: ['kilo-gateway:inference'],
          lifetimeSeconds: 900,
        },
        {
          workload: 'auto-routing-benchmark',
          account: 'bot-internal-benchmark',
          org: '9d278969-5453-4ae3-a51f-a8d2274a7b56',
          scopes: [
            'kilo-gateway:inference',
            'kilo-gateway:benchmark-catalog.read',
            'kilo-api:benchmark-catalog.read',
            'kilo-api:auto-routing.read',
          ],
          lifetimeSeconds: 600,
        },
        {
          workload: 'bouncer-watch',
          account: 'bot-internal-bouncer-watch',
          org: '9d278969-5453-4ae3-a51f-a8d2274a7b56',
          scopes: ['kilo-gateway:inference', 'kilo-api:bouncer-watch-catalog.read'],
          lifetimeSeconds: 600,
        },
        ...['kwf-scanner', 'kwf-fixer', 'kwf-publisher'].map(workload => ({
          workload,
          account: `bot-internal-${workload}`,
          org: KILO_CI_BOT_PAYER_ORGANIZATION_ID,
          scopes: ['kilo-gateway:inference'],
          lifetimeSeconds: 900,
        })),
        ...ciBotWorkloads.map(workload => ({
          workload,
          account: GATEWAY_CI_BOTS[workload].accountId,
          org: KILO_CI_BOT_PAYER_ORGANIZATION_ID,
          scopes: ['kilo-gateway:inference'],
          lifetimeSeconds: GATEWAY_CI_BOTS[workload].lifetimeSeconds,
        })),
      ])
    );
    expect(production.policies.map(policy => policy.workload).sort()).toEqual([
      ...UTS_BOT_TOKEN_MINT_WORKLOADS,
    ]);
    const dev = experimental_readRawConfig({ config: join(repoRoot, MINT_DEV_CONFIG) }).rawConfig;
    const devVars = VarsSchema.parse(dev).vars ?? {};
    expect(devVars.BOT_TOKEN_POLICIES).toBe('bundled:development');
    const devPolicies = botTokenPolicies(devVars, utsScopeEntry);
    if (devPolicies.status !== 'on') throw new Error(`development: ${devPolicies.status}`);
    expect(devPolicies.policies).toEqual([
      {
        workload: BENCHMARK_BOT.workload,
        account: BENCHMARK_BOT.userId,
        org: BENCHMARK_BOT.organizationId,
        scopes: Object.values(BENCHMARK_BOT_SCOPES),
        lifetimeSeconds: BENCHMARK_BOT.maxLifetimeSeconds,
      },
    ]);
    const testConfig = experimental_readRawConfig({
      config: join(repoRoot, MINT_TEST_CONFIG),
    }).rawConfig;
    for (const block of [mint, dev, testConfig]) {
      const loaded = botTokenPolicies(VarsSchema.parse(block).vars ?? {}, utsScopeEntry);
      expect(loaded.status).not.toBe('misconfigured');
      // Cloudflare Workers rejects any plain-text var binding above 5,120 bytes (API code 10054).
      const allVars = z
        .object({ vars: z.record(z.string(), z.unknown()).optional() })
        .loose()
        .parse(block).vars;
      for (const [key, value] of Object.entries(allVars ?? {})) {
        if (typeof value === 'string') {
          expect(Buffer.byteLength(value, 'utf8'), `var ${key} exceeds 5120B`).toBeLessThanOrEqual(
            5120
          );
        }
      }
    }
  });

  it('preserves the six production git-forge scopes and grants Factory only local Sandbox use', () => {
    const VarsSchema = z
      .object({
        vars: z.object({ WORKFLOW_TOKEN_POLICIES: z.string().optional() }).optional(),
      })
      .loose();
    const mint = experimental_readRawConfig({ config: join(repoRoot, MINT_CONFIG) }).rawConfig;
    const loaded = workflowTokenPolicies(VarsSchema.parse(mint).vars ?? {}, utsScopeEntry);
    const factory = {
      workload: 'factory',
      purpose: 'factory-workflow',
      scopes: [SANDBOX_V1_SCOPES.use],
    };
    const dev = experimental_readRawConfig({
      config: join(repoRoot, 'services/uts/wrangler.dev.jsonc'),
    }).rawConfig;
    expect(workflowTokenPolicies(VarsSchema.parse(dev).vars ?? {}, utsScopeEntry)).toMatchObject({
      status: 'on',
      policies: [{ workload: 'web', purpose: 'git-forge' }, factory],
    });
    expect(loaded).toEqual({
      status: 'on',
      policies: [
        {
          workload: 'web',
          purpose: 'git-forge',
          scopes: [
            'git-token-service:gitlab.credentials.read',
            'git-token-service:github-user-authorizations.read',
            'git-token-service:bitbucket.workspace-access-token',
            ...Object.values(BITBUCKET_CODE_REVIEW_SCOPES),
          ],
        },
      ],
    });
    if (loaded.status !== 'on') throw new Error('expected the production policy to load');
    expect(
      workflowTokenPoliciesFor(
        loaded.policies,
        'web',
        'git-token-service:bitbucket.repositories.read'
      )
    ).toEqual([]);
  });

  it('leave login rotation off and bind the rotation pools and separate import config', () => {
    const raw = experimental_readRawConfig({ config: join(repoRoot, MINT_CONFIG) }).rawConfig;
    const BlockSchema = z.object({
      vars: z.object({ LOGIN_ROTATION: z.literal('off') }).loose(),
      hyperdrive: z.array(z.object({ binding: z.string(), id: z.string() })),
    });
    const top = BlockSchema.parse(raw);
    const configs = HYPERDRIVE_CONFIG_IDS.production;
    expect(Object.fromEntries(top.hyperdrive.map(({ binding, id }) => [binding, id]))).toEqual({
      IDENTITY_STORE: configs.app,
      IDENTITY_STORE_PAT: configs.pat,
      IDENTITY_STORE_IMPORT: IMPORT_HYPERDRIVE_CONFIG_IDS.production,
      IDENTITY_STORE_REPLICA: configs.reader,
      IDENTITY_STORE_OPERATOR: OPERATOR_HYPERDRIVE_CONFIG_IDS.production,
    });
  });

  it('pin the mint account_id and reject account or production Hyperdrive drift', () => {
    const raw = experimental_readRawConfig({ config: join(repoRoot, MINT_CONFIG) }).rawConfig;
    expect(z.object({ account_id: z.string() }).parse(raw).account_id).toBe(CLOUDFLARE_ACCOUNT_ID);

    const driftedAccount = utsConfigProblems(
      mintWith(raw => ({ ...raw, account_id: '00000000000000000000000000000000' }))
    );
    expect(driftedAccount).toEqual([
      expect.stringContaining(
        `account_id resolves to 00000000000000000000000000000000; expected ${CLOUDFLARE_ACCOUNT_ID}`
      ),
    ]);

    const driftedHyperdrive = utsConfigProblems(
      mintWith(raw => ({
        ...raw,
        hyperdrive: (raw.hyperdrive as Array<{ binding: string; id: string }>).map(config =>
          config.binding === 'IDENTITY_STORE_PAT'
            ? { ...config, id: '00000000000000000000000000000000' }
            : config
        ),
      }))
    );
    expect(driftedHyperdrive).toEqual([expect.stringContaining('binds Hyperdrive ')]);

    const localHyperdrive = utsConfigProblems(
      mintWith(raw => ({
        ...raw,
        hyperdrive: (raw.hyperdrive as Array<Record<string, unknown>>).map(config =>
          config.binding === 'IDENTITY_STORE'
            ? { ...config, localConnectionString: 'postgres://uts_app_a@127.0.0.1:55432/uts' }
            : config
        ),
      }))
    );
    expect(localHyperdrive).toEqual([expect.stringContaining('with a local connection string')]);
  });

  it('reject development Hyperdrive binding drift while allowing local connection strings', () => {
    const drifted = utsConfigProblems(
      configWith(MINT_DEV_CONFIG, raw => ({
        ...raw,
        hyperdrive: (raw.hyperdrive as Array<{ binding: string; id: string }>).map(config =>
          config.binding === 'IDENTITY_STORE_IMPORT'
            ? { ...config, id: 'uts-local-identity-store' }
            : config
        ),
      }))
    );
    expect(drifted).toEqual([expect.stringContaining(`${MINT_DEV_CONFIG}: binds Hyperdrive `)]);
  });

  it('align the Hyperdrive config IDs and account ID with the Terraform definitions', () => {
    const hyperdriveTf = readFileSync(join(repoRoot, 'infra/cloudflare_hyperdrive.tf'), 'utf8');
    const idOf = (key: string) => {
      const block = new RegExp(`\\b${key}\\s*=\\s*\\{([^}]*)\\}`).exec(hyperdriveTf);
      expect(block, `${key} missing from infra/cloudflare_hyperdrive.tf`).not.toBeNull();
      const id = /\bid\s*=\s*"([^"]+)"/.exec(block?.[1] ?? '');
      return id?.[1];
    };
    expect({
      uts_production_mint: idOf('uts_production_mint'),
      uts_production_pat: idOf('uts_production_pat'),
      uts_production_replica: idOf('uts_production_replica'),
      uts_production_import: idOf('uts_production_import'),
      uts_production_kid_revoker: idOf('uts_production_kid_revoker'),
    }).toEqual({
      uts_production_mint: HYPERDRIVE_CONFIG_IDS.production.app,
      uts_production_pat: HYPERDRIVE_CONFIG_IDS.production.pat,
      uts_production_replica: HYPERDRIVE_CONFIG_IDS.production.reader,
      uts_production_import: IMPORT_HYPERDRIVE_CONFIG_IDS.production,
      uts_production_kid_revoker: OPERATOR_HYPERDRIVE_CONFIG_IDS.production,
    });

    const variablesTf = readFileSync(join(repoRoot, 'infra/variables.tf'), 'utf8');
    const accountVariable =
      /variable\s+"cloudflare_account_id"\s*\{([^}]*)\}/.exec(variablesTf)?.[1] ?? '';
    expect(/\bdefault\s*=\s*"([^"]+)"/.exec(accountVariable)?.[1]).toBe(CLOUDFLARE_ACCOUNT_ID);
  });

  it('fail an STS issuer of another environment', () => {
    const edited = (top: Record<string, unknown>, local: Record<string, unknown>) =>
      configWith(FEED_CONFIG, raw => {
        const env = z.record(z.string(), z.record(z.string(), z.unknown())).parse(raw.env);
        const localVars = z.record(z.string(), z.unknown()).parse(env.local?.vars);
        return {
          ...raw,
          vars: { ...z.record(z.string(), z.unknown()).parse(raw.vars), ...top },
          env: { ...env, local: { ...env.local, vars: { ...localVars, ...local } } },
        };
      });
    expect(
      utsConfigProblems(
        edited({ STS_URL: STS_ISSUERS.development }, { STS_URL: STS_ISSUERS.development })
      )
    ).toEqual([expect.stringContaining(`${FEED_CONFIG} (top level): STS_URL`)]);
    expect(
      utsConfigProblems(
        edited({ STS_URL: STS_ISSUERS.production }, { STS_URL: STS_ISSUERS.production })
      )
    ).toEqual([expect.stringContaining(`${FEED_CONFIG} (env.local): STS_URL`)]);
  });

  it('lets the local block name the loopback stand-in its end-to-end runs serve', () => {
    const withLocal = configWith(FEED_CONFIG, raw => {
      const env = z.record(z.string(), z.record(z.string(), z.unknown())).parse(raw.env);
      const local = z.record(z.string(), z.unknown()).parse(env.local);
      const vars = z.record(z.string(), z.unknown()).parse(local.vars);
      return {
        ...raw,
        env: { ...env, local: { ...local, vars: { ...vars, STS_URL: 'http://localhost:8825' } } },
      };
    });
    expect(utsConfigProblems(withLocal)).toEqual([]);
  });

  it('configures Apple credentials for production', () => {
    const mint = configAt(MINT_CONFIG).config;
    expect(mint.vars).toMatchObject({
      SIGNIN_APPLE_CLIENT_ID: 'ai.kilo.web',
      SIGNIN_APPLE_TEAM_ID: expect.any(String),
      SIGNIN_APPLE_KEY_ID: expect.any(String),
    });
    expect(mint.vars).not.toHaveProperty('SIGNIN_APPLE_ENABLED');
  });

  it('attests the five registrations for account copy, each at its evidence digest', async () => {
    const vars = Object.fromEntries(
      Object.entries(
        z.record(z.string(), z.unknown()).parse(configAt(MINT_CONFIG).config.vars)
      ).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    );
    const evidence = z
      .record(z.string(), z.unknown())
      .parse(
        JSON.parse(
          readFileSync(join(repoRoot, 'services/uts/import-continuity-evidence.json'), 'utf8')
        )
      );
    expect(vars.UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS).toBe(
      BUNDLED_PRODUCTION_CONTINUITY_SELECTOR
    );
    expect(vars.UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS).toBe(
      BUNDLED_PRODUCTION_CONTINUITY_SELECTOR
    );
    const continuity = importContinuityFor(
      vars,
      {
        environment: 'production',
        endpoints: UTS_ENDPOINTS.production,
        jurisdiction: 'eu',
        relyingParty: { rpId: 'app.kilo.ai', origins: ['https://uts.kiloapps.io'] },
        managerBaseUrl: null,
        loginRotation: { status: 'off' },
      },
      async () => ({
        status: 'read',
        values: {
          SIGNIN_APPLE_PRIVATE_KEY: 'fixture',
          SIGNIN_ANTHROPIC_ASSERTION_PRIVATE_KEY: 'fixture',
          SIGNIN_OPENAI_CLIENT_SECRET: 'fixture',
          SIGNIN_ANACONDA_CLIENT_SECRET: 'fixture',
          SIGNIN_LINKEDIN_CLIENT_SECRET: 'fixture',
        },
      })
    );
    const read = await continuity.read();
    const shared = ['apple', 'anthropic', 'openai', 'linkedin'] as const;
    for (const provider of [...shared, 'anaconda'] as const) {
      const digest = createHash('sha256').update(JSON.stringify(evidence[provider])).digest('hex');
      expect(read[provider]).toMatchObject({
        status: 'attested',
        pair: { utsRegistrationVersion: `sha256:${digest}` },
      });
    }
    for (const provider of shared) {
      const result = read[provider];
      expect(result).toMatchObject({ pair: { basis: 'same_registration' } });
      if (result?.status === 'attested') expect(result.pair.legacy).toEqual(result.pair.uts);
    }
    // UTS has its own Anaconda client; the issuer's public subjects carry over from Web's client.
    expect(read.anaconda).toMatchObject({
      pair: {
        basis: 'public_oidc_subject',
        legacy: {
          issuer: 'https://auth.anaconda.com/api/auth',
          clientId: '8272288e-e862-4a1d-b31f-f06974b24c3f',
        },
        uts: {
          issuer: 'https://auth.anaconda.com/api/auth',
          clientId: vars.SIGNIN_ANACONDA_CLIENT_ID,
        },
      },
    });
    expect(vars.SIGNIN_ANACONDA_CLIENT_ID).not.toBe('8272288e-e862-4a1d-b31f-f06974b24c3f');
    expect(read.gitlab).toEqual({ status: 'unattested' });
  });

  it('keep the feed logs at a 5 percent head sample in every block, and fail a larger or missing one', () => {
    expect(configAt(FEED_CONFIG).config.observability?.logs?.head_sampling_rate).toBe(
      FEED_MAX_LOG_SAMPLING_RATE
    );
    const withObservability = (observability: Record<string, unknown>) =>
      configWith(FEED_CONFIG, raw => ({ ...raw, observability }));
    const blocks = ['(top level)', '(env.local)'];
    expect(
      utsConfigProblems(
        withObservability({ enabled: true, logs: { enabled: true }, traces: { enabled: false } })
      )
    ).toEqual(
      blocks.map(
        where =>
          `${FEED_CONFIG} ${where}: observability.logs.head_sampling_rate resolves to 1; the feed Worker keeps at most 0.05 of its invocation logs`
      )
    );
    expect(
      utsConfigProblems(
        withObservability({
          enabled: true,
          head_sampling_rate: 0.01,
          logs: { enabled: true, head_sampling_rate: 0.1 },
          traces: { enabled: false },
        })
      )
    ).toEqual(
      blocks.map(where =>
        expect.stringContaining(
          `${FEED_CONFIG} ${where}: observability.logs.head_sampling_rate resolves to 0.1`
        )
      )
    );
    expect(
      utsConfigProblems(
        withObservability({ enabled: true, head_sampling_rate: 0.01, traces: { enabled: false } })
      )
    ).toEqual([]);
  });

  it('binds PLAY_INTEGRITY_GCP federated credential only on production uts and never in dev or test configs', () => {
    const prod = configAt(MINT_CONFIG).config as { federated_credentials?: unknown[] };
    const dev = configAt(MINT_DEV_CONFIG).config as { federated_credentials?: unknown[] };
    const test = configAt(MINT_TEST_CONFIG).config as { federated_credentials?: unknown[] };
    expect(prod.federated_credentials).toContainEqual({
      binding: 'PLAY_INTEGRITY_GCP',
      provider: 'gcp',
      workload_identity_provider:
        'projects/477580011579/locations/global/workloadIdentityPools/workers/providers/cloudflare',
      service_account: 'kilo-uts-integrity@kilo-app-integrity.iam.gserviceaccount.com',
      scopes: ['https://www.googleapis.com/auth/playintegrity'],
    });
    expect(dev.federated_credentials ?? []).toEqual([]);
    expect(test.federated_credentials ?? []).toEqual([]);
  });

  describe('feed Worker runtime compatibility parity', () => {
    it('aligns every feed test and fixture config with production', () => {
      expect(feedCompatibilityParityProblems(repoConfigs())).toEqual([]);
    });

    it('fails a test or fixture config whose compatibility_date drifts or is omitted', () => {
      for (const path of [FEED_TEST_CONFIG, FEED_E2E_CONFIG]) {
        expect(
          feedCompatibilityParityProblems(
            configWith(path, raw => ({ ...raw, compatibility_date: '2025-01-01' }))
          )
        ).toEqual([
          expect.stringContaining(
            `${path} (top level): compatibility_date resolves to 2025-01-01; expected 2026-06-10`
          ),
        ]);
        expect(
          feedCompatibilityParityProblems(
            configWith(path, ({ compatibility_date: _date, ...raw }) => raw)
          )
        ).toEqual([
          expect.stringContaining(`${path} (top level): compatibility_date resolves to undefined`),
        ]);
      }
    });

    it('fails a test or fixture config whose compatibility_flags drift, are omitted, or duplicate', () => {
      for (const path of [FEED_TEST_CONFIG, FEED_E2E_CONFIG]) {
        const drifted = configWith(path, raw => ({
          ...raw,
          compatibility_flags: ['nodejs_compat'],
        }));
        expect(feedCompatibilityParityProblems(drifted)).toEqual([
          expect.stringContaining(`${path} (top level): compatibility_flags resolves to`),
        ]);
        const omitted = configWith(path, ({ compatibility_flags: _flags, ...raw }) => raw);
        expect(feedCompatibilityParityProblems(omitted)).toEqual([
          expect.stringContaining(`${path} (top level): compatibility_flags resolves to []`),
        ]);
        const duplicated = configWith(path, raw => ({
          ...raw,
          compatibility_flags: [...(raw.compatibility_flags ?? []), 'nodejs_compat'],
        }));
        expect(feedCompatibilityParityProblems(duplicated)).toEqual([
          expect.stringContaining(`${path} (top level): compatibility_flags resolves to`),
        ]);
      }
    });

    it('compares compatibility_flags as an order-insensitive multiset', () => {
      const reordered = configWith(FEED_TEST_CONFIG, raw => ({
        ...raw,
        compatibility_flags: [...(raw.compatibility_flags ?? [])].reverse(),
      }));
      const e2e = configAt(FEED_E2E_CONFIG).config;
      const e2eReorder = parseWorkerConfig(FEED_E2E_CONFIG, {
        ...structuredClone(e2e),
        compatibility_flags: [...(e2e.compatibility_flags ?? [])].reverse(),
      });
      const localReorder = configWith(FEED_CONFIG, raw => ({
        ...raw,
        env: {
          ...raw.env,
          local: {
            ...raw.env?.local,
            compatibility_flags: [...(raw.compatibility_flags ?? [])].reverse(),
          },
        },
      }));
      const configs = [...reordered.filter(worker => worker.path !== FEED_E2E_CONFIG), e2eReorder];
      expect(feedCompatibilityParityProblems(configs)).toEqual([]);
      expect(feedCompatibilityParityProblems(localReorder)).toEqual([]);
    });

    it('fails an env block that overrides the production compatibility settings', () => {
      const problems = feedCompatibilityParityProblems(
        configWith(FEED_CONFIG, raw => ({
          ...raw,
          env: {
            ...raw.env,
            local: {
              ...raw.env?.local,
              compatibility_date: '2025-01-01',
              compatibility_flags: ['nodejs_compat'],
            },
          },
        }))
      );
      expect(problems).toEqual([
        expect.stringContaining(
          `${FEED_CONFIG} (env.local): compatibility_date resolves to 2025-01-01`
        ),
        expect.stringContaining(`${FEED_CONFIG} (env.local): compatibility_flags resolves to`),
      ]);
    });

    it('fails missing configs and an undefined canonical compatibility_date', () => {
      for (const path of [FEED_TEST_CONFIG, FEED_E2E_CONFIG]) {
        expect(
          feedCompatibilityParityProblems(repoConfigs().filter(worker => worker.path !== path))
        ).toEqual([`${path} is missing`]);
      }
      expect(
        feedCompatibilityParityProblems(repoConfigs().filter(worker => worker.path !== FEED_CONFIG))
      ).toEqual([`${FEED_CONFIG} is missing`]);
      expect(
        feedCompatibilityParityProblems(
          configWith(FEED_CONFIG, ({ compatibility_date: _date, ...raw }) => raw)
        )
      ).toEqual([
        expect.stringContaining(
          `${FEED_CONFIG} (top level): compatibility_date resolves to undefined`
        ),
      ]);
    });

    it('fails drift when the production baseline itself changes', () => {
      const problems = feedCompatibilityParityProblems(
        configWith(FEED_CONFIG, raw => ({
          ...raw,
          compatibility_date: '2026-07-01',
          compatibility_flags: [...(raw.compatibility_flags ?? []), 'global_fetch_strictly_public'],
        }))
      );
      expect(problems).toEqual([
        expect.stringContaining(
          `${FEED_TEST_CONFIG} (top level): compatibility_date resolves to 2026-06-10; expected 2026-07-01`
        ),
        expect.stringContaining(`${FEED_TEST_CONFIG} (top level): compatibility_flags resolves to`),
        expect.stringContaining(
          `${FEED_E2E_CONFIG} (top level): compatibility_date resolves to 2026-06-10; expected 2026-07-01`
        ),
        expect.stringContaining(`${FEED_E2E_CONFIG} (top level): compatibility_flags resolves to`),
      ]);
    });
  });
});
