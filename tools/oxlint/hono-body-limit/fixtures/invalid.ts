import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Hono as HonoType } from 'hono';
import * as honoTypes from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { bodyLimit as enforceBodyLimit } from 'hono/body-limit';
import * as honoBodyLimit from 'hono/body-limit';
import { validator } from 'hono/validator';
import { zodJsonValidator } from '@kilocode/worker-utils';
import { bodyLimit as unrelatedLimit } from './unrelated-middleware';

const app = new Hono();

app.post('/post', async c => {
  const body = await c.req.json().catch(() => null); // reported
  return c.json(body);
});

app.put('/put', async c => {
  const body = await c.req.json(); // reported
  return c.json(body);
});

app.patch('/patch', async c => {
  const body = await c.req.json(); // reported
  return c.json(body);
});

app.delete('/delete', async c => {
  const body = await c.req.json(); // reported
  return c.json(body);
});

app.all('/all', async c => {
  const body = await c.req.json(); // reported
  return c.json(body);
});

app.on('POST', '/on', async c => {
  const body = await c.req.json(); // reported
  return c.json(body);
});

app.post(
  '/unrelated-middleware',
  async (_c, next) => next(),
  async c => {
    const body = await c.req.json(); // reported
    return c.json(body);
  }
);

app.post('/wrong-import', unrelatedLimit({ maxSize: 1024 }), async c => {
  const body = await c.req.json(); // reported
  return c.json(body);
});

const notBodyLimit = (options: { maxSize: number }) => {
  void options;
  return async (_c: unknown, next: () => Promise<void>) => next();
};

app.post('/wrong-local', notBodyLimit({ maxSize: 1024 }), async c => {
  const body = await c.req.json(); // reported
  return c.json(body);
});

function localBodyLimit(options: { maxSize: number }) {
  void options;
  return async (_c: unknown, next: () => Promise<void>) => next();
}

app.post('/local-function', localBodyLimit({ maxSize: 1024 }), async c => {
  const body = await c.req.json(); // reported
  return c.json(body);
});

const sharedLimit = enforceBodyLimit({ maxSize: 1024 });
const namespaceLimit = honoBodyLimit.bodyLimit({ maxSize: 1024 });
const inlineLimit = bodyLimit({ maxSize: 1024 });
void sharedLimit;
void namespaceLimit;
void inlineLimit;

app.post('/reused-limit-not-applied', async c => {
  const body = await c.req.json(); // reported
  return c.json(body);
});

app.post('/context-parameter', async ctx => {
  const body = await ctx.req.json(); // reported
  return ctx.json(body);
});

new Hono().post('/chained', async c => {
  const body = await c.req.json(); // reported
  return c.json(body);
});

let reassignedLimit = bodyLimit({ maxSize: 1024 });
reassignedLimit = notBodyLimit({ maxSize: 1024 });

app.post('/reassigned-local', reassignedLimit, async c => {
  const body = await c.req.json(); // reported
  return c.json(body);
});

app.post('/array-unrelated', [async (_c, next) => next()], async c => {
  const body = await c.req.json(); // reported
  return c.json(body);
});

app.post('/array-with-limit', [bodyLimit({ maxSize: 1024 })], async c => {
  const body = await c.req.json(); // reported
  return c.json(body);
});

app.post(
  '/limit-after-handler',
  async c => {
    const body = await c.req.json(); // reported
    return c.json(body);
  },
  bodyLimit({ maxSize: 1024 })
);

app.post(
  '/limit-after-middleware',
  async (_c, next) => next(),
  async c => {
    const body = await c.req.json(); // reported
    return c.json(body);
  },
  bodyLimit({ maxSize: 1024 })
);

const customMiddleware = async (_c: unknown, next: () => Promise<void>) => next();
declare const flag: boolean;

app.post('/logical-and-flag', flag && bodyLimit({ maxSize: 1024 }), async c => {
  const body = await c.req.json(); // reported
  return c.json(body);
});

app.post('/logical-and-other', bodyLimit({ maxSize: 1024 }) && customMiddleware, async c => {
  const body = await c.req.json(); // reported
  return c.json(body);
});

app.post('/logical-or', customMiddleware || bodyLimit({ maxSize: 1024 }), async c => {
  const body = await c.req.json(); // reported
  return c.json(body);
});

app.post('/logical-nullish', customMiddleware ?? bodyLimit({ maxSize: 1024 }), async c => {
  const body = await c.req.json(); // reported
  return c.json(body);
});

var redeclaredLimit = bodyLimit({ maxSize: 1024 });
var redeclaredLimit = notBodyLimit({ maxSize: 1024 });

app.post('/redeclared-var', redeclaredLimit, async c => {
  const body = await c.req.json(); // reported
  return c.json(body);
});

const { anything } = bodyLimit({ maxSize: 1024 });

app.post('/destructured-object', anything, async c => {
  const body = await c.req.json(); // reported
  return c.json(body);
});

const jsonSchema = { parse: (value: unknown) => value };

app.post(
  '/json-validator',
  zodJsonValidator(jsonSchema), // reported
  async c => {
    const body = c.req.valid('json'); // reported
    return c.json(body);
  }
);

app.post(
  '/validator-json',
  validator('json', (value: unknown) => value), // reported
  async c => {
    const body = c.req.valid('json'); // reported
    return c.json(body);
  }
);

app.post('/handler-valid-json', async c => {
  const body = c.req.valid('json'); // reported
  return c.json(body);
});

let reassignedHandler = async (c: {
  req: { json: () => Promise<unknown> };
  json: (body: unknown) => unknown;
}) => c.json({ ok: true });
reassignedHandler = async c => {
  const body = await c.req.json(); // reported
  return c.json(body);
};
app.post('/reassigned-handler-unsafe', reassignedHandler);

let assignedApp: typeof app;
assignedApp = new Hono();
assignedApp.post('/assigned-app', async c => {
  const body = await c.req.json(); // reported
  return c.json(body);
});

const [...restLimits] = [bodyLimit({ maxSize: 1024 })];
app.post('/destructured-rest-limit', restLimits, async c => {
  const body = await c.req.json(); // reported
  return c.json(body);
});

let conditionallyReassignedHandler = async (c: {
  req: { json: () => Promise<unknown> };
  json: (body: unknown) => unknown;
}) => {
  const body = await c.req.json(); // reported
  return c.json(body);
};
if (flag) {
  conditionallyReassignedHandler = async c => c.json({ ok: true });
}
app.post('/conditionally-reassigned-handler', conditionallyReassignedHandler);

let functionReassignedHandler = async (c: {
  req: { json: () => Promise<unknown> };
  json: (body: unknown) => unknown;
}) => {
  const body = await c.req.json(); // reported
  return c.json(body);
};
function replaceHandler() {
  functionReassignedHandler = async c => c.json({ ok: true });
}
void replaceHandler;
app.post('/function-reassigned-handler', functionReassignedHandler);

let conditionallyUnsafeHandler = async c => c.json({ ok: true });
if (flag) {
  conditionallyUnsafeHandler = async c => {
    const body = await c.req.json(); // reported
    return c.json(body);
  };
}
app.post('/conditionally-unsafe-handler', conditionallyUnsafeHandler);

let nestedAssignedApp = {
  post(_path: string, ..._handlers: unknown[]) {
    void _path;
    void _handlers;
  },
} as unknown as typeof app;
nestedAssignedApp = new Hono();
if (flag) {
  nestedAssignedApp.post('/nested-assigned-app', async c => {
    const body = await c.req.json(); // reported
    return c.json(body);
  });
}

let functionOverwrittenHandler = async c => c.json({ ok: true });
function setUnsafeHandler() {
  functionOverwrittenHandler = async c => {
    const body = await c.req.json(); // reported
    return c.json(body);
  };
}
functionOverwrittenHandler = async c => c.json({ ok: true });
setUnsafeHandler();
app.post('/function-write-before-dominating', functionOverwrittenHandler);

function registerTypedRoutes(app: Hono<{ Variables: { userId: string } }>) {
  app.post('/typed-hono', async c => {
    const body = await c.req.json(); // reported
    return c.json(body);
  });
}

function registerTypeOnlyAliasRoutes(app: HonoType) {
  app.put('/typed-type-only-alias', async c => {
    const body = await c.req.json(); // reported
    return c.json(body);
  });
}

function registerTypedContextRoute(app: Hono) {
  app.post('/typed-context', async (c: Context<{ Variables: { userId: string } }>) => {
    const body = await c.req.json(); // reported
    return c.json(body);
  });
}

void registerTypedContextRoute;

function registerNamespaceTypedRoutes(app: honoTypes.Hono<{ Variables: { userId: string } }>) {
  app.on(
    'POST',
    '/typed-namespace-on',
    zodJsonValidator(jsonSchema), // reported
    async c => {
      const body = c.req.valid('json'); // reported
      return c.json(body);
    }
  );
}

function registerDefaultedTypedRoutes(
  app: Hono<{ Variables: { userId: string } }> = new Hono<{ Variables: { userId: string } }>()
) {
  app.patch('/defaulted-typed-hono', async c => {
    const body = await c.req.json(); // reported
    return c.json(body);
  });
}

void registerTypedRoutes;
void registerTypeOnlyAliasRoutes;
void registerNamespaceTypedRoutes;
void registerDefaultedTypedRoutes;

function sharedJsonHelper(c: any) {
  return c.req.json(); // reported
}

app.post('/helper-shared', async c => sharedJsonHelper(c));

function innerHelper(c: any) {
  return c.req.json(); // reported
}

function outerHelper(c: any) {
  return innerHelper(c);
}

app.put('/helper-nested', async c => outerHelper(c));

function secondContextHelper(other: unknown, c: any) {
  void other;
  return c.req.json(); // reported
}

app.patch('/helper-second-arg', async c => secondContextHelper(null, c));

function cyclicHelper(c: any, flag: boolean): Promise<unknown> {
  if (flag) return cyclicHelper(c, false);
  return c.req.json(); // reported
}

app.post('/helper-cycle', async c => cyclicHelper(c, true));
