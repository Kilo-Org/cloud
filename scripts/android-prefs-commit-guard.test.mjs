import assert from 'node:assert/strict';
import test from 'node:test';
import { trackedSources, violations } from './android-prefs-commit-guard.mjs';

const HOME_WIDGET_STORE =
  'apps/mobile/modules/home-widget-refresh/android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetStore.kt';

test('reports unchecked single-line, chained, and receiver commit calls', () => {
  const source = [
    'import android.content.SharedPreferences',
    'fun single(prefs: SharedPreferences) {',
    '  prefs.edit().putString("a", "b").commit()',
    '}',
    'fun chained(editor: SharedPreferences.Editor) {',
    '  editor',
    '    .putString("a", "b")',
    '    .commit()',
    '}',
    'fun receiver(editor: SharedPreferences.Editor) {',
    '  editor.commit()',
    '}',
  ].join('\n');
  assert.deepEqual(violations([['scripts/fixture.kt', source]], []), [
    'Unwaived unchecked-prefs-commit scripts/fixture.kt:3',
    'Unwaived unchecked-prefs-commit scripts/fixture.kt:8',
    'Unwaived unchecked-prefs-commit scripts/fixture.kt:11',
  ]);
});

test('allows every consumed commit result form', () => {
  const source = [
    'import android.content.SharedPreferences',
    'fun checked(editor: SharedPreferences.Editor, prefs: SharedPreferences) {',
    '  check(editor.commit())',
    '  require(editor.commit())',
    '  if (!editor.commit()) return',
    '  if (editor.commit()) return',
    '  while (editor.commit()) break',
    '  editor.commit() && println("ok")',
    '  editor.commit() || println("fail")',
    '  val saved = editor.commit()',
    '  val equal = editor.commit() == true',
    '  val notEqual = editor.commit() != false',
    '  when {',
    '    editor.commit() -> println("saved")',
    '    else -> println("not saved")',
    '  }',
    '  prefs.edit().putBoolean("x", true).commit().let { println(it) }',
    '}',
    'fun returned(editor: SharedPreferences.Editor): Boolean {',
    '  return editor.commit()',
    '}',
    'fun assigned(editor: SharedPreferences.Editor): Boolean = editor.commit()',
  ].join('\n');
  assert.deepEqual(violations([['scripts/checked.kt', source]], []), []);
});

test('ignores commit text in comments, strings, raw strings, and char literals', () => {
  const source = [
    'import android.content.SharedPreferences',
    'fun text(editor: SharedPreferences.Editor, prefs: SharedPreferences) {',
    '  // prefs.edit().commit()',
    '  /* outer /* nested prefs.edit().commit() */ still editor.commit() */',
    '  val regular = "prefs.edit().commit()"',
    '  val escaped = "quote \\" prefs.edit().commit()"',
    '  val raw = """',
    '    prefs.edit().commit()',
    '  """',
    "  val ch = '.'",
    '  val interpolation = "x ${editor.commit()}"',
    '}',
  ].join('\n');
  assert.deepEqual(violations([['scripts/text.kt', source]], []), []);
});

test('skips Kotlin files that do not reference SharedPreferences', () => {
  const source = [
    'package fixture',
    'class Other {',
    '  fun run(thing: Thing) {',
    '    thing.commit()',
    '  }',
    '}',
  ].join('\n');
  assert.deepEqual(violations([['scripts/other.kt', source]], []), []);
});

test('a waiver covers one occurrence and stale waivers are reported', () => {
  const duplicate = [
    'import android.content.SharedPreferences',
    'fun twice(editor: SharedPreferences.Editor) {',
    '  editor.commit()',
    '  editor.commit()',
    '}',
  ].join('\n');
  assert.deepEqual(
    violations([['scripts/waived.kt', duplicate]], ['unchecked-prefs-commit scripts/waived.kt']),
    ['Unwaived unchecked-prefs-commit scripts/waived.kt:4']
  );
  assert.deepEqual(
    violations(
      [
        [
          'scripts/new.kt',
          'import android.content.SharedPreferences\nfun once(editor: SharedPreferences.Editor) {\n  editor.commit()\n}\n',
        ],
      ],
      ['unchecked-prefs-commit scripts/old.kt']
    ),
    [
      'Unwaived unchecked-prefs-commit scripts/new.kt:3',
      'Remove stale waiver: unchecked-prefs-commit scripts/old.kt',
    ]
  );
});

test('tracked Android Kotlin modules match the exact baseline inventory', () => {
  const files = [...trackedSources()];
  assert.ok(
    files.some(([path]) => path === HOME_WIDGET_STORE),
    'trackedSources must include HomeWidgetStore.kt'
  );
  assert.deepEqual(violations(files), []);
});
