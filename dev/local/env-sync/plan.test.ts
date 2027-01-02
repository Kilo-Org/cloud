import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { computePlan, computePlanAsync } from './plan';
import { resolveAnnotatedValue } from './parse';
import type { ExampleEntry } from './types';
import { serviceUrl } from '../mobile-env';
import { getService, portOffset } from '../services';
import { renderLocalWorker } from '../auth/worker';

const workerDir = 'services/cloud-agent-next';

type TestRepo = {
  root: string;
  cleanup: () => void;
};

function writeFile(root: string, relPath: string, content: string): void {
  const filePath = path.join(root, relPath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf-8');
}

function createRepo(files: Record<string, string>): TestRepo {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'env-sync-plan-'));
  for (const [relPath, content] of Object.entries(files)) {
    writeFile(root, relPath, content);
  }
  return {
    root,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function createCloudAgentNextRepo(options: {
  envLocal?: string;
  devScript?: string;
  wranglerJsonc: string;
  devVars?: string;
  devVarsExample?: string;
}): TestRepo {
  const files: Record<string, string> = {
    '.env.local': options.envLocal ?? '',
    [`${workerDir}/package.json`]: JSON.stringify(
      { scripts: { dev: options.devScript ?? "wrangler dev --env 'dev'" } },
      null,
      2
    ),
    [`${workerDir}/wrangler.jsonc`]: options.wranglerJsonc,
    [`${workerDir}/.dev.vars.example`]: options.devVarsExample ?? 'R2_ATTACHMENTS_BUCKET=""\n',
  };
  if (options.devVars !== undefined) {
    files[`${workerDir}/.dev.vars`] = options.devVars;
  }
  return createRepo(files);
}

function computeCloudAgentNextPlan(root: string) {
  const plan = computePlan(root, new Set(['cloud-agent-next']));
  assert.equal(plan.missingEnvLocal, false);
  return plan;
}

type RenderedLocalWorker = {
  vars: Record<string, unknown>;
  services: Array<{ binding: string; props?: Record<string, unknown> }>;
  secrets_store_secrets: unknown[];
};

// The strict local profile renders its own Wrangler config: production URLs
// become local origins and secrets come from the local STS.
function renderStrictWorker(relDir: string): RenderedLocalWorker {
  return renderLocalWorker(
    new URL(`../../../${relDir}`, import.meta.url).pathname,
    portOffset
  ) as RenderedLocalWorker;
}

test('local Code Review uses the loopback Cloud Agent URL instead of the production binding', () => {
  const { vars } = renderStrictWorker('services/code-review-infra');
  const port = getService('cloud-agent-next').port;
  assert.equal(vars.CLOUD_AGENT_NEXT_URL, `http://localhost:${port}`);
});

test('local webhook dispatch mints only against the loopback broker and calls the dev Cloud Agent', () => {
  const { vars, services, secrets_store_secrets } = renderStrictWorker(
    'services/webhook-agent-ingest'
  );
  assert.equal(vars.ENVIRONMENT, 'development');
  assert.equal(vars.STS_ENVIRONMENT, 'development');
  assert.equal(vars.STS_ISSUER, `http://localhost:${getService('sts').port}`);
  assert.equal(vars.KILOCLAW_API_URL, `http://localhost:${getService('kiloclaw').port}`);
  assert.equal(
    vars.WEBHOOK_AGENT_URL,
    `http://localhost:${getService('cloudflare-webhook-agent-ingest').port}`
  );
  assert.deepEqual(
    services.find(binding => binding.binding === 'STS'),
    {
      binding: 'STS',
      service: 'sts-local',
      entrypoint: 'SecretsBroker',
      props: { caller: 'cloudflare-webhook-agent-ingest' },
    }
  );
  assert.deepEqual(
    services.find(binding => binding.binding === 'CLOUD_AGENT'),
    {
      binding: 'CLOUD_AGENT',
      service: 'cloud-agent-next-dev',
    }
  );
  assert.deepEqual(secrets_store_secrets, []);
});

// `cloudflare-o11y` is not migrated to the strict local profile, so the generic
// Secrets Store plan paths still provision it from its Wrangler config.
const annotatedSecretWorkerDir = 'services/o11y';
const annotatedSecretService = 'cloudflare-o11y';
const annotatedCapabilitySecretBinding = `{
  "binding": "SCM_SESSION_CAPABILITY_ENCRYPTION_KEY",
  "store_id": "store-id",
  // @dev-generate base64 32
  "secret_name": "SCM_SESSION_CAPABILITY_ENCRYPTION_KEY_DEV"
}`;

function createAnnotatedSecretRepo(options: {
  envLocal?: string;
  devSecretBinding?: string;
  rootSecretBinding?: string;
}): TestRepo {
  const rootSecrets = options.rootSecretBinding
    ? `"secrets_store_secrets": [${options.rootSecretBinding}],`
    : '';
  return createRepo({
    '.env.local': options.envLocal ?? '',
    [`${annotatedSecretWorkerDir}/package.json`]: JSON.stringify({
      scripts: { dev: 'wrangler dev --env dev' },
    }),
    [`${annotatedSecretWorkerDir}/.dev.vars.example`]: '',
    [`${annotatedSecretWorkerDir}/wrangler.jsonc`]: `{
      ${rootSecrets}
      "env": {
        "dev": {
          "secrets_store_secrets": [${options.devSecretBinding ?? annotatedCapabilitySecretBinding}]
        }
      }
    }`,
  });
}

function withFakePnpm(output: string, fn: () => void): void {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'env-sync-bin-'));
  const oldPath = process.env.PATH;
  try {
    const pnpmPath = path.join(binDir, 'pnpm');
    fs.writeFileSync(pnpmPath, `#!/bin/sh\nprintf '%s' ${JSON.stringify(output)}\n`, 'utf-8');
    fs.chmodSync(pnpmPath, 0o755);
    process.env.PATH = `${binDir}${path.delimiter}${oldPath ?? ''}`;
    fn();
  } finally {
    process.env.PATH = oldPath;
    fs.rmSync(binDir, { recursive: true, force: true });
  }
}

function realWebEnvFiles(): Record<string, string> {
  return {
    'config/env/targets.yaml': fs.readFileSync(
      new URL('../../../config/env/targets.yaml', import.meta.url),
      'utf-8'
    ),
    'config/env/local.yaml': fs.readFileSync(
      new URL('../../../config/env/local.yaml', import.meta.url),
      'utf-8'
    ),
    'apps/web/.env.development.local.example': fs.readFileSync(
      new URL('../../../apps/web/.env.development.local.example', import.meta.url),
      'utf-8'
    ),
  };
}

test('overrides the pulled web attachment bucket for nextjs development-local output', () => {
  const repo = createRepo({
    '.env.local': 'CLOUD_AGENT_R2_ATTACHMENTS_BUCKET_NAME=cloud-agent-attachments\n',
    ...realWebEnvFiles(),
  });
  try {
    const plan = computePlan(repo.root, new Set(['nextjs']));
    assert.equal(plan.missingEnvLocal, false);
    assert.deepEqual(
      plan.envDevLocalChanges.find(
        change => change.key === 'CLOUD_AGENT_R2_ATTACHMENTS_BUCKET_NAME'
      ),
      {
        key: 'CLOUD_AGENT_R2_ATTACHMENTS_BUCKET_NAME',
        oldValue: undefined,
        newValue: 'cloud-agent-attachments-dev',
      }
    );
  } finally {
    repo.cleanup();
  }
});

test('generates the auto routing worker URL for local Next.js', () => {
  const repo = createRepo({
    '.env.local': '',
    ...realWebEnvFiles(),
  });
  try {
    const plan = computePlan(repo.root, new Set(['nextjs']));

    assert.deepEqual(
      plan.envDevLocalChanges.find(change => change.key === 'AUTO_ROUTING_WORKER_URL'),
      {
        key: 'AUTO_ROUTING_WORKER_URL',
        oldValue: undefined,
        newValue: `http://localhost:${getService('auto-routing').port}`,
      }
    );
  } finally {
    repo.cleanup();
  }
});

test('generates the user data export Worker URL for local Next.js', () => {
  const repo = createRepo({
    '.env.local': '',
    ...realWebEnvFiles(),
  });
  try {
    const plan = computePlan(repo.root, new Set(['nextjs']));

    assert.deepEqual(
      plan.envDevLocalChanges.find(change => change.key === 'USER_DATA_EXPORT_WORKER_URL'),
      {
        key: 'USER_DATA_EXPORT_WORKER_URL',
        oldValue: undefined,
        newValue: `http://localhost:${getService('user-data-export').port}`,
      }
    );
  } finally {
    repo.cleanup();
  }
});

test('generates the session ingest Worker URL for local Next.js', () => {
  // The web app mints web tickets through Session Ingest, so the generated dev
  // env has to carry the worker URL: without it `activeSessions.createWebTicket`
  // throws PRECONDITION_FAILED ("Session ingest is not configured").
  const repo = createRepo({
    '.env.local': '',
    ...realWebEnvFiles(),
  });
  try {
    const plan = computePlan(repo.root, new Set(['nextjs']));

    assert.deepEqual(
      plan.envDevLocalChanges.find(change => change.key === 'SESSION_INGEST_WORKER_URL'),
      {
        key: 'SESSION_INGEST_WORKER_URL',
        oldValue: undefined,
        newValue: `http://localhost:${getService('cloudflare-session-ingest').port}`,
      }
    );
  } finally {
    repo.cleanup();
  }
});

test('reconciles an incorrect generated web override to its template literal', () => {
  const repo = createRepo({
    '.env.local': 'ATTACHMENTS_BUCKET=production-bucket\n',
    'apps/web/.env.development.local.example':
      '# @override\nATTACHMENTS_BUCKET=development-bucket\n',
    'apps/web/.env.development.local': 'ATTACHMENTS_BUCKET=stale-bucket\n',
  });
  try {
    const plan = computePlan(repo.root, new Set(['nextjs']));
    assert.deepEqual(plan.envDevLocalChanges, [
      {
        key: 'ATTACHMENTS_BUCKET',
        oldValue: 'stale-bucket',
        newValue: 'development-bucket',
      },
    ]);
  } finally {
    repo.cleanup();
  }
});

test('leaves an already correct generated web override unchanged', () => {
  const repo = createRepo({
    '.env.local': 'ATTACHMENTS_BUCKET=production-bucket\n',
    'apps/web/.env.development.local.example':
      '# @override\nATTACHMENTS_BUCKET=development-bucket\n',
    'apps/web/.env.development.local': 'ATTACHMENTS_BUCKET=development-bucket\n',
  });
  try {
    const plan = computePlan(repo.root, new Set(['nextjs']));
    assert.deepEqual(plan.envDevLocalChanges, []);
  } finally {
    repo.cleanup();
  }
});

test('reconciles stale web callback token secret from .env.local', () => {
  const repo = createRepo({
    '.env.local': 'CALLBACK_TOKEN_SECRET=root-callback-secret\n',
    'apps/web/.env.development.local.example': [
      '# @from CALLBACK_TOKEN_SECRET',
      'CALLBACK_TOKEN_SECRET=',
      '',
    ].join('\n'),
    'apps/web/.env.development.local': 'CALLBACK_TOKEN_SECRET=stale-callback-secret\n',
  });
  try {
    const plan = computePlan(repo.root, new Set(['nextjs']));
    assert.deepEqual(plan.envDevLocalChanges, [
      {
        key: 'CALLBACK_TOKEN_SECRET',
        oldValue: 'stale-callback-secret',
        newValue: 'root-callback-secret',
      },
    ]);
  } finally {
    repo.cleanup();
  }
});

test('auto-creates blank shared callback secrets before syncing web env vars', () => {
  const repo = createRepo({
    '.env.local': 'CALLBACK_TOKEN_SECRET=\n',
    'apps/web/.env.development.local.example': [
      '# @from CALLBACK_TOKEN_SECRET',
      'CALLBACK_TOKEN_SECRET=',
      '',
    ].join('\n'),
    'apps/web/.env.development.local': 'CALLBACK_TOKEN_SECRET=stale-callback-secret\n',
  });
  try {
    const plan = computePlan(repo.root, new Set(['nextjs']));
    assert.deepEqual(plan.envLocalAutoCreates, [
      {
        key: 'CALLBACK_TOKEN_SECRET',
        command: 'openssl',
        args: ['rand', '-base64', '32'],
      },
    ]);
    assert.deepEqual(plan.envDevLocalChanges, []);
  } finally {
    repo.cleanup();
  }
});

test('preserves root-first resolution for unannotated web template entries', () => {
  const repo = createRepo({
    '.env.local': 'STRIPE_PRICE_ID=pulled-stripe-price\n',
    'apps/web/.env.development.local.example': 'STRIPE_PRICE_ID=template-stripe-price\n',
  });
  try {
    const plan = computePlan(repo.root, new Set(['nextjs']));
    assert.deepEqual(plan.envDevLocalChanges, [
      {
        key: 'STRIPE_PRICE_ID',
        oldValue: undefined,
        newValue: 'pulled-stripe-price',
      },
    ]);
  } finally {
    repo.cleanup();
  }
});

test('applies an explicit worker override even when root and existing dev vars differ', () => {
  const repo = createRepo({
    '.env.local': 'SHARED_BUCKET=production-bucket\n',
    [`${workerDir}/.dev.vars.example`]: '# @override\nSHARED_BUCKET=development-bucket\n',
    [`${workerDir}/.dev.vars`]: 'SHARED_BUCKET=stale-bucket\n',
  });
  try {
    const plan = computePlan(repo.root, new Set(['cloud-agent-next']));
    assert.deepEqual(plan.devVarsChanges, [
      {
        workerDir,
        isNew: false,
        keyChanges: [
          {
            key: 'SHARED_BUCKET',
            oldValue: 'stale-bucket',
            newValue: 'development-bucket',
          },
        ],
        missingValues: [],
        newFileContent: undefined,
      },
    ]);
  } finally {
    repo.cleanup();
  }
});

test('syncs the meter payer list to an empty list, whatever the local value', () => {
  const meterDir = 'services/container-usage-meter';
  const example = fs.readFileSync(
    new URL('../../../services/container-usage-meter/.dev.vars.example', import.meta.url),
    'utf-8'
  );
  const meterPlan = (envLocal: string, devVars: string) => {
    const repo = createRepo({
      '.env.local': envLocal,
      [`${meterDir}/.dev.vars.example`]: example,
      [`${meterDir}/.dev.vars`]: devVars,
    });
    try {
      const meter = computePlan(repo.root, new Set(['container-usage-meter'])).devVarsChanges.find(
        change => change.workerDir === meterDir
      );
      assert.ok(meter, 'expected a meter .dev.vars plan');
      assert.equal(meter.isNew, false);
      assert.ok(!meter.missingValues.includes('CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS'));
      return meter.keyChanges.find(
        change => change.key === 'CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS'
      );
    } finally {
      repo.cleanup();
    }
  };

  // An existing .dev.vars without the key gets it.
  assert.deepEqual(meterPlan('', 'KILOCODE_BACKEND_BASE_URL=http://localhost:3000\n'), {
    key: 'CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS',
    oldValue: undefined,
    newValue: '',
  });
  // A local enrolment is reset, and .env.local does not set one.
  assert.deepEqual(
    meterPlan(
      'CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS=org-from-env-local\n',
      'CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS=*\n'
    ),
    { key: 'CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS', oldValue: '*', newValue: '' }
  );
});

test('auto-creates blank shared callback secrets before syncing worker dev vars', () => {
  const repo = createRepo({
    '.env.local': 'CALLBACK_TOKEN_SECRET=\n',
    [`${annotatedSecretWorkerDir}/package.json`]: JSON.stringify({
      scripts: { dev: 'wrangler dev' },
    }),
    [`${annotatedSecretWorkerDir}/wrangler.jsonc`]: '{}',
    [`${annotatedSecretWorkerDir}/.dev.vars.example`]: [
      '# @from CALLBACK_TOKEN_SECRET',
      'CALLBACK_TOKEN_SECRET=your-callback-secret-here',
      '',
    ].join('\n'),
    [`${annotatedSecretWorkerDir}/.dev.vars`]: 'CALLBACK_TOKEN_SECRET=\n',
  });
  try {
    const plan = computePlan(repo.root, new Set([annotatedSecretService]));
    assert.equal(plan.missingEnvLocal, false);
    assert.deepEqual(plan.envLocalAutoCreates, [
      {
        key: 'CALLBACK_TOKEN_SECRET',
        command: 'openssl',
        args: ['rand', '-base64', '32'],
      },
    ]);
    assert.deepEqual(plan.devVarsChanges, []);
  } finally {
    repo.cleanup();
  }
});

test('model eval uses only the local issuer and no Secrets Store bindings', () => {
  const rendered = renderStrictWorker('services/model-eval-ingest');
  assert.equal(rendered.vars.STS_ISSUER, `http://localhost:${getService('sts').port}`);
  assert.equal(
    rendered.vars.STS_RESOURCE_ORIGIN,
    `http://localhost:${getService('cloudflare-model-eval-ingest').port}`
  );
  assert.deepEqual(rendered.secrets_store_secrets, []);
});

test('renders the native session sync worker from its strict local profile', () => {
  const syncDir = 'services/session-sync';
  const rendered = renderStrictWorker(syncDir);
  const caller = rendered.services.find(binding => binding.binding === 'STS')?.props?.caller;
  assert.equal(rendered.vars.SECRETS_SOURCE, 'sts');
  assert.equal(rendered.vars.STS_ISSUER, `http://localhost:${getService('sts').port}`);
  assert.equal(
    rendered.vars.STS_RESOURCE_ORIGIN,
    `http://localhost:${getService('cloudflare-session-sync').port}`
  );
  assert.equal(caller, 'session-sync');
  assert.deepEqual(rendered.secrets_store_secrets, []);

  // The migrated worker takes its secrets from STS, so the plan no longer
  // writes a legacy `.dev.vars` or generates a signing key for it.
  const repo = createRepo({
    '.env.local':
      'NEXTAUTH_SECRET=synthetic-auth-key\nINTERNAL_API_SECRET=synthetic-internal-key\n',
    [`${syncDir}/package.json`]: JSON.stringify({ scripts: { dev: 'wrangler dev --env local' } }),
    [`${syncDir}/wrangler.jsonc`]: '{"env":{"local":{"vars":{"ENVIRONMENT":"development"}}}}',
    [`${syncDir}/.dev.vars.example`]: [
      'NEXTAUTH_SECRET=""',
      'SESSION_SYNC_SECRET=""',
      '# @from INTERNAL_API_SECRET',
      'INTERNAL_API_SECRET_PROD=""',
      '',
    ].join('\n'),
  });
  try {
    const plan = computePlan(repo.root, new Set(['cloudflare-session-sync']));
    assert.deepEqual(plan.envLocalAutoCreates, []);
    assert.deepEqual(plan.devVarsChanges, []);
  } finally {
    repo.cleanup();
  }
});

test('generates a blank cron secret and writes it to the web development env', () => {
  const repo = createRepo({
    '.env.local': 'CRON_SECRET=\n',
    ...realWebEnvFiles(),
  });
  try {
    const plan = computePlan(repo.root, new Set(['nextjs']));
    assert.deepEqual(
      plan.envLocalAutoCreates.find(create => create.key === 'CRON_SECRET'),
      { key: 'CRON_SECRET', command: 'openssl', args: ['rand', '-base64', '32'] }
    );
    assert.equal(
      plan.envDevLocalChanges.find(change => change.key === 'CRON_SECRET'),
      undefined
    );

    writeFile(repo.root, '.env.local', 'CRON_SECRET=synthetic-cron-secret\n');
    const ready = computePlan(repo.root, new Set(['nextjs']));
    assert.equal(
      ready.envLocalAutoCreates.find(create => create.key === 'CRON_SECRET'),
      undefined
    );
    assert.deepEqual(
      ready.envDevLocalChanges.find(change => change.key === 'CRON_SECRET'),
      { key: 'CRON_SECRET', oldValue: undefined, newValue: 'synthetic-cron-secret' }
    );
  } finally {
    repo.cleanup();
  }
});

test('syncs generated shared callback secrets into blank worker dev vars', () => {
  const repo = createRepo({
    '.env.local': 'CALLBACK_TOKEN_SECRET=generated-callback-secret\n',
    [`${annotatedSecretWorkerDir}/package.json`]: JSON.stringify({
      scripts: { dev: 'wrangler dev' },
    }),
    [`${annotatedSecretWorkerDir}/wrangler.jsonc`]: '{}',
    [`${annotatedSecretWorkerDir}/.dev.vars.example`]: [
      '# @from CALLBACK_TOKEN_SECRET',
      'CALLBACK_TOKEN_SECRET=your-callback-secret-here',
      '',
    ].join('\n'),
    [`${annotatedSecretWorkerDir}/.dev.vars`]: 'CALLBACK_TOKEN_SECRET=\n',
  });
  try {
    const plan = computePlan(repo.root, new Set([annotatedSecretService]));
    assert.equal(plan.missingEnvLocal, false);
    assert.deepEqual(plan.envLocalAutoCreates, []);
    assert.deepEqual(plan.devVarsChanges, [
      {
        workerDir: annotatedSecretWorkerDir,
        isNew: false,
        keyChanges: [
          {
            key: 'CALLBACK_TOKEN_SECRET',
            oldValue: '',
            newValue: 'generated-callback-secret',
          },
        ],
        missingValues: [],
        newFileContent: undefined,
      },
    ]);
  } finally {
    repo.cleanup();
  }
});

test('treats selected wrangler environment vars as satisfied without copying them', () => {
  const repo = createCloudAgentNextRepo({
    wranglerJsonc: `{
      "vars": {
        "R2_ATTACHMENTS_BUCKET": "cloud-agent-attachments"
      },
      "env": {
        "dev": {
          "vars": {
            "R2_ATTACHMENTS_BUCKET": "cloud-agent-attachments-dev"
          }
        }
      }
    }`,
  });
  try {
    const plan = computeCloudAgentNextPlan(repo.root);
    assert.deepEqual(plan.devVarsChanges, []);
  } finally {
    repo.cleanup();
  }
});

test('treats top-level wrangler vars as satisfied when no environment is selected', () => {
  const repo = createCloudAgentNextRepo({
    devScript: 'wrangler dev',
    devVars: '',
    wranglerJsonc: `{
      "vars": {
        "R2_ATTACHMENTS_BUCKET": "cloud-agent-attachments"
      },
      "env": {
        "dev": {
          "vars": {
            "R2_ATTACHMENTS_BUCKET": "cloud-agent-attachments-dev"
          }
        }
      }
    }`,
  });
  try {
    const plan = computeCloudAgentNextPlan(repo.root);
    assert.deepEqual(plan.devVarsChanges, []);
  } finally {
    repo.cleanup();
  }
});

test('writes example defaults to .dev.vars when they override wrangler vars', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'env-sync-plan-'));
  try {
    writeFile(root, '.env.local', '');
    writeFile(
      root,
      `${workerDir}/package.json`,
      JSON.stringify({ scripts: { dev: 'wrangler dev' } })
    );
    writeFile(
      root,
      `${workerDir}/wrangler.jsonc`,
      `{
        "vars": {
          "FLY_ORG_SLUG": "kilo-679"
        }
      }`
    );
    writeFile(root, `${workerDir}/.dev.vars.example`, 'FLY_ORG_SLUG=kilo-dev\n');

    const plan = computePlan(root, new Set(['cloud-agent-next']));
    assert.equal(plan.missingEnvLocal, false);
    assert.equal(plan.devVarsChanges.length, 1);
    const [change] = plan.devVarsChanges;
    assert.ok(change);
    assert.equal(change.isNew, true);
    assert.ok(change.newFileContent?.includes('FLY_ORG_SLUG=kilo-dev'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('parses wrangler vars with a UTF-8 BOM', () => {
  const repo = createCloudAgentNextRepo({
    devScript: 'wrangler dev',
    devVarsExample: 'R2_ATTACHMENTS_BUCKET=cloud-agent-attachments\n',
    wranglerJsonc: `\uFEFF{
      "vars": {
        "R2_ATTACHMENTS_BUCKET": "cloud-agent-attachments"
      }
    }`,
  });
  try {
    const plan = computeCloudAgentNextPlan(repo.root);
    assert.deepEqual(plan.devVarsChanges, []);
  } finally {
    repo.cleanup();
  }
});

test('preserves commas inside wrangler var strings', () => {
  const repo = createCloudAgentNextRepo({
    devScript: 'wrangler dev',
    devVarsExample: 'R2_ATTACHMENTS_BUCKET=attachments,}\n',
    wranglerJsonc: `{
      "vars": {
        "R2_ATTACHMENTS_BUCKET": "attachments,}"
      }
    }`,
  });
  try {
    const plan = computeCloudAgentNextPlan(repo.root);
    assert.deepEqual(plan.devVarsChanges, []);
  } finally {
    repo.cleanup();
  }
});

test('stringifies structured wrangler var values', () => {
  const repo = createCloudAgentNextRepo({
    devScript: 'wrangler dev',
    devVarsExample: [
      'OBJECT_VAR={"enabled":true}',
      'ARRAY_VAR=["a","b"]',
      'NULL_VAR=null',
      '',
    ].join('\n'),
    wranglerJsonc: `{
      "vars": {
        "OBJECT_VAR": { "enabled": true },
        "ARRAY_VAR": ["a", "b"],
        "NULL_VAR": null
      }
    }`,
  });
  try {
    const plan = computeCloudAgentNextPlan(repo.root);
    assert.deepEqual(plan.devVarsChanges, []);
  } finally {
    repo.cleanup();
  }
});

test('falls back to top-level wrangler vars when the selected environment omits vars', () => {
  const repo = createCloudAgentNextRepo({
    wranglerJsonc: `{
      "vars": {
        "R2_ATTACHMENTS_BUCKET": "cloud-agent-attachments"
      },
      "env": {
        "dev": {
          "name": "cloud-agent-next-dev"
        }
      }
    }`,
  });
  try {
    const plan = computeCloudAgentNextPlan(repo.root);
    assert.deepEqual(plan.devVarsChanges, []);
  } finally {
    repo.cleanup();
  }
});

test('falls back to top-level wrangler vars when the selected environment is missing', () => {
  const repo = createCloudAgentNextRepo({
    wranglerJsonc: `{
      "vars": {
        "R2_ATTACHMENTS_BUCKET": "cloud-agent-attachments"
      }
    }`,
  });
  try {
    const plan = computeCloudAgentNextPlan(repo.root);
    assert.deepEqual(plan.devVarsChanges, []);
  } finally {
    repo.cleanup();
  }
});

test('generates an annotated missing secret directly into the local Secrets Store', () => {
  const repo = createAnnotatedSecretRepo({});
  try {
    withFakePnpm('', () => {
      const plan = computePlan(repo.root, new Set([annotatedSecretService]));
      assert.equal(plan.missingEnvLocal, false);
      assert.deepEqual(plan.devVarsChanges, []);
      assert.deepEqual(plan.envLocalAutoCreates, []);
      assert.deepEqual(plan.secretStoreWarnings, []);
      assert.equal(plan.secretStoreAutoCreates.length, 1);
      const [create] = plan.secretStoreAutoCreates;
      assert.ok(create);
      assert.equal(create.binding.secret_name, 'SCM_SESSION_CAPABILITY_ENCRYPTION_KEY_DEV');
      assert.equal(create.sourceKey, '@dev-generate base64 32');
      assert.equal(Buffer.from(create.value, 'base64').length, 32);
    });
  } finally {
    repo.cleanup();
  }
});

test('generates an annotated secret instead of copying a plaintext env source', () => {
  const repo = createAnnotatedSecretRepo({
    envLocal: 'SCM_SESSION_CAPABILITY_ENCRYPTION_KEY=plaintext-source\n',
  });
  try {
    withFakePnpm('', () => {
      const plan = computePlan(repo.root, new Set([annotatedSecretService]));
      const [create] = plan.secretStoreAutoCreates;
      assert.ok(create);
      assert.equal(create.sourceKey, '@dev-generate base64 32');
      assert.notEqual(create.value, 'plaintext-source');
      assert.equal(Buffer.from(create.value, 'base64').length, 32);
    });
  } finally {
    repo.cleanup();
  }
});

test('leaves the session share signing secret to the strict local profile', () => {
  const sessionIngestDir = 'services/session-ingest';
  const wranglerConfig = fs.readFileSync(
    new URL(`../../../${sessionIngestDir}/wrangler.jsonc`, import.meta.url),
    'utf-8'
  );

  const repo = createRepo({
    '.env.local':
      'NEXTAUTH_SECRET=synthetic-auth-key\nINTERNAL_API_SECRET=synthetic-internal-key\n',
    [`${sessionIngestDir}/package.json`]: fs.readFileSync(
      new URL(`../../../${sessionIngestDir}/package.json`, import.meta.url),
      'utf-8'
    ),
    [`${sessionIngestDir}/wrangler.jsonc`]: wranglerConfig,
  });
  try {
    withFakePnpm('', () => {
      const plan = computePlan(repo.root, new Set(['cloudflare-session-ingest']));
      assert.deepEqual(plan.secretStoreAutoCreates, []);
      assert.deepEqual(plan.secretStoreWarnings, []);
    });
  } finally {
    repo.cleanup();
  }

  const rendered = renderStrictWorker(sessionIngestDir);
  assert.equal(rendered.vars.SECRETS_SOURCE, 'sts');
  assert.deepEqual(rendered.secrets_store_secrets, []);
});

test('keeps the session-ingest web routes on the dual receiver locally', () => {
  const { vars } = renderStrictWorker('services/session-ingest');
  // The local launcher labels the receiver development and pins no canonical resource origin, so the
  // strict production value would answer both web routes with 500 server_misconfigured.
  assert.equal(vars.STS_ENVIRONMENT, 'development');
});

test('applies generation only to the annotated Secrets Store binding', () => {
  const repo = createAnnotatedSecretRepo({
    rootSecretBinding: `{
      "binding": "SHARED_SECRET",
      "store_id": "shared-store",
      // @dev-generate base64 32
      "secret_name": "SHARED_SECRET"
    }`,
    devSecretBinding: `{
      "binding": "SHARED_SECRET",
      "store_id": "shared-store",
      "secret_name": "SHARED_SECRET"
    }`,
  });
  try {
    withFakePnpm('', () => {
      const plan = computePlan(repo.root, new Set([annotatedSecretService]));
      assert.deepEqual(plan.secretStoreAutoCreates, []);
      assert.deepEqual(plan.secretStoreWarnings, [
        {
          workerDir: annotatedSecretWorkerDir,
          bindings: [
            {
              binding: 'SHARED_SECRET',
              store_id: 'shared-store',
              secret_name: 'SHARED_SECRET',
            },
          ],
        },
      ]);
    });
  } finally {
    repo.cleanup();
  }
});

test('rejects malformed Secrets Store generation annotations', () => {
  const repo = createAnnotatedSecretRepo({
    devSecretBinding: `{
      "binding": "SCM_SESSION_CAPABILITY_ENCRYPTION_KEY",
      "store_id": "store-id",
      // @dev-generate base64 nope
      "secret_name": "SCM_SESSION_CAPABILITY_ENCRYPTION_KEY_DEV"
    }`,
  });
  try {
    assert.throws(
      () => computePlan(repo.root, new Set([annotatedSecretService])),
      /Invalid @dev-generate directive/
    );
  } finally {
    repo.cleanup();
  }
});

test('rejects reserved generated-secret metadata in source Wrangler config', () => {
  const repo = createAnnotatedSecretRepo({
    devSecretBinding: `{
      "binding": "SCM_SESSION_CAPABILITY_ENCRYPTION_KEY",
      "store_id": "store-id",
      "__kilo\\u005fdev_generated_base64_bytes_0": 4096,
      "secret_name": "SCM_SESSION_CAPABILITY_ENCRYPTION_KEY_DEV"
    }`,
  });
  try {
    assert.throws(
      () => computePlan(repo.root, new Set([annotatedSecretService])),
      /reserved for generated-secret metadata/
    );
  } finally {
    repo.cleanup();
  }
});

test('preserves an existing generated local Secrets Store secret', () => {
  const repo = createAnnotatedSecretRepo({});
  try {
    withFakePnpm('SCM_SESSION_CAPABILITY_ENCRYPTION_KEY_DEV\n', () => {
      const plan = computePlan(repo.root, new Set([annotatedSecretService]));
      assert.deepEqual(plan.secretStoreAutoCreates, []);
      assert.deepEqual(plan.secretStoreWarnings, []);
    });
  } finally {
    repo.cleanup();
  }
});

test('refreshes an existing source-backed local Secrets Store secret', () => {
  const repo = createRepo({
    '.env.local': 'NEXTAUTH_SECRET=local-nextauth-secret\n',
    [`${annotatedSecretWorkerDir}/package.json`]: JSON.stringify({
      scripts: { dev: 'wrangler dev' },
    }),
    [`${annotatedSecretWorkerDir}/wrangler.jsonc`]: `{
      "secrets_store_secrets": [{
        "binding": "NEXTAUTH_SECRET",
        "store_id": "store-id",
        "secret_name": "NEXTAUTH_SECRET_PROD"
      }]
    }`,
  });
  try {
    withFakePnpm('NEXTAUTH_SECRET_PROD\n', () => {
      const plan = computePlan(repo.root, new Set([annotatedSecretService]));
      assert.equal(plan.secretStoreAutoCreates.length, 1);
      assert.equal(plan.secretStoreAutoCreates[0]?.value, 'local-nextauth-secret');
    });
  } finally {
    repo.cleanup();
  }
});

test('check mode accepts an existing source-backed local Secrets Store secret', () => {
  const repo = createRepo({
    '.env.local': 'NEXTAUTH_SECRET=local-nextauth-secret\n',
    [`${annotatedSecretWorkerDir}/package.json`]: JSON.stringify({
      scripts: { dev: 'wrangler dev' },
    }),
    [`${annotatedSecretWorkerDir}/wrangler.jsonc`]: `{
      "secrets_store_secrets": [{
        "binding": "NEXTAUTH_SECRET",
        "store_id": "store-id",
        "secret_name": "NEXTAUTH_SECRET_PROD"
      }]
    }`,
  });
  try {
    withFakePnpm('NEXTAUTH_SECRET_PROD\n', () => {
      const plan = computePlan(repo.root, new Set([annotatedSecretService]), false);
      assert.deepEqual(plan.secretStoreAutoCreates, []);
    });
  } finally {
    repo.cleanup();
  }
});

test('checks independent local Secrets Store persistence directories concurrently', async () => {
  const repo = createRepo({
    '.env.local': [
      'NEXTAUTH_SECRET=local-nextauth-secret',
      'INTERNAL_API_SECRET=local-internal-secret',
      '',
    ].join('\n'),
    'services/scim-sync/package.json': JSON.stringify({ scripts: { dev: 'wrangler dev' } }),
    'services/scim-sync/wrangler.jsonc': `{
      "secrets_store_secrets": [{
        "binding": "NEXTAUTH_SECRET",
        "store_id": "store-id",
        "secret_name": "NEXTAUTH_SECRET_PROD"
      }]
    }`,
    [`${annotatedSecretWorkerDir}/package.json`]: JSON.stringify({
      scripts: { dev: 'wrangler dev' },
    }),
    [`${annotatedSecretWorkerDir}/wrangler.jsonc`]: `{
      "secrets_store_secrets": [{
        "binding": "INTERNAL_API_SECRET",
        "store_id": "store-id",
        "secret_name": "INTERNAL_API_SECRET_DEV"
      }]
    }`,
  });
  let active = 0;
  let maxActive = 0;
  const calls: string[] = [];
  try {
    const plan = await computePlanAsync(
      repo.root,
      new Set(['cloudflare-scim-sync', annotatedSecretService]),
      false,
      {
        concurrency: 2,
        listSecrets: async (_repoRoot, workerDir) => {
          calls.push(workerDir);
          active++;
          maxActive = Math.max(maxActive, active);
          await new Promise(resolve => setTimeout(resolve, 20));
          active--;
          return workerDir === 'services/scim-sync'
            ? 'NEXTAUTH_SECRET_PROD\n'
            : 'INTERNAL_API_SECRET_DEV\n';
        },
      }
    );

    assert.equal(maxActive, 2);
    assert.deepEqual(calls.sort(), [annotatedSecretWorkerDir, 'services/scim-sync']);
    assert.deepEqual(plan.secretStoreAutoCreates, []);
  } finally {
    repo.cleanup();
  }
});

test('auto-creates a NEXTAUTH Secrets Store binding from .env.local', () => {
  const repo = createRepo({
    '.env.local': 'NEXTAUTH_SECRET=local-nextauth-secret\n',
    [`${annotatedSecretWorkerDir}/package.json`]: JSON.stringify({
      scripts: { dev: 'wrangler dev' },
    }),
    [`${annotatedSecretWorkerDir}/wrangler.jsonc`]: `{
      "secrets_store_secrets": [
        {
          "binding": "NEXTAUTH_SECRET",
          "store_id": "store-id",
          "secret_name": "NEXTAUTH_SECRET_PROD"
        }
      ]
    }`,
  });
  try {
    withFakePnpm('', () => {
      const plan = computePlan(repo.root, new Set([annotatedSecretService]));
      assert.equal(plan.missingEnvLocal, false);
      assert.deepEqual(plan.secretStoreWarnings, []);
      assert.equal(plan.secretStoreAutoCreates.length, 1);
      assert.deepEqual(plan.secretStoreAutoCreates[0], {
        workerDir: annotatedSecretWorkerDir,
        binding: {
          binding: 'NEXTAUTH_SECRET',
          store_id: 'store-id',
          secret_name: 'NEXTAUTH_SECRET_PROD',
        },
        sourceKey: 'NEXTAUTH_SECRET',
        value: 'local-nextauth-secret',
      });
    });
  } finally {
    repo.cleanup();
  }
});

test('points the strict local auto routing worker at the local gateway', () => {
  const rendered = renderStrictWorker('services/auto-routing');
  const caller = rendered.services.find(binding => binding.binding === 'STS')?.props?.caller;
  assert.equal(
    rendered.vars.KILO_AI_GATEWAY_BASE_URL,
    `http://localhost:${getService('ai-gateway').port}`
  );
  assert.equal(rendered.vars.SECRETS_SOURCE, 'sts');
  assert.equal(
    rendered.vars.STS_RESOURCE_ORIGIN,
    `http://localhost:${getService('auto-routing').port}`
  );
  assert.equal(caller, 'auto-routing');
  assert.ok(rendered.services.some(binding => binding.binding === 'UTS_FEED'));
  assert.deepEqual(rendered.secrets_store_secrets, []);
  // Legacy `*_AUTH` switches are dropped rather than inherited.
  for (const value of Object.values(rendered.vars)) assert.notEqual(value, 'legacy');
});

test('runs the local benchmark Web mint on the shared secret, not the production STS proof', () => {
  const { vars } = renderStrictWorker('services/auto-routing-benchmark');
  // The renderer rewrites KILO_WEB_API_BASE_URL to loopback, where the STS sender would refuse
  // the mint, so production's `sts` switch is dropped and the worker sends the shared secret.
  assert.equal(vars.BENCHMARK_BOT_MINT_SENDER_AUTH, undefined);
  assert.equal(vars.KILO_WEB_API_BASE_URL, `http://localhost:${getService('nextjs').port}`);
});

test('renders kilo-chat without local Secrets Store bindings', () => {
  const rendered = renderStrictWorker('services/kilo-chat');
  const caller = rendered.services.find(binding => binding.binding === 'STS')?.props?.caller;
  assert.equal(rendered.vars.SECRETS_SOURCE, 'sts');
  assert.equal(caller, 'kilo-chat-local');
  assert.deepEqual(rendered.secrets_store_secrets, []);

  // The gateway token now arrives through STS, not a locally provisioned
  // Secrets Store binding copied from the kiloclaw dev vars.
  const kiloChatDir = 'services/kilo-chat';
  const repo = createRepo({
    '.env.local': 'NEXTAUTH_SECRET=local-nextauth-secret\n',
    [`${annotatedSecretWorkerDir}/.dev.vars.example`]:
      'GATEWAY_TOKEN_SECRET=dev-gateway-secret-kiloclaw\n',
    [`${kiloChatDir}/package.json`]: fs.readFileSync(
      new URL(`../../../${kiloChatDir}/package.json`, import.meta.url),
      'utf-8'
    ),
    [`${kiloChatDir}/wrangler.jsonc`]: fs.readFileSync(
      new URL(`../../../${kiloChatDir}/wrangler.jsonc`, import.meta.url),
      'utf-8'
    ),
  });
  try {
    withFakePnpm('NEXTAUTH_SECRET_PROD\n', () => {
      const plan = computePlan(repo.root, new Set(['kilo-chat']));
      assert.equal(plan.missingEnvLocal, false);
      assert.deepEqual(plan.secretStoreWarnings, []);
      assert.deepEqual(plan.secretStoreAutoCreates, []);
    });
  } finally {
    repo.cleanup();
  }
});

test('only provisions the selected local binding, not the production binding', () => {
  const repo = createRepo({
    '.env.local': 'GATEWAY_TOKEN_SECRET=base-secret\n',
    [`${annotatedSecretWorkerDir}/.dev.vars.example`]: [
      'GATEWAY_TOKEN_SECRET=dev-gateway-secret-kiloclaw',
      'GATEWAY_TOKEN_SECRET_DEV=dev-gateway-secret-kiloclaw-dev',
      '',
    ].join('\n'),
    [`${annotatedSecretWorkerDir}/package.json`]: JSON.stringify({
      scripts: { dev: `wrangler dev --env local --name ${annotatedSecretService}` },
    }),
    [`${annotatedSecretWorkerDir}/wrangler.jsonc`]: `{
      "secrets_store_secrets": [
        {
          "binding": "GATEWAY_TOKEN_SECRET",
          "store_id": "store-id",
          "secret_name": "GATEWAY_TOKEN_SECRET"
        }
      ],
      "env": {
        "local": {
          "secrets_store_secrets": [
            {
              "binding": "GATEWAY_TOKEN_SECRET",
              "store_id": "store-id",
              "secret_name": "GATEWAY_TOKEN_SECRET_DEV"
            }
          ]
        }
      }
    }`,
  });
  try {
    withFakePnpm('', () => {
      const plan = computePlan(repo.root, new Set([annotatedSecretService]));
      assert.equal(plan.missingEnvLocal, false);
      assert.deepEqual(plan.secretStoreWarnings, []);
      assert.deepEqual(plan.secretStoreAutoCreates, [
        {
          workerDir: annotatedSecretWorkerDir,
          binding: {
            binding: 'GATEWAY_TOKEN_SECRET',
            store_id: 'store-id',
            secret_name: 'GATEWAY_TOKEN_SECRET_DEV',
          },
          sourceKey: `${annotatedSecretWorkerDir}/.dev.vars.example:GATEWAY_TOKEN_SECRET_DEV`,
          value: 'dev-gateway-secret-kiloclaw-dev',
        },
      ]);
    });
  } finally {
    repo.cleanup();
  }
});

test('does not execute unrelated @exec annotations while discovering filtered secret sources', () => {
  const repo = createRepo({
    '.env.local': '',
    'services/scim-sync/.dev.vars.example': [
      '# @exec node -e console.log("exec-secret")',
      'DEV_CREATOR=',
      '',
    ].join('\n'),
    [`${annotatedSecretWorkerDir}/package.json`]: JSON.stringify({
      scripts: { dev: 'wrangler dev' },
    }),
    [`${annotatedSecretWorkerDir}/.dev.vars.example`]: 'KEEP_ME=1\n',
    [`${annotatedSecretWorkerDir}/wrangler.jsonc`]: `{
      "secrets_store_secrets": [
        {
          "binding": "DEV_CREATOR",
          "store_id": "store-id",
          "secret_name": "DEV_CREATOR"
        }
      ]
    }`,
  });
  try {
    withFakePnpm('', () => {
      const plan = computePlan(repo.root, new Set([annotatedSecretService]));
      assert.equal(plan.missingEnvLocal, false);
      assert.deepEqual(plan.secretStoreAutoCreates, []);
      assert.deepEqual(plan.secretStoreWarnings, [
        {
          workerDir: annotatedSecretWorkerDir,
          bindings: [
            {
              binding: 'DEV_CREATOR',
              store_id: 'store-id',
              secret_name: 'DEV_CREATOR',
            },
          ],
        },
      ]);
      assert.deepEqual(plan.execWarnings, []);
    });
  } finally {
    repo.cleanup();
  }
});

test('keeps .env.local values ahead of wrangler vars for local overrides', () => {
  const repo = createCloudAgentNextRepo({
    envLocal: 'R2_ATTACHMENTS_BUCKET=local-attachments\n',
    devVars: '',
    wranglerJsonc: `{
      "vars": {
        "R2_ATTACHMENTS_BUCKET": "cloud-agent-attachments"
      },
      "env": {
        "dev": {
          "vars": {
            "R2_ATTACHMENTS_BUCKET": "cloud-agent-attachments-dev"
          }
        }
      }
    }`,
  });
  try {
    const plan = computeCloudAgentNextPlan(repo.root);
    assert.equal(plan.devVarsChanges.length, 1);
    const [change] = plan.devVarsChanges;
    assert.ok(change);
    assert.deepEqual(change.missingValues, []);
    assert.equal(
      change.keyChanges.find(keyChange => keyChange.key === 'R2_ATTACHMENTS_BUCKET')?.newValue,
      'local-attachments'
    );
  } finally {
    repo.cleanup();
  }
});

test('preserves host.docker.internal in @url defaults for useLanIp services', () => {
  const repo = createRepo({
    '.env.local': '',
    [`${workerDir}/package.json`]: JSON.stringify(
      { scripts: { dev: "wrangler dev --env 'dev'" } },
      null,
      2
    ),
    [`${workerDir}/wrangler.jsonc`]: '{ "dev": { "port": 8794 } }',
    [`${workerDir}/.dev.vars.example`]: [
      '# @url nextjs',
      'KILOCODE_BACKEND_BASE_URL=http://host.docker.internal:3000',
      '# @url cloud-agent-next',
      'WORKER_URL=http://host.docker.internal:8794',
      '# @url nextjs',
      'ALLOWED_ORIGINS=http://localhost:3000',
      '',
    ].join('\n'),
  });
  try {
    const plan = computePlan(repo.root, new Set(['cloud-agent-next']));
    const nextjsPort = getService('nextjs').port;
    const cloudAgentPort = getService('cloud-agent-next').port;
    assert.equal(plan.missingEnvLocal, false);
    assert.equal(plan.devVarsChanges.length, 1);
    const [change] = plan.devVarsChanges;
    assert.ok(change);
    assert.equal(change.isNew, true);
    const content = change.newFileContent ?? '';
    assert.ok(
      content.includes(`KILOCODE_BACKEND_BASE_URL=http://host.docker.internal:${nextjsPort}`)
    );
    assert.ok(content.includes(`WORKER_URL=http://host.docker.internal:${cloudAgentPort}`));
    // For useLanIp services, ORIGINS keys keep the localhost entry and may also append a LAN entry.
    assert.ok(content.includes(`ALLOWED_ORIGINS=http://localhost:${nextjsPort}`));
  } finally {
    repo.cleanup();
  }
});

test('does not overwrite existing public sandbox tunnel URLs', () => {
  const repo = createRepo({
    '.env.local': '',
    [`${workerDir}/package.json`]: JSON.stringify(
      { scripts: { dev: "wrangler dev --env 'dev'" } },
      null,
      2
    ),
    [`${workerDir}/wrangler.jsonc`]: '{ "dev": { "port": 8794 } }',
    [`${workerDir}/.dev.vars.example`]: [
      '# @url nextjs',
      'KILOCODE_BACKEND_BASE_URL=http://localhost:3000',
      '# @url nextjs/api',
      'KILO_OPENROUTER_BASE=http://localhost:3000/api',
      '',
    ].join('\n'),
    [`${workerDir}/.dev.vars`]: [
      'KILOCODE_BACKEND_BASE_URL=https://backend.trycloudflare.com',
      'KILO_OPENROUTER_BASE=https://backend.trycloudflare.com/api',
      '',
    ].join('\n'),
  });
  try {
    const plan = computePlan(repo.root, new Set(['cloud-agent-next']));
    assert.equal(plan.missingEnvLocal, false);
    const change = plan.devVarsChanges.find(item => item.workerDir === workerDir);
    assert.ok(!change?.keyChanges.some(item => item.key === 'KILOCODE_BACKEND_BASE_URL'));
    assert.ok(!change?.keyChanges.some(item => item.key === 'KILO_OPENROUTER_BASE'));
  } finally {
    repo.cleanup();
  }
});

test('preserves localhost in worker-side @url defaults for useLanIp services', () => {
  const repo = createRepo({
    '.env.local': '',
    [`${workerDir}/package.json`]: JSON.stringify(
      { scripts: { dev: "wrangler dev --env 'dev'" } },
      null,
      2
    ),
    [`${workerDir}/wrangler.jsonc`]: '{ "dev": { "port": 8794 } }',
    [`${workerDir}/.dev.vars.example`]: [
      '# @url nextjs',
      'KILOCODE_BACKEND_BASE_URL=http://localhost:3000',
      '# @url nextjs/api',
      'KILO_OPENROUTER_BASE=http://localhost:3000/api',
      '# @url cloud-agent-next',
      'WORKER_URL=http://host.docker.internal:8794',
      '',
    ].join('\n'),
  });
  try {
    const plan = computePlan(repo.root, new Set(['cloud-agent-next']));
    const nextjsPort = getService('nextjs').port;
    const cloudAgentPort = getService('cloud-agent-next').port;
    assert.equal(plan.missingEnvLocal, false);
    assert.equal(plan.devVarsChanges.length, 1);
    const [change] = plan.devVarsChanges;
    assert.ok(change);
    assert.equal(change.isNew, true);
    const content = change.newFileContent ?? '';
    assert.ok(content.includes(`KILOCODE_BACKEND_BASE_URL=http://localhost:${nextjsPort}`));
    assert.ok(content.includes(`KILO_OPENROUTER_BASE=http://localhost:${nextjsPort}/api`));
    assert.ok(content.includes(`WORKER_URL=http://host.docker.internal:${cloudAgentPort}`));
  } finally {
    repo.cleanup();
  }
});

function originsEntry(key: string, servicesNames: string[]): ExampleEntry {
  return {
    key,
    defaultValue: 'http://localhost:3000',
    annotation: {
      type: 'url',
      services: servicesNames.map(name => ({ name })),
    },
  };
}

test('emits paired localhost and LAN origins for ORIGINS keys when serviceUsesLanIp is true', () => {
  const entry = originsEntry('WS_ALLOWED_ORIGINS', ['nextjs', 'cloud-agent-next']);
  const { value } = resolveAnnotatedValue(entry.key, entry, new Map(), '192.168.1.10', true);
  const nextjsPort = getService('nextjs').port;
  const cloudAgentPort = getService('cloud-agent-next').port;
  const expected = [
    `http://localhost:${nextjsPort}`,
    serviceUrl('192.168.1.10', 'nextjs', 'http'),
    `http://localhost:${cloudAgentPort}`,
    serviceUrl('192.168.1.10', 'cloud-agent-next', 'http'),
  ].join(',');
  assert.equal(value, expected);
});

test('emits only localhost origins for ORIGINS keys when serviceUsesLanIp is false', () => {
  const entry = originsEntry('WS_ALLOWED_ORIGINS', ['nextjs', 'cloud-agent-next']);
  const { value } = resolveAnnotatedValue(entry.key, entry, new Map(), '192.168.1.10', false);
  const nextjsPort = getService('nextjs').port;
  const cloudAgentPort = getService('cloud-agent-next').port;
  assert.equal(value, `http://localhost:${nextjsPort},http://localhost:${cloudAgentPort}`);
});

test('emits only localhost origins for ORIGINS keys when lanIp is unset', () => {
  const entry = originsEntry('WS_ALLOWED_ORIGINS', ['nextjs', 'cloud-agent-next']);
  const { value } = resolveAnnotatedValue(entry.key, entry, new Map(), undefined, true);
  const nextjsPort = getService('nextjs').port;
  const cloudAgentPort = getService('cloud-agent-next').port;
  assert.equal(value, `http://localhost:${nextjsPort},http://localhost:${cloudAgentPort}`);
});

test('generates the meter alert URL from the local web service', () => {
  const meterDir = 'services/container-usage-meter';
  const example = fs.readFileSync(
    new URL(`../../../${meterDir}/.dev.vars.example`, import.meta.url),
    'utf8'
  );
  const repo = createRepo({
    '.env.local': '',
    [`${meterDir}/package.json`]: JSON.stringify({ scripts: { dev: 'wrangler dev' } }),
    [`${meterDir}/wrangler.jsonc`]:
      '{ "vars": { "KILOCODE_BACKEND_BASE_URL": "https://api.kilo.ai" } }',
    [`${meterDir}/.dev.vars.example`]: example,
  });
  try {
    const plan = computePlan(repo.root, new Set(['container-usage-meter']));
    const content = plan.devVarsChanges[0]?.newFileContent;
    assert.ok(
      content?.includes(`KILOCODE_BACKEND_BASE_URL=http://localhost:${getService('nextjs').port}`)
    );
    assert.ok(!content?.includes('https://api.kilo.ai'));
  } finally {
    repo.cleanup();
  }
});
