import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { bodyLimit as enforceBodyLimit } from 'hono/body-limit';
import * as honoBodyLimit from 'hono/body-limit';

const app = new Hono();

const localLimit = bodyLimit({ maxSize: 2048 });
const aliasedLimit = enforceBodyLimit({ maxSize: 2048 });
const namespaceLimit = honoBodyLimit.bodyLimit({ maxSize: 2048 });
const chainedAlias = localLimit;
const middlewareList = [localLimit, async (_c: unknown, next: () => Promise<void>) => next()];
const unrelatedLimit = (options: { maxSize: number }) => {
  void options;
  return async (_c: unknown, next: () => Promise<void>) => next();
};

app.post('/inline', bodyLimit({ maxSize: 2048 }), async c => {
  const body = await c.req.json();
  return c.json(body);
});

app.put('/local', localLimit, async c => {
  const body = await c.req.json();
  return c.json(body);
});

app.patch('/aliased', aliasedLimit, async c => {
  const body = await c.req.json();
  return c.json(body);
});

app.delete('/namespace', namespaceLimit, async c => {
  const body = await c.req.json();
  return c.json(body);
});

app.all('/namespace-inline', honoBodyLimit.bodyLimit({ maxSize: 2048 }), async c => {
  const body = await c.req.json();
  return c.json(body);
});

app.on('POST', '/on', localLimit, async c => {
  const body = await c.req.json();
  return c.json(body);
});

app.post('/alias-chain', chainedAlias, async c => {
  const body = await c.req.json();
  return c.json(body);
});

app.post('/spread-middleware', ...middlewareList, async c => {
  const body = await c.req.json();
  return c.json(body);
});

app.post('/spread-inline', ...[bodyLimit({ maxSize: 1024 })], async c => {
  const body = await c.req.json();
  return c.json(body);
});

app.post(
  '/auth-then-limit',
  async (_c, next) => next(),
  localLimit,
  async c => {
    const body = await c.req.json();
    return c.json(body);
  }
);

// GET and HEAD routes without JSON body reads are ignored.
app.get('/get', async c => {
  return c.json({ ok: true });
});

app.on('HEAD', '/head', async c => {
  return c.body(null, 204);
});

// Non-JSON body reads do not require bodyLimit middleware.
app.post('/text', async c => {
  const body = await c.req.text();
  return c.body(body);
});

// Shadowed context names and non-Hono objects are ignored.
app.post('/shadowed-const', async c => {
  {
    const c = { req: { json: async () => ({}) } };
    await c.req.json();
  }
  return c.json({ ok: true });
});

app.post('/shadowed-parameter', async c => {
  const read = async (c: { req: { json: () => Promise<unknown> } }) => c.req.json();
  await read({ req: { json: async () => ({}) } });
  return c.json({ ok: true });
});

app.post('/non-context-object', async c => {
  const other = { req: { json: async () => ({}) } };
  await other.req.json();
  return c.json({ ok: true });
});

const fakeRouter = {
  post(_path: string, ..._handlers: unknown[]) {
    void _path;
    void _handlers;
  },
};

fakeRouter.post('/fake', async (c: { req: { json: () => Promise<unknown> } }) => {
  await c.req.json();
});

app.post('/unrelated-no-json', unrelatedLimit({ maxSize: 1024 }), async c => {
  return c.json({ ok: true });
});
