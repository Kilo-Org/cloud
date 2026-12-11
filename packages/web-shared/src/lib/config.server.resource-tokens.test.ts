import { isResourceTokenIssuanceEnabled, type ResourceTokenFamily } from './config.server';

const families = {
  'cloud-agent-next': 'CLOUD_AGENT_RESOURCE_TOKENS_ENABLED',
} satisfies Record<ResourceTokenFamily, string>;
const entries = Object.entries(families) as [ResourceTokenFamily, string][];
const master = 'SHARED_RESOURCE_TOKENS_ENABLED';
const keys = [master, ...Object.values(families)];
const saved = new Map(keys.map(key => [key, process.env[key]]));

beforeEach(() => {
  for (const key of keys) delete process.env[key];
});
afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

it('defaults every family off', () => {
  for (const [family] of entries) expect(isResourceTokenIssuanceEnabled(family)).toBe(false);
});

it('keeps all families off when only the master is enabled', () => {
  process.env[master] = 'true';
  for (const [family] of entries) expect(isResourceTokenIssuanceEnabled(family)).toBe(false);
});

it.each([undefined, '', 'false', 'TRUE', '1', ' true', 'true '])(
  'requires exact true on the master (%s)',
  value => {
    if (value !== undefined) process.env[master] = value;
    for (const [, key] of entries) process.env[key] = 'true';
    for (const [family] of entries) expect(isResourceTokenIssuanceEnabled(family)).toBe(false);
  }
);

it.each(entries)('enables only %s', (family, key) => {
  process.env[master] = 'true';
  process.env[key] = 'true';
  for (const [candidate] of entries) {
    expect(isResourceTokenIssuanceEnabled(candidate)).toBe(candidate === family);
  }
});

it.each(['', 'false', 'TRUE', '1', ' true', 'true '])(
  'requires exact true on each family flag (%s)',
  value => {
    process.env[master] = 'true';
    for (const [, key] of entries) process.env[key] = value;
    for (const [family] of entries) expect(isResourceTokenIssuanceEnabled(family)).toBe(false);
  }
);
