import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Hono as HonoType } from 'hono';
import * as honoTypes from 'hono';
import type { Hono as OtherHono } from './other-hono';
import { bodyLimit } from 'hono/body-limit';
import { bodyLimit as enforceBodyLimit } from 'hono/body-limit';
import * as honoBodyLimit from 'hono/body-limit';
import { validator } from 'hono/validator';
import { zodJsonValidator } from '@kilocode/worker-utils';

const app = new Hono();

const localLimit = bodyLimit({ maxSize: 2048 });
const aliasedLimit = enforceBodyLimit({ maxSize: 2048 });
const namespaceLimit = honoBodyLimit.bodyLimit({ maxSize: 2048 });
const chainedAlias = localLimit;
const middlewareList = [localLimit, async (_c: unknown, next: () => Promise<void>) => next()];
const [destructuredLimit] = [bodyLimit({ maxSize: 2048 })];
const [defaultedLimit = bodyLimit({ maxSize: 2048 })] = [];
const jsonSchema = { parse: (value: unknown) => value };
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

app.post('/destructured-limit', destructuredLimit, async c => {
  const body = await c.req.json();
  return c.json(body);
});

app.post('/destructured-default-limit', defaultedLimit, async c => {
  const body = await c.req.json();
  return c.json(body);
});

app.post(
  '/bounded-json-validator',
  bodyLimit({ maxSize: 2048 }),
  zodJsonValidator(jsonSchema),
  validator('json', (value: unknown) => value),
  async c => {
    const body = c.req.valid('json');
    return c.json(body);
  }
);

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

let reassignedSafeHandler = async (c: {
  req: { json: () => Promise<unknown> };
  json: (body: unknown) => unknown;
}) => {
  const body = await c.req.json();
  return c.json(body);
};
reassignedSafeHandler = async c => c.json({ ok: true });
app.post('/reassigned-handler-safe', reassignedSafeHandler, async c => {
  return c.json({ ok: true });
});

const notHonoApp = {
  post(_path: string, ..._handlers: unknown[]) {
    void _path;
    void _handlers;
  },
};
let reassignedApp = new Hono();
reassignedApp = notHonoApp as unknown as typeof reassignedApp;
reassignedApp.post('/reassigned-app', async c => {
  await c.req.json();
  return c.json({ ok: true });
});

declare const flag: boolean;
let conditionallyHonoApp = notHonoApp as unknown as typeof reassignedApp;
if (flag) {
  conditionallyHonoApp = new Hono();
}
conditionallyHonoApp.post('/conditionally-reassigned-app', async c => {
  await c.req.json();
  return c.json({ ok: true });
});

let nestedDominatingSafeHandler = async (c: {
  req: { json: () => Promise<unknown> };
  json: (body: unknown) => unknown;
}) => {
  const body = await c.req.json();
  return c.json(body);
};
nestedDominatingSafeHandler = async c => c.json({ ok: true });
if (flag) {
  app.post('/nested-dominating-handler', nestedDominatingSafeHandler, async c => {
    return c.json({ ok: true });
  });
}

function registerBoundedTypedRoutes(app: Hono<{ Variables: { userId: string } }>) {
  app.post('/bounded-typed-hono', bodyLimit({ maxSize: 2048 }), async c => {
    const body = await c.req.json();
    return c.json(body);
  });
}

function registerBoundedTypeOnlyAliasRoutes(app: HonoType) {
  app.post(
    '/bounded-type-only-alias',
    bodyLimit({ maxSize: 2048 }),
    zodJsonValidator(jsonSchema),
    async c => {
      const body = c.req.valid('json');
      return c.json(body);
    }
  );
}

function registerBoundedTypedContextRoute(app: Hono) {
  app.post(
    '/bounded-typed-context',
    bodyLimit({ maxSize: 2048 }),
    async (c: Context<{ Variables: { userId: string } }>) => {
      const body = await c.req.json();
      return c.json(body);
    }
  );
}

void registerBoundedTypedContextRoute;

function registerBoundedNamespaceTypedRoutes(
  app: honoTypes.Hono<{ Variables: { userId: string } }>
) {
  app.on('POST', '/bounded-namespace-on', bodyLimit({ maxSize: 2048 }), async c => {
    const body = await c.req.json();
    return c.json(body);
  });
}

function registerBoundedDefaultedTypedRoutes(
  app: Hono<{ Variables: { userId: string } }> = new Hono<{ Variables: { userId: string } }>()
) {
  app.post('/bounded-defaulted-typed-hono', bodyLimit({ maxSize: 2048 }), async c => {
    const body = await c.req.json();
    return c.json(body);
  });
}

function registerNonHonoTypedRoutes(app: OtherHono) {
  app.post('/other-hono-typed', async c => {
    await c.req.json();
    return c.json({ ok: true });
  });
}

function registerShadowedHonoTypeRoutes<Hono>(app: Hono) {
  app.post('/shadowed-hono-type', async c => {
    await c.req.json();
    return c.json({ ok: true });
  });
}

function registerReassignedTypedRoutes(app: Hono<{ Variables: { userId: string } }>) {
  app = notHonoApp as unknown as typeof app;
  app.post('/reassigned-typed-hono', async c => {
    await c.req.json();
    return c.json({ ok: true });
  });
}

void registerBoundedTypedRoutes;
void registerBoundedTypeOnlyAliasRoutes;
void registerBoundedNamespaceTypedRoutes;
void registerBoundedDefaultedTypedRoutes;
void registerNonHonoTypedRoutes;
void registerShadowedHonoTypeRoutes;
void registerReassignedTypedRoutes;

function textOnlyHelper(c: {
  req: { text: () => Promise<string> };
  json: (body: unknown) => unknown;
}) {
  return c.req.text();
}

app.post('/helper-text', async c => {
  const body = await textOnlyHelper(c);
  return c.json(body);
});

function unusedJsonHelper(c: {
  req: { json: () => Promise<unknown> };
  json: (body: unknown) => unknown;
}) {
  return c.req.json();
}

app.post('/helper-non-context', async c => {
  const other = { req: { json: async () => ({}) } };
  await unusedJsonHelper(other);
  return c.json({ ok: true });
});

app.post('/helper-bounded', localLimit, async c => {
  const body = await unusedJsonHelper(c);
  return c.json(body);
});

function shadowedHelper(c: { req: { json: () => Promise<unknown> } }) {
  {
    const c = { req: { json: async () => ({}) } };
    return c.req.json();
  }
}

app.post('/helper-shadowed', async c => {
  await shadowedHelper(c);
  return c.json({ ok: true });
});
