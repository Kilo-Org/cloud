import { describe, expect, it } from 'vitest';
import { KILO_AUTO_MODEL_NAMESPACE_PREFIX as CANONICAL_KILO_AUTO_MODEL_NAMESPACE_PREFIX } from '@kilocode/app-shared/organizations/model-access';
import {
  AUTO_ROUTERS,
  AUTO_ROUTER_MODEL_IDS,
  AutoRouterModelIdSchema,
  AutoRouterSchema,
  DEFAULT_AUTO_ROUTER,
  KILO_AUTO_MODEL_NAMESPACE_PREFIX,
  autoRouterModelId,
  parseAutoRouterModelId,
} from './router';
import {
  FRONTIER_ROUTING_TABLE_KV_KEY,
  ROUTING_TABLE_KV_KEY,
  routingTableKvKey,
} from './routing-table';

describe('auto router identities', () => {
  it('retains efficient as the default and its existing table key', () => {
    expect(DEFAULT_AUTO_ROUTER).toBe('efficient');
    expect(routingTableKvKey()).toBe('routing_table_v1');
    expect(routingTableKvKey('efficient')).toBe(ROUTING_TABLE_KV_KEY);
  });

  it('uses an independent frontier table key', () => {
    expect(routingTableKvKey('frontier')).toBe(FRONTIER_ROUTING_TABLE_KV_KEY);
    expect(FRONTIER_ROUTING_TABLE_KV_KEY).toBe('routing_table_frontier_v1');
    expect(FRONTIER_ROUTING_TABLE_KV_KEY).not.toBe(ROUTING_TABLE_KV_KEY);
  });

  it('validates supported routers and rejects unknown identities', () => {
    for (const router of AUTO_ROUTERS) expect(AutoRouterSchema.parse(router)).toBe(router);
    expect(AutoRouterSchema.safeParse('unknown').success).toBe(false);
  });

  it('derives built-in model IDs from the router list in order', () => {
    expect(KILO_AUTO_MODEL_NAMESPACE_PREFIX).toBe(CANONICAL_KILO_AUTO_MODEL_NAMESPACE_PREFIX);
    expect(KILO_AUTO_MODEL_NAMESPACE_PREFIX).toBe('kilo-auto/');
    expect(AUTO_ROUTER_MODEL_IDS).toEqual(
      AUTO_ROUTERS.map(router => `${KILO_AUTO_MODEL_NAMESPACE_PREFIX}${router}`)
    );
    expect(AUTO_ROUTER_MODEL_IDS).toEqual(['kilo-auto/efficient', 'kilo-auto/frontier']);
    for (const router of AUTO_ROUTERS) {
      expect(autoRouterModelId(router)).toBe(`kilo-auto/${router}`);
    }
  });

  it('accepts exactly the derived model IDs and parses them back to routers', () => {
    for (const router of AUTO_ROUTERS) {
      const modelId = autoRouterModelId(router);
      expect(AutoRouterModelIdSchema.parse(modelId)).toBe(modelId);
      expect(parseAutoRouterModelId(modelId)).toBe(router);
    }
    for (const rejected of [
      'efficient',
      'kilo-auto/balanced',
      'kilo-auto/free',
      'kilo-auto/small',
      'kilo-auto/custom',
      'kilo-auto/unknown',
    ]) {
      expect(AutoRouterModelIdSchema.safeParse(rejected).success).toBe(false);
      expect(parseAutoRouterModelId(rejected)).toBeNull();
    }
  });
});
