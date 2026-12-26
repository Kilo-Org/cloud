import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { trackedSources, violations } from './shared-prefs-commit-guard.mjs';

const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const STORE_PATH = 'apps/mobile/modules/example/android/src/main/java/com/example/Store.kt';

test('reports unchecked SharedPreferences commit calls in non-test Kotlin files', () => {
  const source = [
    'package com.example',
    'import android.content.Context',
    'import android.content.SharedPreferences',
    'internal object Store {',
    '  private fun prefs(context: Context) = context.getSharedPreferences("store", Context.MODE_PRIVATE)',
    '  fun clear(context: Context) {',
    '    prefs(context).edit().remove("key").commit()',
    '  }',
    '  fun configure(context: Context) {',
    '    val edit = prefs(context).edit()',
    '    edit.putString("key", "value").commit()',
    '  }',
    '  fun fetch(context: Context) {',
    '    prefs(context).edit().putString("a", "b")',
    '      .putLong("b", 1).commit()',
    '  }',
    '}',
  ].join('\n');
  assert.deepEqual(violations([[STORE_PATH, source]], []), [
    `Unwaived unchecked-commit ${STORE_PATH}:7`,
    `Unwaived unchecked-commit ${STORE_PATH}:11`,
    `Unwaived unchecked-commit ${STORE_PATH}:15`,
  ]);
});

test('accepts checked commit forms, comments, and literals', () => {
  const source = [
    'package com.example',
    'import android.content.Context',
    'import android.content.SharedPreferences',
    'internal object Store {',
    '  private fun prefs(context: Context) = context.getSharedPreferences("store", Context.MODE_PRIVATE)',
    '  fun checked(context: Context): Boolean {',
    '    val editor = prefs(context).edit()',
    '    if (!editor.commit()) return false',
    '    if (editor.commit()) return true',
    '    if (editor.commit() != true) return false',
    '    if (editor.commit() != false) return true',
    '    if (prefs(context).edit().apply { putString("k", "v") }.commit()) return true',
    '    val applied = prefs(context).edit().apply { putString("k", "v") }.commit()',
    '    if (context != null && prefs(context).edit().putString("a", "b").commit()) return true',
    '    check(editor.commit()) { "failed" }',
    '    check(prefs(context).edit().putBoolean("a", true).commit())',
    '    val saved = editor.commit()',
    '    val typed: Boolean = editor.commit()',
    '    editor.commit() || cleanup()',
    '    cleanup() && editor.commit()',
    '    when { editor.commit() -> return true }',
    '    // prefs(context).edit().putString("x", "y").commit()',
    '    /* prefs(context).edit().remove("x").commit() */',
    '    /* outer /* nested */ prefs(context).edit().commit() */',
    '    val message = "prefs(context).edit().commit()"',
    '    val raw = """prefs(context).edit().commit()"""',
    "    val dot = '.'",
    '    return editor.commit()',
    '  }',
    '  fun labeled(context: Context): Boolean {',
    '    return@let prefs(context).edit().commit()',
    '  }',
    '}',
  ].join('\n');
  assert.deepEqual(violations([[STORE_PATH, source]], []), []);
});

test('ignores commit calls in files that never reference SharedPreferences', () => {
  const source = [
    'internal object Cache {',
    '  fun save(writer: Writer) {',
    '    writer.commit()',
    '  }',
    '}',
  ].join('\n');
  const path = 'apps/mobile/modules/example/android/src/main/java/com/example/Cache.kt';
  assert.deepEqual(violations([[path, source]], []), []);
});

test('a waiver covers one occurrence and becomes stale when removed or remediated', () => {
  const source = [
    'import android.content.SharedPreferences',
    'fun store(prefs: SharedPreferences) {',
    '  prefs.edit().putString("a", "b").commit()',
    '  prefs.edit().putString("c", "d").commit()',
    '}',
  ].join('\n');
  const key = `unchecked-commit ${STORE_PATH}`;
  assert.deepEqual(violations([[STORE_PATH, source]], [key]), [`Unwaived ${key}:4`]);
  assert.deepEqual(violations([[STORE_PATH, source]], ['unchecked-commit old/Store.kt']), [
    `Unwaived ${key}:3`,
    `Unwaived ${key}:4`,
    'Remove stale waiver: unchecked-commit old/Store.kt',
  ]);
});

test('tracked Android module Kotlin files have no unwaived unchecked commit calls', () => {
  const files = [...trackedSources(REPOSITORY_ROOT)];
  assert.ok(
    files.some(([path]) => path.endsWith('/HomeWidgetStore.kt')),
    'trackedSources must include HomeWidgetStore.kt'
  );
  assert.ok(
    !files.some(([path]) => path.includes('/src/test/')),
    'trackedSources must exclude test sources'
  );
  assert.deepEqual(violations(files), []);
});
