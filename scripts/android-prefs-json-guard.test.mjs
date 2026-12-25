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
fun bundleParam(bundle: Bundle) = JSONObject(bundle.getString("param", ""))
fun editorParam(editor: SharedPreferences.Editor) = JSONObject(editor.getString("editor", ""))`;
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

test('only treats real for-loop headers as loop bindings', () => {
  const source = `val raw = prefs(context).getString("k", null)
if (raw in blockedKeys) { JSONObject(raw) }
while (raw in state(context).all) { JSONObject(raw) }
val safe = "safe"
if (safe in prefs(context).all) { JSONObject(safe) }
while (safe in prefs(context).all) { JSONObject(safe) }
for (raw in prefs(context).all.keys) { JSONObject(raw) }
for (item in safeList) { JSONObject(item) }`;
  assert.deepEqual(violations([['fixture.kt', source]], []), [
    'Unwaived prefs JSONObject parse: fixture.kt:2',
    'Unwaived prefs JSONObject parse: fixture.kt:3',
    'Unwaived prefs JSONObject parse: fixture.kt:7',
  ]);
});

test('resolves implicit receivers and member access chains to SharedPreferences', () => {
  const source = `fun SharedPreferences.parse(): JSONObject = JSONObject(getString("k", null))
fun SharedPreferences.block(): JSONObject {
  return JSONObject(this.getString("k2", null))
}
fun use(holder: Holder) {
  val first = JSONObject(holder.prefs()?.getString("k3", null) ?: "")
  val second = JSONObject(this.prefs.getString("k4", null))
  val ignored = JSONObject(holder.bundle.getString("k5", ""))
  val plain = JSONObject(getString("k6", null))
}
val applied = prefs(context).apply { val parsed = JSONObject(getString("k7", null)) }
val scoped = with(state(context)) { JSONObject(getString("k8", null)) }
val outside = with(holder) { JSONObject(getString("k9", null)) }
fun SharedPreferences.Editor.parse(): JSONObject = JSONObject(getString("k10", null))`;
  assert.deepEqual(violations([['fixture.kt', source]], []), [
    'Unwaived prefs JSONObject parse: fixture.kt:1',
    'Unwaived prefs JSONObject parse: fixture.kt:3',
    'Unwaived prefs JSONObject parse: fixture.kt:6',
    'Unwaived prefs JSONObject parse: fixture.kt:7',
    'Unwaived prefs JSONObject parse: fixture.kt:11',
    'Unwaived prefs JSONObject parse: fixture.kt:12',
  ]);
});

test('prefers declared types over file-wide helper definitions', () => {
  const source = `fun prefs(context: Context): SharedPreferences = context.getSharedPreferences("p", Context.MODE_PRIVATE)
fun withBundle(prefs: Bundle) = JSONObject(prefs.getString("card", ""))
fun withPrefs(prefs: SharedPreferences) = JSONObject(prefs.getString("k", null))
fun state(context: Context): Bundle = Bundle()
fun withState(state: SharedPreferences) = JSONObject(state.getString("s", null))
fun withStateBundle(state: Bundle) = JSONObject(state.getString("x", ""))`;
  assert.deepEqual(violations([['fixture.kt', source]], []), [
    'Unwaived prefs JSONObject parse: fixture.kt:3',
    'Unwaived prefs JSONObject parse: fixture.kt:5',
  ]);
});

test('handles bodyless function declarations with SharedPreferences return types', () => {
  const source = `interface Store {
  fun prefs(): SharedPreferences
}
expect fun preferences(): SharedPreferences
val parsed = JSONObject(prefs().getString("a", null))
val other = JSONObject(preferences().getString("b", null))
interface BundleStore {
  fun bundlePrefs(): Bundle
}
val ignored = JSONObject(bundlePrefs().getString("c", ""))
interface InlineStore { fun load(): SharedPreferences }
val inline = JSONObject(load().getString("d", null))
fun delegated(): SharedPreferences = delegate()
val delegatedParsed = JSONObject(delegated().getString("e", null))
interface Qualified { fun qualified(): android.content.SharedPreferences? }
val qualifiedParsed = JSONObject(qualified().getString("f", null))`;
  assert.deepEqual(violations([['fixture.kt', source]], []), [
    'Unwaived prefs JSONObject parse: fixture.kt:5',
    'Unwaived prefs JSONObject parse: fixture.kt:6',
    'Unwaived prefs JSONObject parse: fixture.kt:12',
    'Unwaived prefs JSONObject parse: fixture.kt:14',
    'Unwaived prefs JSONObject parse: fixture.kt:16',
  ]);
});

test('scopes declared types to the enclosing declaration', () => {
  const source = `fun render(prefs: Bundle) = prefs
fun prefs(ctx: Context): SharedPreferences = ctx.getSharedPreferences("p", Context.MODE_PRIVATE)
val parsed = JSONObject(prefs(ctx).getString("k", null) ?: "")
fun localScope() {
  val prefs: Bundle? = null
}
val parsedAgain = JSONObject(prefs(ctx).getString("k2", null) ?: "")
val typed: SharedPreferences? = lookup()
val typedParsed = JSONObject(typed!!.getString("t", null) ?: "")`;
  assert.deepEqual(violations([['fixture.kt', source]], []), [
    'Unwaived prefs JSONObject parse: fixture.kt:3',
    'Unwaived prefs JSONObject parse: fixture.kt:7',
    'Unwaived prefs JSONObject parse: fixture.kt:9',
  ]);
  const shadowedFactory = `fun older(prefs: SharedPreferences) = prefs
fun prefs(): Bundle = Bundle()
val safe = JSONObject(prefs().getString("card", "") ?: "")`;
  assert.deepEqual(violations([['fixture.kt', shadowedFactory]], []), []);
  const orderedParams = `fun secondPrefs(bundle: Bundle, prefs: SharedPreferences) = JSONObject(prefs.getString("second", null))
fun secondBundle(prefs: SharedPreferences, bundle: Bundle) = JSONObject(bundle.getString("second", ""))`;
  assert.deepEqual(violations([['fixture.kt', orderedParams]], []), [
    'Unwaived prefs JSONObject parse: fixture.kt:1',
  ]);
});

test('only treats bare this as an implicit SharedPreferences receiver', () => {
  const source = `fun helper(value: Any): Bundle = Bundle()
fun SharedPreferences.parseFromHelper(): JSONObject = JSONObject(helper(this).getString("card", ""))
fun SharedPreferences.parseDirect(): JSONObject = JSONObject(this.getString("k", null))
val applied = prefs(context).apply { JSONObject(this.getString("k", null)) }
val appliedHelper = prefs(context).apply { JSONObject(helper(this).getString("x", "")) }`;
  assert.deepEqual(violations([['fixture.kt', source]], []), [
    'Unwaived prefs JSONObject parse: fixture.kt:3',
    'Unwaived prefs JSONObject parse: fixture.kt:4',
  ]);
});

test('reports unqualified prefs all and getAll inside implicit receiver scopes', () => {
  const source = `fun SharedPreferences.parseAll(): JSONObject = JSONObject(all.values.first() as String)
fun SharedPreferences.parseGetAll(): JSONObject = JSONObject(getAll().values.first() as String)
val applied = prefs(context).apply {
  val first = JSONObject(all.values.first() as String)
  val second = JSONObject(getAll().values.first() as String)
}
val scoped = with(state(context)) { JSONObject(getAll().values.first() as String) }
val outside = with(holder) {
  val ignoredAll = JSONObject(all.values.first() as String)
  val ignoredGetAll = JSONObject(getAll().values.first() as String)
}
val collectionPredicate = listOf("{}").all { it.isNotEmpty() }`;
  assert.deepEqual(violations([['fixture.kt', source]], []), [
    'Unwaived prefs JSONObject parse: fixture.kt:1',
    'Unwaived prefs JSONObject parse: fixture.kt:2',
    'Unwaived prefs JSONObject parse: fixture.kt:4',
    'Unwaived prefs JSONObject parse: fixture.kt:5',
    'Unwaived prefs JSONObject parse: fixture.kt:7',
  ]);
});

test('recognizes SharedPreferences extension property getters as implicit receivers', () => {
  const source = `val SharedPreferences.cards: JSONArray get() = JSONArray(getString("cards", "[]"))
val SharedPreferences.parsed: JSONObject
  get() {
    return JSONObject(this.getString("parsed", "{}"))
  }
val SharedPreferences?.nullable: JSONObject get() = JSONObject(getString("nullable", "{}"))
val Bundle.cards: JSONArray get() = JSONArray(getString("cards", "[]"))
val Holder.prefsCards: JSONArray get() = JSONArray(getString("cards", "[]"))
var SharedPreferences.items: JSONArray
  get() = JSONArray(all.values.first() as String)
  set(value) { store(value) }`;
  assert.deepEqual(violations([['fixture.kt', source]], []), [
    'Unwaived prefs JSONArray parse: fixture.kt:1',
    'Unwaived prefs JSONObject parse: fixture.kt:4',
    'Unwaived prefs JSONObject parse: fixture.kt:6',
    'Unwaived prefs JSONArray parse: fixture.kt:10',
  ]);
});

test('removing a legacy occurrence without removing its waiver reports the stale waiver', () => {
  assert.deepEqual(violations([['fixture.kt', 'val safe = JSONObject()']], ['fixture.kt:12']), [
    'Remove stale waiver: fixture.kt:12',
  ]);
});
