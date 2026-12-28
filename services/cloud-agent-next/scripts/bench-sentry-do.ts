import * as Sentry from '@sentry/cloudflare';
import {
  registerDurableObjectSentryContext,
  wrapDurableObjectPrototype,
} from '../src/sentry-rpc-method.js';

const DSN = `https://public${String.fromCharCode(64)}example.test/42`;

class AutoInstrumentedProbe {
  readonly ctx: unknown;
  readonly env: unknown;

  constructor(ctx: unknown, env: unknown) {
    this.ctx = ctx;
    this.env = env;
  }

  syncValue(): number {
    return 42;
  }

  async asyncValue(): Promise<number> {
    await Promise.resolve();
    return 42;
  }

  alarm(): number {
    return 42;
  }
}

class ErrorOnlyProbe {
  readonly ctx: unknown;
  readonly env: unknown;

  constructor(ctx: unknown, env: unknown) {
    this.ctx = ctx;
    this.env = env;
  }

  syncValue(): number {
    return 42;
  }

  async asyncValue(): Promise<number> {
    await Promise.resolve();
    return 42;
  }

  alarm(): number {
    return 42;
  }
}

function makeCtx() {
  return {
    id: { name: 'bench' },
    storage: {
      get: async () => undefined,
      put: async () => undefined,
    },
    waitUntil: () => {},
    blockConcurrencyWhile: async <T>(fn: () => Promise<T>): Promise<T> => await fn(),
  } as unknown as DurableObjectState;
}

const InstrumentedAutoProbe = Sentry.instrumentDurableObjectWithSentry(
  () => ({
    dsn: DSN,
    defaultIntegrations: false,
    maxBreadcrumbs: 0,
    sendClientReports: false,
    beforeSend: () => null,
  }),
  AutoInstrumentedProbe as never
) as unknown as new (ctx: unknown, env: unknown) => AutoInstrumentedProbe;

function makeAutoInstrumented(): AutoInstrumentedProbe {
  return new InstrumentedAutoProbe(makeCtx(), {});
}

function makeErrorOnly(): ErrorOnlyProbe {
  wrapDurableObjectPrototype(ErrorOnlyProbe.prototype, () => {});
  const instance = new ErrorOnlyProbe(makeCtx(), {});
  registerDurableObjectSentryContext(instance, { component: 'session', identity: {} });
  return instance;
}

type Operation = 'sync' | 'async' | 'alarm';
type Variant = 'auto' | 'error-only';

async function measure(
  variant: Variant,
  operation: Operation,
  iterations: number
): Promise<number> {
  const instance = variant === 'auto' ? makeAutoInstrumented() : makeErrorOnly();
  // Warm up both the wrapper and the method's promise machinery.
  for (let index = 0; index < 100; index += 1) {
    if (operation === 'sync') instance.syncValue();
    else if (operation === 'alarm') instance.alarm();
    else await instance.asyncValue();
  }
  const start = performance.now();
  if (operation === 'sync') {
    for (let index = 0; index < iterations; index += 1) instance.syncValue();
  } else if (operation === 'alarm') {
    for (let index = 0; index < iterations; index += 1) instance.alarm();
  } else {
    for (let index = 0; index < iterations; index += 1) await instance.asyncValue();
  }
  return performance.now() - start;
}

const iterations: Record<Operation, number> = {
  sync: 50_000,
  async: 5_000,
  alarm: 2_000,
};

const rounds = 5;
for (const operation of ['sync', 'async', 'alarm'] as const) {
  const totals: Record<Variant, number> = { auto: 0, 'error-only': 0 };
  for (let round = 0; round < rounds; round += 1) {
    const order: Variant[] = round % 2 === 0 ? ['auto', 'error-only'] : ['error-only', 'auto'];
    for (const variant of order) {
      totals[variant] += await measure(variant, operation, iterations[operation]);
    }
  }
  const autoPerCall = (totals.auto / (rounds * iterations[operation])) * 1_000;
  const errorOnlyPerCall = (totals['error-only'] / (rounds * iterations[operation])) * 1_000;
  const ratio = errorOnlyPerCall === 0 ? 0 : autoPerCall / errorOnlyPerCall;
  console.log(
    `${operation}: auto-instrumentation ${autoPerCall.toFixed(3)} µs/call, ` +
      `error-only ${errorOnlyPerCall.toFixed(3)} µs/call, ratio ${ratio.toFixed(2)}x`
  );
}
