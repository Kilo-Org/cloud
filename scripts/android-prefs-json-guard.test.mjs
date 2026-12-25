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
val values = state(context).all.values.filterIsInstance<String>().map { JSONObject(it) }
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
