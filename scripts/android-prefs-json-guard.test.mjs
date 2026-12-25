import assert from 'node:assert/strict';
import test from 'node:test';
import { violations, trackedSources } from './android-prefs-json-guard.mjs';

test('tracked production sources match the exact SharedPreferences JSON waiver inventory', () => {
  assert.deepEqual(violations(trackedSources()), []);
});

test('reports unguarded SharedPreferences JSONObject and JSONArray parses', () => {
  const source = `val a = prefs(context).getString("a", null)?.let { JSONObject(it) }
val b = prefs(context).getString("b", null)?.let { JSONArray(it) }
val c = JSONObject(context.getSharedPreferences("p", Context.MODE_PRIVATE).getString("c", null) ?: "")
val d = state(context).getString("d", null)
val parsedD = JSONArray(d)
fun load(context: Context, sessionId: String): JSONObject? {
  val stored = state(context).getString(KEY + sessionId, null) ?: return null
  return SessionCard().apply { fillFromJson(JSONObject(stored)) }
}`;
  assert.deepEqual(violations([['fixture.kt', source]], []), [
    'Unwaived prefs JSONObject parse: fixture.kt:1',
    'Unwaived prefs JSONArray parse: fixture.kt:2',
    'Unwaived prefs JSONObject parse: fixture.kt:3',
    'Unwaived prefs JSONArray parse: fixture.kt:5',
    'Unwaived prefs JSONObject parse: fixture.kt:8',
  ]);
});

test('ignores guarded parses, empty constructors, comments, and non-SharedPreferences JSON parses', () => {
  const source = `val guardedTry = try { JSONObject(state(context).getString("a", null) ?: "") } catch (error: JSONException) { null }
val guardedCatching = runCatching { JSONArray(prefs(context).getString("b", null) ?: "") }.getOrNull()
val emptyObject = JSONObject()
val emptyArray = JSONArray()
// JSONObject(prefs(context).getString("comment", null)!!)
/* JSONArray(state(context).getString("block", null)!!) */
val http = JSONObject(httpBody)
val fromBundle = JSONObject(extras.getString("card", ""))
val raw = state(context).getString("raw", null) ?: return
val guardedRaw = try { JSONObject(raw) } catch (error: JSONException) { null }
val guardedRawArray = runCatching { JSONArray(raw) }.getOrNull()`;
  assert.deepEqual(violations([['fixture.kt', source]], []), []);
});

test('requires a catch clause that handles JSONException or one of its supertypes', () => {
  const source = `val unrelated = try { JSONObject(prefs(context).getString("a", null) ?: "") } catch (error: IOException) { null }
val json = try { JSONArray(prefs(context).getString("b", null) ?: "") } catch (error: JSONException) { null }
val broad = try { JSONObject(prefs(context).getString("c", null) ?: "") } catch (error: Exception) { null }
val throwable = try { JSONArray(prefs(context).getString("d", null) ?: "") } catch (error: Throwable) { null }
val qualified = try { JSONObject(prefs(context).getString("e", null) ?: "") } catch (error: org.json.JSONException) { null }
val kotlinBroad = try { JSONObject(prefs(context).getString("e2", null) ?: "") } catch (error: kotlin.Exception) { null }
val chained = try { JSONObject(prefs(context).getString("f", null) ?: "") } catch (error: IOException) { null } catch (error: JSONException) { null }
val chainedUnrelated = try { JSONObject(prefs(context).getString("f2", null) ?: "") } catch (error: IOException) { null } catch (error: IllegalStateException) { null }
val finallyOnly = try { JSONArray(prefs(context).getString("g", null) ?: "") } finally { System.gc() }
val inCatchBody = try { "ok" } catch (error: JSONException) { JSONObject(prefs(context).getString("h", null) ?: "") }
val inFinallyBody = try { "ok" } finally { JSONArray(prefs(context).getString("i", null) ?: "") }`;
  assert.deepEqual(violations([['fixture.kt', source]], []), [
    'Unwaived prefs JSONObject parse: fixture.kt:1',
    'Unwaived prefs JSONObject parse: fixture.kt:8',
    'Unwaived prefs JSONArray parse: fixture.kt:9',
    'Unwaived prefs JSONObject parse: fixture.kt:10',
    'Unwaived prefs JSONArray parse: fixture.kt:11',
  ]);
});

test('does not treat single-argument getString calls as SharedPreferences reads', () => {
  const source = `val fromMap = JSONObject(readableMap.getString("card"))
val fromJson = JSONObject(json.getString("body"))
val fromResource = JSONObject(context.getString(R.string.default_json))
val formatted = JSONObject(context.getString(R.string.template, formatArg))
val fromPrefs = JSONObject(prefs(context).getString("stored", null) ?: "")`;
  assert.deepEqual(violations([['fixture.kt', source]], []), [
    'Unwaived prefs JSONObject parse: fixture.kt:5',
  ]);
});

test('reports SharedPreferences .all values parsed as JSON', () => {
  const source = `val values = state(context).all.values.filterIsInstance<String>().map { JSONObject(it) }
val cards = prefs(context).all
val parsedCards = JSONObject(cards.values.first() as String)
val collectionPredicate = listOf("{}").all { it.isNotEmpty() }
val unrelated = JSONObject(collection.values.first() as String)`;
  assert.deepEqual(violations([['fixture.kt', source]], []), [
    'Unwaived prefs JSONObject parse: fixture.kt:1',
    'Unwaived prefs JSONObject parse: fixture.kt:3',
  ]);
});

test('only treats SharedPreferences receivers as two-argument getString sources', () => {
  const source = `val fromBundle = JSONObject(extras.getString("card", ""))
val fromMap = JSONObject(readableMap.getString("body", ""))
val fromPrefs = JSONObject(prefs(context).getString("stored", null) ?: "")
val store = prefs(context)
val fromAlias = JSONObject(store.getString("alias", null) ?: "")
val fromTyped = JSONObject(context.getSharedPreferences("p", Context.MODE_PRIVATE).getString("typed", null) ?: "")
fun typedParam(prefs: SharedPreferences, bundle: Bundle) = JSONObject(prefs.getString("param", null))
fun bundleParam(bundle: Bundle) = JSONObject(bundle.getString("param", ""))`;
  assert.deepEqual(violations([['fixture.kt', source]], []), [
    'Unwaived prefs JSONObject parse: fixture.kt:3',
    'Unwaived prefs JSONObject parse: fixture.kt:5',
    'Unwaived prefs JSONObject parse: fixture.kt:6',
    'Unwaived prefs JSONObject parse: fixture.kt:7',
  ]);
});

test('decides receiver continuation across lines by the following token', () => {
  const source = `val raw = prefs(context).getString("a", null)
val next = foreign?.let { JSONObject(it) }
val parsed = raw
  .let { JSONObject(it) }
val chained = prefs(context).getString("c", null)
  ?.let { JSONObject(it) }
val bang = prefs(context).getString("d", null)!!
  .let { JSONObject(it) }`;
  assert.deepEqual(violations([['fixture.kt', source]], []), [
    'Unwaived prefs JSONObject parse: fixture.kt:4',
    'Unwaived prefs JSONObject parse: fixture.kt:6',
    'Unwaived prefs JSONObject parse: fixture.kt:8',
  ]);
});

test('follows declarations through aliases, transforms, and helper results', () => {
  const source = `val raw = state(context).getString("k", null)
val copy = raw
JSONObject(copy)
val trimmed = raw?.trim()
JSONObject(trimmed)
val encrypted = state(context).getString("e", null)
val opened = openValue(encrypted)
JSONObject(opened.plaintext)
val a = b
val b = a
JSONObject(a)
val unrelated = openValue(external)
JSONObject(unrelated.plaintext)`;
  assert.deepEqual(violations([['fixture.kt', source]], []), [
    'Unwaived prefs JSONObject parse: fixture.kt:3',
    'Unwaived prefs JSONObject parse: fixture.kt:5',
    'Unwaived prefs JSONObject parse: fixture.kt:8',
  ]);
});

test('scans string templates, nested quotes, and backtick identifiers', () => {
  const source = `val interpolated = "prefix \${JSONObject(prefs(context).getString("k", ""))}"
val nested = "a \${"b"} c"
val later = prefs(context).getString("later", null)?.let { JSONObject(it) }
fun \`card's\`() { }
val afterTick = JSONObject(prefs(context).getString("tick", null) ?: "")`;
  assert.deepEqual(violations([['fixture.kt', source]], []), [
    'Unwaived prefs JSONObject parse: fixture.kt:1',
    'Unwaived prefs JSONObject parse: fixture.kt:3',
    'Unwaived prefs JSONObject parse: fixture.kt:5',
  ]);
});

test('continues declaration right-hand sides across leading operators', () => {
  const source = `val raw = cache[key]
  ?: prefs(context).getString("k", null)
JSONObject(raw)
val both = cache[key]
  || prefs(context).getString("o", null) != null
JSONObject(both)`;
  assert.deepEqual(violations([['fixture.kt', source]], []), [
    'Unwaived prefs JSONObject parse: fixture.kt:3',
    'Unwaived prefs JSONObject parse: fixture.kt:6',
  ]);
});

test('resolves the nearest binding before enclosing lambda parameters', () => {
  const source = `val shadowed = prefs(context).getString("k", null)?.let { raw -> run { val raw = "safe"; JSONObject(raw) } }
val derived = safe?.let { raw -> run { val raw = prefs(context).getString("d", null); JSONObject(raw) } }
val outer = prefs(context).getString("o", null)?.let { raw -> run { JSONObject(raw) } }`;
  assert.deepEqual(violations([['fixture.kt', source]], []), [
    'Unwaived prefs JSONObject parse: fixture.kt:2',
    'Unwaived prefs JSONObject parse: fixture.kt:3',
  ]);
});

test('recognizes guarded runCatching with nested or multiline generic arguments', () => {
  const source = `val nested = runCatching<Map<String, Any>> { JSONObject(prefs(context).getString("a", "{}")) }.getOrNull()
val multiline = runCatching<
  Map<String, Any>
> { JSONArray(state(context).getString("b", "[]") ?: "[]") }.getOrNull()
val unguarded = JSONObject(prefs(context).getString("c", "{}"))`;
  assert.deepEqual(violations([['fixture.kt', source]], []), [
    'Unwaived prefs JSONObject parse: fixture.kt:5',
  ]);
});

test('reports run receivers and complex prefs expressions without flagging shadows', () => {
  const source = `val fromRun = prefs(context).getString("a", null)?.run { JSONObject(this) }
val trimmed = prefs(context).getString("b", null)?.let { raw -> JSONObject(raw.trim()) }
val fallback = state(context).getString("c", null)
val parsedFallback = JSONObject(fallback ?: "{}")
val chained = prefs(context).getString("d", null)?.takeIf { it.isNotBlank() }?.let { JSONObject(it) }
val outer = prefs(context).getString("f", null)
val innerShadow = run {
  val outer = "not prefs"
  JSONObject(outer)
}
val lambdaShadow = prefs(context).getString("g", null)?.let { raw ->
  listOf("none").map { raw -> JSONObject(raw) }
}`;
  assert.deepEqual(violations([['fixture.kt', source]], []), [
    'Unwaived prefs JSONObject parse: fixture.kt:1',
    'Unwaived prefs JSONObject parse: fixture.kt:2',
    'Unwaived prefs JSONObject parse: fixture.kt:4',
    'Unwaived prefs JSONObject parse: fixture.kt:5',
  ]);
});

test('removing a legacy occurrence without removing its waiver reports the stale waiver', () => {
  assert.deepEqual(violations([['fixture.kt', 'val safe = JSONObject()']], ['fixture.kt:12']), [
    'Remove stale waiver: fixture.kt:12',
  ]);
});
