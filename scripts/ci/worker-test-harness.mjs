import nodeTest, { after, describe } from 'node:test';

// Bindings for worker-pool suites whose tests are collected by a local test()
// helper: the shard planner reads the top-level collector names, and the
// split-suite guard only parses direct node:test imports in the split file.
export function concurrentSuite(name, fn) {
  describe(name, { concurrency: true }, fn);
}

export function registerTest(name, fn) {
  nodeTest(name, fn);
}

export const afterSuite = after;
