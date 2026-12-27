import test from 'node:test';

// Temporary: proves which checks a merge group selects. It fails only in a merge group.
test('merge queue selection proof', () => {
  if (process.env.GITHUB_EVENT_NAME === 'merge_group') {
    throw new Error('intended failure in a merge group');
  }
});
