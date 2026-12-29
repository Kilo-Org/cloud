import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const SCRIPT = fileURLToPath(new URL('./drift-notify.mjs', import.meta.url));
const ROOTS = 'infra/gcp infra/vercel';
const CLEAN = 'import=0 create=0 update=0 delete=0 replace=0 forget=0 move=0';
const DRIFT = 'import=0 create=1 update=0 delete=0 replace=0 forget=0 move=0';
const RUN = 'https://github.com/Kilo-Org/cloud/actions/runs/123';

function line(root, state, counts = state === 'unchecked' ? '-' : CLEAN) {
  return `${root} ${state} ${counts}`;
}

const INV_CLEAN = [
  'inventory d1 clean undeclared=0',
  'inventory kv clean undeclared=0',
  'inventory r2 clean undeclared=0',
  'inventory queues clean undeclared=0',
  'inventory hyperdrive clean undeclared=0',
  'inventory r2-retention clean mismatches=0',
];
const INV_MESSAGE = [
  'd1: clean (undeclared=0)',
  'kv: clean (undeclared=0)',
  'r2: clean (undeclared=0)',
  'queues: clean (undeclared=0)',
  'hyperdrive: clean (undeclared=0)',
  'r2-retention: clean (mismatches=0)',
];
const INV_TYPES = 'd1,kv,r2,queues,hyperdrive,r2-retention';

function summary(...lines) {
  return [...lines, ...INV_CLEAN].join('\n');
}

test('outside the test mode, only the exact Slack webhook host is accepted', async () => {
  // The preload replaces fetch, so no request leaves this process.
  const preload = `data:text/javascript,${encodeURIComponent(
    "globalThis.fetch = async url => { process.stdout.write('posted ' + url); return new Response('ok'); };"
  )}`;
  const send = url =>
    run(
      [
        '--label',
        'cloud',
        '--roots',
        'infra/gcp',
        '--summary',
        '',
        '--result',
        'failure',
        '--webhook-env',
        'HOOK',
      ],
      { DRIFT_NOTIFY_TEST: '', HOOK: url, NODE_OPTIONS: `--import=${preload}` }
    );
  for (const url of [
    'https://evilhooks.slack.com/services/a',
    'https://hooks.slack.com.example.com/services/a',
    'http://hooks.slack.com/services/a',
    'https://hooks.slack.com:8443/services/a',
    'https://user@hooks.slack.com/services/a',
    'https://hooks.slack.com/other/a',
  ]) {
    const refused = await send(url);
    assert.equal(refused.status, 1, url);
    assert.equal(refused.stdout, '', url);
    assert.match(refused.stderr, /webhook_unprovisioned/u);
  }
  const accepted = await send('https://HOOKS.slack.com/services/a');
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(accepted.stdout, 'posted https://hooks.slack.com/services/a');
});

async function withServer(handler, fn) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const request = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: raw ? JSON.parse(raw) : null,
    };
    requests.push(request);
    await handler(request, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    return await fn(base, requests);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

function reply(res, status, body = '') {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function run(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      env: {
        ...process.env,
        DRIFT_NOTIFY_TEST: '1',
        GITHUB_ACTIONS: '',
        GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_REPOSITORY: 'Kilo-Org/cloud',
        GITHUB_RUN_ID: '123',
        ...env,
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => (stdout += chunk));
    child.stderr.on('data', chunk => (stderr += chunk));
    const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
    child.on('error', reject);
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr });
    });
  });
}

function webhookArgs(rootList, text, result = 'success', inventoryTypes = INV_TYPES) {
  const args = ['--label', 'cloud', '--roots', rootList, '--summary', text, '--result', result];
  if (inventoryTypes) args.push('--inventory', inventoryTypes);
  return [...args, '--webhook-env', 'TEST_WEBHOOK'];
}

function slackTexts(requests) {
  const posts = requests.filter(request => request.url.startsWith('/services/'));
  assert.ok(posts.length > 0);
  for (const post of posts) assert.equal(post.method, 'POST');
  return posts.map(post => post.body.text);
}

function slackText(requests) {
  const texts = slackTexts(requests);
  assert.equal(texts.length, 1);
  return texts[0];
}

test('clean run is silent and does not fetch the webhook', async () => {
  await withServer(
    (request, res) => reply(res, 200),
    async (base, requests) => {
      const text = summary(line('infra/gcp', 'clean'), line('infra/vercel', 'clean'));
      const result = await run(webhookArgs(ROOTS, text), {
        TEST_WEBHOOK: `${base}/services/hook`,
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(requests.length, 0);
    }
  );
});

test('an unknown inventory type is an error, never silent', async () => {
  const result = await run(
    webhookArgs('infra/gcp', line('infra/gcp', 'clean'), 'success', 'bogus'),
    { TEST_WEBHOOK: 'https://hooks.slack.com/services/x' }
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Invalid --inventory/);
});

test('without --inventory, clean roots stay silent even with no inventory lines', async () => {
  await withServer(
    (request, res) => reply(res, 200),
    async (base, requests) => {
      const result = await run(
        webhookArgs('infra/gcp', line('infra/gcp', 'clean'), 'success', null),
        { TEST_WEBHOOK: `${base}/services/hook` }
      );
      assert.equal(result.status, 0, result.stderr);
      assert.equal(requests.length, 0);
    }
  );
});

test('one root clean and one drifting posts one message with both root states', async () => {
  await withServer(
    (request, res) => reply(res, 200),
    async (base, requests) => {
      const text = summary(line('infra/gcp', 'clean'), line('infra/vercel', 'drift', DRIFT));
      const result = await run(webhookArgs(ROOTS, text), {
        TEST_WEBHOOK: `${base}/services/hook`,
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(
        slackText(requests),
        [
          'bot: cloud infra drift',
          `run: ${RUN}`,
          `infra/gcp: clean (${CLEAN})`,
          `infra/vercel: drift (${DRIFT})`,
          ...INV_MESSAGE,
        ].join('\n')
      );
    }
  );
});

test('an unchecked and clean root always posts one message', async () => {
  await withServer(
    (request, res) => reply(res, 200),
    async (base, requests) => {
      const text = summary(line('infra/gcp', 'unchecked'), line('infra/vercel', 'clean'));
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const result = await run(webhookArgs(ROOTS, text), {
          TEST_WEBHOOK: `${base}/services/hook`,
        });
        assert.equal(result.status, 0, result.stderr);
      }
      const messages = slackTexts(requests);
      assert.equal(messages.length, 2);
      assert.match(messages[0], /^infra\/gcp: unchecked \(-\)$/m);
      assert.match(messages[0], new RegExp(`^infra/vercel: clean \\(${CLEAN}\\)$`, 'm'));
    }
  );
});

test('missing output or a missing root line counts as unchecked', async () => {
  await withServer(
    (request, res) => reply(res, 200),
    async (base, requests) => {
      const empty = await run(webhookArgs(ROOTS, ''), {
        TEST_WEBHOOK: `${base}/services/hook`,
      });
      assert.equal(empty.status, 0, empty.stderr);
      let messages = slackTexts(requests);
      assert.equal(messages.length, 1);
      assert.match(messages[0], /^infra\/gcp: unchecked \(missing result\)$/m);
      assert.match(messages[0], /^infra\/vercel: unchecked \(missing result\)$/m);
      const partial = await run(webhookArgs(ROOTS, line('infra/gcp', 'clean')), {
        TEST_WEBHOOK: `${base}/services/hook`,
      });
      assert.equal(partial.status, 0, partial.stderr);
      messages = slackTexts(requests);
      assert.equal(messages.length, 2);
      assert.match(messages[1], /^infra\/vercel: unchecked \(missing result\)$/m);
    }
  );
});

test('root order in the summary never changes the message', async () => {
  await withServer(
    (request, res) => reply(res, 200),
    async (base, requests) => {
      const ordered = summary(line('infra/gcp', 'clean'), line('infra/vercel', 'drift', DRIFT));
      const reversed = summary(line('infra/vercel', 'drift', DRIFT), line('infra/gcp', 'clean'));
      for (const text of [ordered, reversed]) {
        const result = await run(webhookArgs(ROOTS, text, 'failure'), {
          TEST_WEBHOOK: `${base}/services/hook`,
        });
        assert.equal(result.status, 0, result.stderr);
      }
      const messages = requests.map(request => request.body.text);
      assert.equal(messages.length, 2);
      assert.equal(messages[0], messages[1]);
      assert.ok(messages[0].indexOf('infra/gcp:') < messages[0].indexOf('infra/vercel:'));
    }
  );
});

test('malformed summary lines are treated as unchecked', async () => {
  await withServer(
    (request, res) => reply(res, 200),
    async (base, requests) => {
      const text = summary(line('infra/gcp', 'clean', 'import=1'), line('infra/vercel', 'clean'));
      const result = await run(webhookArgs(ROOTS, text), {
        TEST_WEBHOOK: `${base}/services/hook`,
      });
      assert.equal(result.status, 0, result.stderr);
      assert.match(slackText(requests), /^infra\/gcp: unchecked \(missing result\)$/m);
    }
  );
});

test('clean with a nonzero count and drift with only zero counts are unchecked', async () => {
  await withServer(
    (request, res) => reply(res, 200),
    async (base, requests) => {
      const text = summary(line('infra/gcp', 'clean', DRIFT), line('infra/vercel', 'drift', CLEAN));
      const result = await run(webhookArgs(ROOTS, text), {
        TEST_WEBHOOK: `${base}/services/hook`,
      });
      assert.equal(result.status, 0, result.stderr);
      const message = slackText(requests);
      assert.match(message, /^infra\/gcp: unchecked \(missing result\)$/m);
      assert.match(message, /^infra\/vercel: unchecked \(missing result\)$/m);
    }
  );
});

test('cancelled or failed drift jobs post even when the summary says clean', async () => {
  await withServer(
    (request, res) => reply(res, 200),
    async (base, requests) => {
      const clean = summary(line('infra/gcp', 'clean'), line('infra/vercel', 'clean'));
      for (const result of ['cancelled', 'failure']) {
        const posted = await run(webhookArgs(ROOTS, clean, result), {
          TEST_WEBHOOK: `${base}/services/hook`,
        });
        assert.equal(posted.status, 0, posted.stderr);
      }
      const messages = slackTexts(requests);
      assert.equal(messages.length, 2);
      assert.ok(messages.some(message => /^job: failure$/m.test(message)));
      assert.ok(messages.some(message => /^job: cancelled$/m.test(message)));
    }
  );
});

test('failed Slack post exits red and never prints the webhook', async () => {
  await withServer(
    (request, res) => reply(res, 500, 'no'),
    async base => {
      const webhook = `${base}/services/canary-secret-path`;
      const text = summary(line('infra/gcp', 'drift', DRIFT));
      const result = await run(webhookArgs('infra/gcp', text), { TEST_WEBHOOK: webhook });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /slack_post_failed/);
      assert.equal(`${result.stdout}${result.stderr}`.includes(webhook), false);
      assert.equal(`${result.stdout}${result.stderr}`.includes('canary-secret-path'), false);
    }
  );
});

test('Slack redirects are refused and the body is cancelled', async () => {
  await withServer(
    (request, res) => {
      if (request.url === '/services/hook') {
        res.writeHead(302, { Location: '/services/target' });
        res.end();
        return;
      }
      reply(res, 200, 'ok');
    },
    async (base, requests) => {
      const text = summary(line('infra/gcp', 'drift', DRIFT));
      const result = await run(webhookArgs('infra/gcp', text), {
        TEST_WEBHOOK: `${base}/services/hook`,
      });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /slack_post_failed/);
      assert.equal(requests.length, 1);
    }
  );
});

test('inventory drift posts one line per type even when roots are clean', async () => {
  await withServer(
    (request, res) => reply(res, 200),
    async (base, requests) => {
      const inv = INV_CLEAN.map(l =>
        l === 'inventory d1 clean undeclared=0' ? 'inventory d1 drift undeclared=2' : l
      );
      const text = [line('infra/gcp', 'clean'), ...inv].join('\n');
      const result = await run(webhookArgs('infra/gcp', text), {
        TEST_WEBHOOK: `${base}/services/hook`,
      });
      assert.equal(result.status, 0, result.stderr);
      const message = slackText(requests);
      assert.match(message, /^d1: drift \(undeclared=2\)$/m);
      assert.match(message, /^r2-retention: clean \(mismatches=0\)$/m);
    }
  );
});

test('missing, malformed, duplicate or leaky inventory lines are unchecked and post', async () => {
  await withServer(
    (request, res) => reply(res, 200),
    async (base, requests) => {
      const cases = [
        line('infra/gcp', 'clean'),
        [line('infra/gcp', 'clean'), 'inventory d1 clean undeclared=1', ...INV_CLEAN.slice(1)].join(
          '\n'
        ),
        [line('infra/gcp', 'clean'), ...INV_CLEAN, INV_CLEAN[0]].join('\n'),
        [line('infra/gcp', 'clean'), 'inventory d1 clean undeclared=1', ...INV_CLEAN].join('\n'),
      ];
      for (const text of cases) {
        const result = await run(webhookArgs('infra/gcp', text), {
          TEST_WEBHOOK: `${base}/services/hook`,
        });
        assert.equal(result.status, 0, result.stderr);
      }
      const messages = slackTexts(requests);
      assert.equal(messages.length, 4);
      for (const message of messages)
        assert.match(message, /^d1: unchecked \(error=missing_result\)$/m);
      const leaky = [
        line('infra/gcp', 'clean'),
        'inventory d1 drift undeclared=1 canary-secret-name',
      ].join('\n');
      const result = await run(webhookArgs('infra/gcp', leaky), {
        TEST_WEBHOOK: `${base}/services/hook`,
      });
      assert.equal(result.status, 0, result.stderr);
      const all = slackTexts(requests);
      assert.equal(all.length, 5);
      assert.match(all[4], /^d1: unchecked \(error=missing_result\)$/m);
      assert.equal(all[4].includes('canary-secret-name'), false);
    }
  );
});
