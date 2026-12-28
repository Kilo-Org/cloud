import { KILO_AUTO_MODEL_TIERS } from '@kilocode/app-shared/organizations/model-access';
import { describe, expect, it } from 'vitest';
import {
  AUTO_ROUTERS,
  AUTO_ROUTER_MODEL_IDS,
  AutoRouterModelIdSchema,
  AutoRouterSchema,
  DEFAULT_AUTO_ROUTER,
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

  it('derives built-in router model ids from the canonical tier table in router order', () => {
    const expected = AUTO_ROUTERS.map(router => KILO_AUTO_MODEL_TIERS[router].id);
    expect(expected).toEqual(['kilo-auto/efficient', 'kilo-auto/frontier']);
    expect(AUTO_ROUTERS.map(router => AUTO_ROUTER_MODEL_IDS[router])).toEqual(expected);
    for (const id of expected) expect(AutoRouterModelIdSchema.parse(id)).toBe(id);
    expect(AutoRouterModelIdSchema.options).toEqual(expected);
    expect(AutoRouterModelIdSchema.safeParse('kilo-auto/balanced').success).toBe(false);
  });
});
