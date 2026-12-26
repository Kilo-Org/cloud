import assert from 'node:assert/strict';
import test from 'node:test';
import { trackedSources, violations } from './android-prefs-json-guard.mjs';

const FIXTURE_PATH = 'apps/mobile/modules/fixture/android/src/main/java/Fixture.kt';

test('reports unguarded SharedPreferences JSON parses across common read shapes', () => {
  const source = [
    'package fixture',
    '',
    'fun chained(context: Context) {',
    '  state(context).getString("card", null)?.let { JSONObject(it) }',
    '}',
    '',
    'fun local(context: Context) {',
    '  val raw = context.getSharedPreferences("prefs", Context.MODE_PRIVATE).getString("card", null) ?: return',
    '  val json = JSONObject(raw)',
    '}',
    '',
    'fun array(prefs: SharedPreferences) {',
    '  val raw = prefs.getString("cards", null) ?: return',
    '  JSONArray(raw)',
    '}',
    '',
    'fun cards(context: Context) {',
    '  val stored = prefs(context).all.filterKeys { it.startsWith("card:") }',
    '  val result = JSONArray()',
    '  for (value in stored.values) {',
    '    if (value is String) result.put(JSONObject(value))',
    '  }',
    '}',
    '',
    'fun direct(context: Context) =',
    '  context.getSharedPreferences("prefs", Context.MODE_PRIVATE).getString("card", null)?.let { JSONObject(it) }',
    '',
    'fun directArgument(preferences: SharedPreferences) {',
    '  JSONObject(preferences.getString("card", null)!!)',
    '}',
  ].join('\n');
  assert.deepEqual(violations([[FIXTURE_PATH, source]], []), [
    `Unwaived prefs-json ${FIXTURE_PATH}:4`,
    `Unwaived prefs-json ${FIXTURE_PATH}:9`,
    `Unwaived prefs-json ${FIXTURE_PATH}:14`,
    `Unwaived prefs-json ${FIXTURE_PATH}:21`,
    `Unwaived prefs-json ${FIXTURE_PATH}:26`,
    `Unwaived prefs-json ${FIXTURE_PATH}:29`,
  ]);
});

test('allows guarded parses, comments, strings, and non-SharedPreferences JSON parses', () => {
  const source = [
    'package fixture',
    '',
    'fun guarded(context: Context): JSONObject? {',
    '  val raw = prefs(context).getString("card", null) ?: return null',
    '  return try { JSONObject(raw) } catch (error: JSONException) { null }',
    '}',
    '',
    'fun guardedArray(prefs: SharedPreferences): JSONArray {',
    '  val raw = prefs.getString("cards", null) ?: return JSONArray()',
    '  return runCatching { JSONArray(raw) }.getOrElse { JSONArray() }',
    '}',
    '',
    'fun guardedException(context: Context) = try {',
    '  JSONObject(prefs(context).getString("card", null)!!)',
    '} catch (error: Exception) { null }',
    '',
    'fun guardedThrowable(context: Context) = try {',
    '  val raw = state(context).getString("card", null) ?: return null',
    '  JSONObject(raw)',
    '} catch (error: Throwable) { null }',
    '',
    '// prefs(context).getString("card", null)?.let { JSONObject(it) }',
    '/*',
    '  state(context).getString("card", null)?.let { JSONArray(it) }',
    '*/',
    'val documentation = "prefs(context).getString(\\"card\\", null)?.let { JSONObject(it) }"',
    'val rawDocumentation = """',
    '  JSONObject(prefs(context).getString("card", null) ?: "")',
    '"""',
    '',
    'fun bridge(payload: String) = JSONObject(payload)',
    'fun network(bytes: ByteArray) = JSONObject(String(bytes, Charsets.UTF_8))',
    'fun build(label: String) = JSONObject().put("label", label)',
    'fun fromJson(raw: String) = JSONArray(raw)',
    'fun fromBundle(bundle: Bundle) {',
    '  val raw = bundle.getString("card") ?: return',
    '  JSONObject(raw)',
    '}',
  ].join('\n');
  assert.deepEqual(violations([[FIXTURE_PATH, source]], []), []);
});

test('a waiver covers one occurrence and stale waivers are reported', () => {
  const duplicate = [
    'fun duplicate(context: Context) {',
    '  val raw = prefs(context).getString("card", null) ?: return',
    '  JSONObject(raw)',
    '  JSONObject(raw)',
    '}',
  ].join('\n');
  const waiver = `prefs-json ${FIXTURE_PATH}`;
  assert.deepEqual(violations([[FIXTURE_PATH, duplicate]], [waiver]), [
    `Unwaived prefs-json ${FIXTURE_PATH}:4`,
  ]);
  assert.deepEqual(
    violations(
      [
        [
          'apps/mobile/modules/other/android/src/main/java/Other.kt',
          'fun moved(context: Context) { JSONObject(prefs(context).getString("card", null)!!) }',
        ],
      ],
      ['prefs-json apps/mobile/modules/old/android/src/main/java/Old.kt']
    ),
    [
      'Unwaived prefs-json apps/mobile/modules/other/android/src/main/java/Other.kt:1',
      'Remove stale waiver: prefs-json apps/mobile/modules/old/android/src/main/java/Old.kt',
    ]
  );
});

test('tracked production Kotlin modules match the exact baseline inventory', () => {
  const files = [...trackedSources()];
  assert.ok(
    files.some(([path]) => path.endsWith('/homewidgetrefresh/HomeWidgetStore.kt')),
    'trackedSources must include HomeWidgetStore.kt'
  );
  assert.ok(
    files.some(([path]) => path.endsWith('/activeagentsliveupdate/SessionNotifications.kt')),
    'trackedSources must include SessionNotifications.kt'
  );
  assert.ok(
    files.every(([path]) => {
      const skipped = ['test', 'tests', 'fixtures', '__fixtures__'];
      return (
        path.includes('/android/src/main/') &&
        !path.split('/').some(segment => skipped.includes(segment))
      );
    }),
    'trackedSources must only include production Kotlin module sources'
  );
  assert.deepEqual(violations(files), []);
});
