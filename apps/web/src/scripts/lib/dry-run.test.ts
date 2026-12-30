import { SCRIPT_APPLY_FLAG, isScriptApplyMode, isScriptDryRun } from '@/scripts/lib/dry-run';

test('canonical apply flag is --apply', () => {
  expect(SCRIPT_APPLY_FLAG).toBe('--apply');
});

test('scripts default to dry-run without flags', () => {
  expect(isScriptDryRun(['node', 'script.ts'])).toBe(true);
  expect(isScriptApplyMode(['node', 'script.ts'])).toBe(false);
});

test('--apply enables apply mode', () => {
  expect(isScriptApplyMode(['node', 'script.ts', '--apply'])).toBe(true);
  expect(isScriptDryRun(['node', 'script.ts', '--apply'])).toBe(false);
});

test('legacy --run-actually is ignored unless explicitly passed as an alias', () => {
  const argv = ['node', 'script.ts', '--run-actually'];
  expect(isScriptDryRun(argv)).toBe(true);
  expect(isScriptApplyMode(argv)).toBe(false);
});

test('scripts can opt in to a legacy alias alongside --apply', () => {
  expect(isScriptDryRun(['node', 'script.ts', '--run-actually'], '--run-actually')).toBe(false);
  expect(isScriptApplyMode(['node', 'script.ts', '--run-actually'], '--run-actually')).toBe(true);
  expect(isScriptApplyMode(['node', 'script.ts', '--apply'], '--run-actually')).toBe(true);
  expect(isScriptDryRun(['node', 'script.ts', '--other'], '--run-actually')).toBe(true);
});
