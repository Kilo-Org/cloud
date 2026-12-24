import { DurableObject } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { AutoRoutingDecisionCacheDO } from './decision-cache';
import { AutoRoutingModeConfigDO } from './routing-mode';

/**
 * Every name on the chain below the runtime base class. A stub can call each of these methods,
 * including one marked TypeScript `private`; only an ECMAScript `#` method stays off the list.
 */
function callableNames(prototype: object): string[] {
  const names = new Set<string>();
  let current: object | null = prototype;
  while (current !== DurableObject.prototype) {
    if (current === null) throw new Error('the class does not extend DurableObject');
    for (const name of Object.getOwnPropertyNames(current)) names.add(name);
    current = Object.getPrototypeOf(current) as object | null;
  }
  return [...names].sort();
}

describe('Durable Object RPC surface', () => {
  // Every method here except `alarm` must call `assertDoCapability`.
  it.each([
    [
      'AutoRoutingDecisionCacheDO',
      AutoRoutingDecisionCacheDO.prototype,
      [
        'alarm',
        'constructor',
        'putConversationState',
        'putEntry',
        'putStickyDecision',
        'readConversationState',
        'recordClassifierUsage',
      ],
    ],
    [
      'AutoRoutingModeConfigDO',
      AutoRoutingModeConfigDO.prototype,
      ['constructor', 'getMode', 'setMode'],
    ],
  ])('%s exposes only its intended methods', (_name, prototype, expected) => {
    expect(callableNames(prototype)).toEqual(expected);
  });
});
