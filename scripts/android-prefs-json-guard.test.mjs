import assert from 'node:assert/strict';
import test from 'node:test';
import { trackedSources, violations } from './android-prefs-json-guard.mjs';

const HOME_WIDGET_STORE =
  'apps/mobile/modules/home-widget-refresh/android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetStore.kt';
const SESSION_NOTIFICATIONS =
  'apps/mobile/modules/active-agents-live-update/android/src/main/java/com/kilocode/activeagentsliveupdate/SessionNotifications.kt';

test('reports unguarded SharedPreferences JSON parses through locals, lambdas, and references', () => {
  const source = [
    'import android.content.SharedPreferences',
    'fun direct(prefs: SharedPreferences) {',
    '  val raw = prefs.getString("raw", null)',
    '  val parsed = JSONObject(raw)',
    '  val chained = prefs.getString("c", null)?.let { JSONObject(it) }',
    '  val explicit = prefs.getString("e", null)?.let { value -> JSONObject(value) }',
    '  val ref = prefs.getString("r", null)?.let(::JSONObject)',
    '  val arrRef = prefs.getString("j", null)?.let(::JSONArray)',
    '  val array = JSONArray(prefs.getString("a", "[]")!!)',
    '  val all = prefs.all',
    '  for (value in all.values) {',
    '    if (value is String) JSONObject(value)',
    '  }',
    '  val live = "x ${JSONObject(prefs.getString("tpl", null)!!)}"',
    '}',
    'fun expression(prefs: SharedPreferences): JSONObject? = prefs.getString("x", null)?.let { JSONObject(it) }',
    'fun helper(context: Context) {',
    '  val store = context.getSharedPreferences("p", Context.MODE_PRIVATE)',
    '  val old = store.getString("old", null) ?: return',
    '  val converted = helperConvert(old)',
    '  JSONObject(converted.plaintext)',
    '}',
    'fun helperConvert(input: String): Wrapped = Wrapped(input)',
  ].join('\n');
  assert.deepEqual(violations([['scripts/fixture.kt', source]], []), [
    'Unwaived unguarded-prefs-json scripts/fixture.kt:4',
    'Unwaived unguarded-prefs-json scripts/fixture.kt:5',
    'Unwaived unguarded-prefs-json scripts/fixture.kt:6',
    'Unwaived unguarded-prefs-json scripts/fixture.kt:7',
    'Unwaived unguarded-prefs-json scripts/fixture.kt:8',
    'Unwaived unguarded-prefs-json scripts/fixture.kt:9',
    'Unwaived unguarded-prefs-json scripts/fixture.kt:12',
    'Unwaived unguarded-prefs-json scripts/fixture.kt:14',
    'Unwaived unguarded-prefs-json scripts/fixture.kt:16',
    'Unwaived unguarded-prefs-json scripts/fixture.kt:21',
  ]);
});

test('handles trailing commas, whitespace, extension receivers, getters, and braceless branches', () => {
  const source = [
    'import android.content.SharedPreferences',
    'fun trailing(prefs: SharedPreferences, cursor: Cursor) {',
    '  val raw = prefs.getString("key", null,)',
    '  JSONObject(raw)',
    '  val cur = cursor.getString(0,)',
    '  JSONObject(cur)',
    '  val safe = prefs.getString("only")',
    '  JSONObject(safe)',
    '}',
    'fun whitespace(prefs: SharedPreferences) {',
    '  val a = prefs.getString("a", null)',
    '    ?.let { JSONObject(it) }',
    '  val b = prefs.getString("b", null)',
    '    .let { JSONObject(it) }',
    '}',
    'fun SharedPreferences.parse(): JSONObject {',
    '  val all = all',
    '  return all.values.mapNotNull { value -> if (value is String) JSONObject(value) else null }',
    '}',
    'fun expression(prefs: SharedPreferences, flag: Boolean): Any? = if (flag)',
    '  JSONObject(prefs.getString("x", null)!!)',
    'else',
    '  JSONObject(prefs.getString("y", null)!!)',
    'fun rawBranch(prefs: SharedPreferences, flag: Boolean) {',
    '  val raw = if (flag)',
    '    prefs.getString("z", null)',
    '  else prefs.getString("w", null)',
    '  JSONObject(raw!!)',
    '}',
    'class Store(context: Context) {',
    '  private val prefs get() = context.getSharedPreferences("p", Context.MODE_PRIVATE)',
    '  fun destructured(): String? {',
    '    for ((key, value) in prefs.all) {',
    '      if (value is String) return JSONObject(value).toString()',
    '    }',
    '    return null',
    '  }',
    '}',
  ].join('\n');
  assert.deepEqual(violations([['scripts/syntax.kt', source]], []), [
    'Unwaived unguarded-prefs-json scripts/syntax.kt:4',
    'Unwaived unguarded-prefs-json scripts/syntax.kt:12',
    'Unwaived unguarded-prefs-json scripts/syntax.kt:14',
    'Unwaived unguarded-prefs-json scripts/syntax.kt:18',
    'Unwaived unguarded-prefs-json scripts/syntax.kt:21',
    'Unwaived unguarded-prefs-json scripts/syntax.kt:23',
    'Unwaived unguarded-prefs-json scripts/syntax.kt:28',
    'Unwaived unguarded-prefs-json scripts/syntax.kt:34',
  ]);
});

test('tracks typed and receiver lambdas, generic returns, and top-level code', () => {
  const source = [
    'import android.content.SharedPreferences',
    'fun lambdas(prefs: SharedPreferences) {',
    '  val typed = prefs.getString("t", null)?.let { raw: String? -> JSONObject(raw!!) }',
    '  val receiver = prefs.getString("r", null)!!.run { JSONObject(this) }',
    '  val nested = prefs.getString("n", null)?.let { raw ->',
    '    val trimmed = raw.trim()',
    '    JSONObject(trimmed)',
    '  }',
    '  val lines = prefs.getString("m", null)?.let { raw ->',
    '    raw.lines().map { JSONObject(it) }',
    '  }',
    '  val referenced = prefs.getString("ref", null)?.let { raw -> raw.let(::JSONObject) }',
    '  val withCall = with(prefs.getString("w", null)!!) { JSONObject(this) }',
    '}',
    'fun genericReturn(prefs: SharedPreferences): Map<String, JSONObject> {',
    '  val raw = prefs.getString("g", null)',
    '  return mapOf("entry" to JSONObject(raw))',
    '}',
    'fun notPrefs(prefs: SharedPreferences, extras: Bundle, thing: Thing) {',
    '  JSONObject(extras.getString("a", null)!!)',
    '  JSONObject(thing.getString("b", null)!!)',
    '  val cur = extras.getString(0,)',
    '  JSONObject(cur)',
    '}',
    'class Holder(context: Context) {',
    '  private val parsed = JSONObject(prefs(context).getString("p", null)!!)',
    '  init {',
    '    JSONObject(prefs(context).getString("q", null)!!)',
    '  }',
    '  fun inside(prefs: SharedPreferences) { JSONObject(prefs.getString("in", null)!!) }',
    '}',
    'fun defaultArg(prefs: SharedPreferences, parsed: JSONObject = JSONObject(prefs.getString("d", null)!!)) {',
    '  println(parsed)',
    '}',
    'fun prefs(context: Context): SharedPreferences = context.getSharedPreferences("p", 0)',
  ].join('\n');
  assert.deepEqual(violations([['scripts/taint.kt', source]], []), [
    'Unwaived unguarded-prefs-json scripts/taint.kt:3',
    'Unwaived unguarded-prefs-json scripts/taint.kt:4',
    'Unwaived unguarded-prefs-json scripts/taint.kt:7',
    'Unwaived unguarded-prefs-json scripts/taint.kt:10',
    'Unwaived unguarded-prefs-json scripts/taint.kt:12',
    'Unwaived unguarded-prefs-json scripts/taint.kt:13',
    'Unwaived unguarded-prefs-json scripts/taint.kt:17',
    'Unwaived unguarded-prefs-json scripts/taint.kt:26',
    'Unwaived unguarded-prefs-json scripts/taint.kt:28',
    'Unwaived unguarded-prefs-json scripts/taint.kt:30',
    'Unwaived unguarded-prefs-json scripts/taint.kt:32',
  ]);
});

test('rejects try/finally, narrow catches, catch bodies, and chained runCatching callbacks', () => {
  const source = [
    'import android.content.SharedPreferences',
    'import org.json.JSONException',
    'fun guards(prefs: SharedPreferences) {',
    '  try {',
    '    JSONObject(prefs.getString("a", null)!!)',
    '  } finally { println("done") }',
    '  try {',
    '    JSONObject(prefs.getString("b", null)!!)',
    '  } catch (e: RuntimeException) { }',
    '  try {',
    '    JSONObject(prefs.getString("c", null)!!)',
    '  } catch (e: IOException) { }',
    '  val chained = runCatching { prefs.getString("h", null)!! }.getOrElse { JSONObject(it) }',
    '  val chained2 = runCatching { prefs.getString("i", null)!! }.onFailure { JSONObject(it) }',
    '  try {',
    '    println("x")',
    '  } catch (e: Exception) {',
    '    JSONObject(prefs.getString("j", null)!!)',
    '  }',
    '}',
  ].join('\n');
  assert.deepEqual(violations([['scripts/excluded.kt', source]], []), [
    'Unwaived unguarded-prefs-json scripts/excluded.kt:5',
    'Unwaived unguarded-prefs-json scripts/excluded.kt:8',
    'Unwaived unguarded-prefs-json scripts/excluded.kt:11',
    'Unwaived unguarded-prefs-json scripts/excluded.kt:13',
    'Unwaived unguarded-prefs-json scripts/excluded.kt:14',
    'Unwaived unguarded-prefs-json scripts/excluded.kt:18',
  ]);
});

test('allows parses covered by JSONException-covering catches or runCatching', () => {
  const source = [
    'import android.content.SharedPreferences',
    'import org.json.JSONException',
    'fun guarded(prefs: SharedPreferences) {',
    '  try { JSONObject(prefs.getString("a", null)!!) } catch (e: JSONException) { }',
    '  try { JSONObject(prefs.getString("b", null)!!) } catch (e: Exception) { }',
    '  try { JSONObject(prefs.getString("c", null)!!) } catch (e: Throwable) { }',
    '  val ok = runCatching { JSONObject(prefs.getString("d", null)!!) }',
    '  val ok2 = try { JSONObject(prefs.getString("e", null)!!) } catch (e: JSONException) { null }',
    '  val ok3 = prefs.getString("f", null)?.let {',
    '    try { JSONObject(it) } catch (e: JSONException) { null }',
    '  }',
    '}',
  ].join('\n');
  assert.deepEqual(violations([['scripts/guarded.kt', source]], []), []);
});

test('ignores empty constructors, collection conversions, one-arg getString, comments, and literals', () => {
  const source = [
    'import android.content.SharedPreferences',
    'import org.json.JSONArray',
    'import org.json.JSONObject',
    'fun safe(prefs: SharedPreferences, cursor: Cursor, responseBody: String, cardJson: String) {',
    '  val empty = JSONObject()',
    '  val emptyArray = JSONArray()',
    '  val keys = prefs.all.keys',
    '  val encoded = JSONArray(keys.toList())',
    '  val parsed = JSONObject(responseBody)',
    '  val card = JSONObject(cardJson)',
    '  val value = JSONObject(responseBody).getString("name")',
    '  val cursorValue = parsedFromCursor.getString(0)',
    '  val allKeys = prefs.all.keys.all { it.isNotEmpty() }',
    '  val text = "JSONObject(prefs.getString(\\"x\\", null)!!)"',
    '  val raw = """',
    '    JSONObject(prefs.getString("y", null)!!)',
    '  """',
    '  // JSONObject(prefs.getString("z", null)!!)',
    '  /* JSONArray(prefs.getString("w", null)!!) */',
    '}',
  ].join('\n');
  assert.deepEqual(violations([['scripts/safe.kt', source]], []), []);
  assert.deepEqual(
    violations(
      [
        [
          'scripts/other.kt',
          'fun other(thing: Thing) {\n  JSONObject(thing.getString("x", null))\n}\n',
        ],
      ],
      []
    ),
    []
  );
});

test('a waiver covers one occurrence and stale waivers are reported', () => {
  const duplicate = [
    'import android.content.SharedPreferences',
    'fun twice(prefs: SharedPreferences) {',
    '  JSONObject(prefs.getString("a", null)!!)',
    '  JSONObject(prefs.getString("b", null)!!)',
    '}',
  ].join('\n');
  assert.deepEqual(
    violations([['scripts/waived.kt', duplicate]], ['unguarded-prefs-json scripts/waived.kt:3']),
    ['Unwaived unguarded-prefs-json scripts/waived.kt:4']
  );
  assert.deepEqual(
    violations([['scripts/waived.kt', duplicate]], ['unguarded-prefs-json scripts/waived.kt:4']),
    ['Unwaived unguarded-prefs-json scripts/waived.kt:3']
  );
  assert.deepEqual(
    violations(
      [
        [
          'scripts/new.kt',
          'import android.content.SharedPreferences\nfun once(prefs: SharedPreferences) {\n  JSONObject(prefs.getString("a", null)!!)\n}\n',
        ],
      ],
      ['unguarded-prefs-json scripts/old.kt:7']
    ),
    [
      'Unwaived unguarded-prefs-json scripts/new.kt:3',
      'Remove stale waiver: unguarded-prefs-json scripts/old.kt:7',
    ]
  );
});

test('discovers constructor, delegated, typed, and helper-initialized preference properties', () => {
  const source = [
    'import android.content.SharedPreferences',
    'class Injected(private val prefs: SharedPreferences) {',
    '  fun parse() {',
    '    JSONObject(prefs.getString("a", null)!!)',
    '  }',
    '}',
    'class Delegated(context: Context) {',
    '  private val prefs by lazy { context.getSharedPreferences("p", Context.MODE_PRIVATE) }',
    '  fun parse() {',
    '    JSONObject(prefs.getString("b", null)!!)',
    '  }',
    '  private val helperPrefs = prefs(context)',
    '  fun parseHelper() {',
    '    JSONObject(helperPrefs.getString("c", null)!!)',
    '  }',
    '  private val getterPrefs get() = requirePrefs(context)',
    '  fun parseGetter() {',
    '    JSONObject(getterPrefs.getString("d", null)!!)',
    '  }',
    '}',
    'fun prefs(context: Context): SharedPreferences = context.getSharedPreferences("p", 0)',
    'fun requirePrefs(context: Context): SharedPreferences = prefs(context)',
  ].join('\n');
  assert.deepEqual(violations([['scripts/properties.kt', source]], []), [
    'Unwaived unguarded-prefs-json scripts/properties.kt:4',
    'Unwaived unguarded-prefs-json scripts/properties.kt:10',
    'Unwaived unguarded-prefs-json scripts/properties.kt:14',
    'Unwaived unguarded-prefs-json scripts/properties.kt:18',
  ]);
});

test('scopes preference property detection to a single declaration', () => {
  const source = [
    'import android.content.SharedPreferences',
    'class Mixed(private val id: String, private val prefs: SharedPreferences) {',
    '  fun parse() {',
    '    JSONObject(id.getString("a", null)!!)',
    '    JSONObject(prefs.getString("b", null)!!)',
    '  }',
    '}',
    'class MixedHelper(context: Context, private val id: String, private val prefs = requirePrefs(context)) {',
    '  fun parse() {',
    '    JSONObject(id.getString("c", null)!!)',
    '    JSONObject(prefs.getString("d", null)!!)',
    '  }',
    '}',
    'class MixedBy(private val id: String, private val prefs by lazy { context.getSharedPreferences("p", 0) }) {',
    '  fun parse() {',
    '    JSONObject(id.getString("e", null)!!)',
    '    JSONObject(prefs.getString("f", null)!!)',
    '  }',
    '}',
    'class MixedDefault(',
    '  private val id: String = "id",',
    '  private val prefs: SharedPreferences,',
    ') {',
    '  private val other = context.getSharedPreferences("p", 0)',
    '  fun parse() {',
    '    JSONObject(id.getString("g", null)!!)',
    '    JSONObject(prefs.getString("h", null)!!)',
    '  }',
    '}',
    'fun requirePrefs(context: Context): SharedPreferences = context.getSharedPreferences("p", 0)',
  ].join('\n');
  assert.deepEqual(violations([['scripts/scope.kt', source]], []), [
    'Unwaived unguarded-prefs-json scripts/scope.kt:5',
    'Unwaived unguarded-prefs-json scripts/scope.kt:11',
    'Unwaived unguarded-prefs-json scripts/scope.kt:17',
    'Unwaived unguarded-prefs-json scripts/scope.kt:27',
  ]);
});

test('tracks this receivers, default preferences, and transitive preference helpers', () => {
  const source = [
    'import android.content.SharedPreferences',
    'fun SharedPreferences.parseThis(): String {',
    '  validate(this.getString("k", null)!!)',
    '  val direct = JSONObject(this.getString("a", null)!!)',
    '  return JSONObject(this.all.values.first() as String).toString()',
    '}',
    'fun fromDefault(context: Context) {',
    '  val prefs = PreferenceManager.getDefaultSharedPreferences(context)',
    '  JSONObject(prefs.getString("b", null)!!)',
    '}',
    'fun base(context: Context): SharedPreferences = context.getSharedPreferences("p", 0)',
    'fun requirePreferences(context: Context): SharedPreferences = base(context)',
    'fun transitive(context: Context) {',
    '  val p = requirePreferences(context)',
    '  JSONObject(p.getString("c", null)!!)',
    '}',
  ].join('\n');
  assert.deepEqual(violations([['scripts/receivers.kt', source]], []), [
    'Unwaived unguarded-prefs-json scripts/receivers.kt:4',
    'Unwaived unguarded-prefs-json scripts/receivers.kt:5',
    'Unwaived unguarded-prefs-json scripts/receivers.kt:9',
    'Unwaived unguarded-prefs-json scripts/receivers.kt:15',
  ]);
});

test('recognizes implicit preference reads after the Elvis operator', () => {
  const source = [
    'import android.content.SharedPreferences',
    'fun SharedPreferences.parse(cached: Any?): JSONObject {',
    '  val raw = cached ?: getString("k", null)',
    '  val first = JSONObject(raw!!)',
    '  val entries = cached ?: all',
    '  val second = JSONObject(entries.toString())',
    '  val direct = JSONObject(cached ?: getString("m", null)!!)',
    '  return first',
    '}',
  ].join('\n');
  assert.deepEqual(violations([['scripts/elvis.kt', source]], []), [
    'Unwaived unguarded-prefs-json scripts/elvis.kt:4',
    'Unwaived unguarded-prefs-json scripts/elvis.kt:6',
    'Unwaived unguarded-prefs-json scripts/elvis.kt:7',
  ]);
});

test('does not treat shadowed all as the preferences collection', () => {
  const source = [
    'import android.content.SharedPreferences',
    'fun SharedPreferences.parse(all: List<String>) = JSONObject(all.first())',
    'fun SharedPreferences.local() {',
    '  val all = listOf("x")',
    '  JSONObject(all.first())',
    '}',
    'fun SharedPreferences.real(): JSONObject {',
    '  val all = all',
    '  return JSONObject(all.values.first() as String)',
    '}',
  ].join('\n');
  assert.deepEqual(violations([['scripts/shadowed-all.kt', source]], []), [
    'Unwaived unguarded-prefs-json scripts/shadowed-all.kt:9',
  ]);
});

test('collects lambda and local taint context from default arguments', () => {
  const source = [
    'import android.content.SharedPreferences',
    'fun defaultLambda(prefs: SharedPreferences, parsed: JSONObject? = prefs.getString("k", null)?.let { JSONObject(it) }) {',
    '  println(parsed)',
    '}',
    'fun defaultLocals(prefs: SharedPreferences, parsed: JSONObject? = prefs.getString("k", null)?.let { raw ->',
    '  val trimmed = raw.trim()',
    '  JSONObject(trimmed)',
    '}) {',
    '  println(parsed)',
    '}',
    'fun defaultRef(prefs: SharedPreferences, parsed: Any? = prefs.getString("k", null)?.let(::JSONObject)) {',
    '  println(parsed)',
    '}',
  ].join('\n');
  assert.deepEqual(violations([['scripts/default-args.kt', source]], []), [
    'Unwaived unguarded-prefs-json scripts/default-args.kt:2',
    'Unwaived unguarded-prefs-json scripts/default-args.kt:7',
    'Unwaived unguarded-prefs-json scripts/default-args.kt:11',
  ]);
});

test('recognizes safe-call, asserted, and parenthesized this receivers', () => {
  const source = [
    'import android.content.SharedPreferences',
    'fun SharedPreferences?.nullableParse(): JSONObject {',
    '  val raw = this?.getString("raw", null)',
    '  val direct = JSONObject(this?.getString("a", null)!!)',
    '  val asserted = JSONObject(this!!.getString("b", null)!!)',
    '  val parens = JSONObject((this)?.getString("c", null)!!)',
    '  return JSONObject(raw)',
    '}',
  ].join('\n');
  assert.deepEqual(violations([['scripts/this-receivers.kt', source]], []), [
    'Unwaived unguarded-prefs-json scripts/this-receivers.kt:4',
    'Unwaived unguarded-prefs-json scripts/this-receivers.kt:5',
    'Unwaived unguarded-prefs-json scripts/this-receivers.kt:6',
    'Unwaived unguarded-prefs-json scripts/this-receivers.kt:7',
  ]);
});

test('scopes shadowed all to enclosing blocks and lambda parameters', () => {
  const source = [
    'import android.content.SharedPreferences',
    'fun SharedPreferences.lambdaParam(items: List<String>) {',
    '  items.forEach { all -> JSONObject(all) }',
    '  JSONObject(all.values.first() as String)',
    '}',
    'fun SharedPreferences.innerBlock() {',
    '  run {',
    '    val all = listOf("x")',
    '    JSONObject(all.first())',
    '  }',
    '  JSONObject(all.values.first() as String)',
    '}',
  ].join('\n');
  assert.deepEqual(violations([['scripts/shadow-scope.kt', source]], []), [
    'Unwaived unguarded-prefs-json scripts/shadow-scope.kt:4',
    'Unwaived unguarded-prefs-json scripts/shadow-scope.kt:11',
  ]);
});

test('checks shadowed all at each occurrence inside expression slices', () => {
  const source = [
    'import android.content.SharedPreferences',
    'fun SharedPreferences.parse() {',
    '  JSONObject(run { val all = listOf(1); all.first().toString() })',
    '  JSONObject(all.values.first() as String)',
    '}',
  ].join('\n');
  assert.deepEqual(violations([['scripts/slice-shadow.kt', source]], []), [
    'Unwaived unguarded-prefs-json scripts/slice-shadow.kt:4',
  ]);
});

test('treats lambda parameters as shadowing only inside the lambda body', () => {
  const source = [
    'import android.content.SharedPreferences',
    'fun SharedPreferences.parse() {',
    '  all.values.forEach { all -> JSONObject(all as String) }',
    '  JSONObject(all.values.first() as String)',
    '}',
  ].join('\n');
  assert.deepEqual(violations([['scripts/lambda-receiver.kt', source]], []), [
    'Unwaived unguarded-prefs-json scripts/lambda-receiver.kt:3',
    'Unwaived unguarded-prefs-json scripts/lambda-receiver.kt:4',
  ]);
});

test('ends braceless for-loop shadow scopes at a top-level semicolon', () => {
  const source = [
    'import android.content.SharedPreferences',
    'fun SharedPreferences.parse(items: List<String>) {',
    '  for (all in items) println(all); JSONObject(all.values.first() as String)',
    '}',
  ].join('\n');
  assert.deepEqual(violations([['scripts/for-scope.kt', source]], []), [
    'Unwaived unguarded-prefs-json scripts/for-scope.kt:3',
  ]);
});

test('checks shadowed all at absolute positions inside declaration initializers', () => {
  const source = [
    'import android.content.SharedPreferences',
    'fun SharedPreferences.parse(): JSONObject {',
    '  val parsed = run { val all = listOf(1); all.first().toString() }',
    '  return JSONObject(parsed)',
    '}',
  ].join('\n');
  assert.deepEqual(violations([['scripts/initializer-shadow.kt', source]], []), []);
});

test('checks shadowed all positions in padded nested arguments', () => {
  const source = [
    'import android.content.SharedPreferences',
    'fun SharedPreferences.parse() {',
    '  JSONObject(     run { val all = listOf(1); all.first().toString() })',
    '}',
  ].join('\n');
  assert.deepEqual(violations([['scripts/padded-arg-shadow.kt', source]], []), []);
});

test('keeps generic type argument commas inside declaration and braceless loop slices', () => {
  const source = [
    'import android.content.SharedPreferences',
    'fun SharedPreferences.parse(items: List<String>) {',
    '  val raw = convert<String, Int>(getString("k", null))',
    '  JSONObject(raw)',
    '  for (all in items) build<String, Int>(JSONObject(all))',
    '  JSONObject(all.values.first() as String)',
    '}',
  ].join('\n');
  assert.deepEqual(violations([['scripts/generic-comma.kt', source]], []), [
    'Unwaived unguarded-prefs-json scripts/generic-comma.kt:4',
    'Unwaived unguarded-prefs-json scripts/generic-comma.kt:6',
  ]);
});

test('keeps function-type generic arguments inside declaration slices', () => {
  const source = [
    'import android.content.SharedPreferences',
    'fun SharedPreferences.parse() {',
    '  val raw = convert<String, (Int) -> Int>(getString("k", null))',
    '  JSONObject(raw)',
    '}',
  ].join('\n');
  assert.deepEqual(violations([['scripts/generic-function-type.kt', source]], []), [
    'Unwaived unguarded-prefs-json scripts/generic-function-type.kt:4',
  ]);
});

test('keeps multiline generic arguments inside declaration slices', () => {
  const source = [
    'import android.content.SharedPreferences',
    'fun SharedPreferences.parse() {',
    '  val raw = convert<',
    '    String,',
    '    Int',
    '  >(getString("k", null))',
    '  JSONObject(raw)',
    '}',
  ].join('\n');
  assert.deepEqual(violations([['scripts/generic-multiline.kt', source]], []), [
    'Unwaived unguarded-prefs-json scripts/generic-multiline.kt:7',
  ]);
});

test('keeps multiline generic arguments inside expression-body functions', () => {
  const source = [
    'import android.content.SharedPreferences',
    'fun SharedPreferences.parse() = convert<',
    '  String,',
    '  Int',
    '>(getString("k", null)).let { JSONObject(it) }',
  ].join('\n');
  assert.deepEqual(violations([['scripts/generic-expression-body.kt', source]], []), [
    'Unwaived unguarded-prefs-json scripts/generic-expression-body.kt:5',
  ]);
});

test('does not treat comparison operators as generic type arguments', () => {
  const source = [
    'import android.content.SharedPreferences',
    'fun requirePrefs(context: Context): SharedPreferences = context.getSharedPreferences("p", 0)',
    'class Comparison(context: Context, private val flag: Boolean = 1 < 2, private val prefs: SharedPreferences = requirePrefs(context)) {',
    '  fun parse() {',
    '    JSONObject(flag.toString())',
    '    JSONObject(prefs.getString("a", null)!!)',
    '  }',
    '}',
  ].join('\n');
  assert.deepEqual(violations([['scripts/comparison.kt', source]], []), [
    'Unwaived unguarded-prefs-json scripts/comparison.kt:6',
  ]);
});

test('bounds default-argument shadow declarations to their enclosing lambda', () => {
  const source = [
    'import android.content.SharedPreferences',
    'fun SharedPreferences.parse(ignored: Any? = run { val all = listOf(1); all.first() }) {',
    '  JSONObject(all.values.first() as String)',
    '}',
  ].join('\n');
  assert.deepEqual(violations([['scripts/default-shadow.kt', source]], []), [
    'Unwaived unguarded-prefs-json scripts/default-shadow.kt:3',
  ]);
});

test('collects lambda parameter shadow scopes inside default arguments', () => {
  const source = [
    'import android.content.SharedPreferences',
    'fun SharedPreferences.parse(items: List<String>, parsed: JSONObject? = items.firstOrNull { all -> JSONObject(all) }) {',
    '  JSONObject(all.values.first() as String)',
    '}',
  ].join('\n');
  assert.deepEqual(violations([['scripts/default-lambda.kt', source]], []), [
    'Unwaived unguarded-prefs-json scripts/default-lambda.kt:3',
  ]);
});

test('skips when blocks whose subjects contain nested parentheses', () => {
  const source = [
    'import android.content.SharedPreferences',
    'fun SharedPreferences.parse(result: Any?) = when (id(result)) {',
    '  all -> JSONObject(all.values.first() as String)',
    '  else -> null',
    '}',
  ].join('\n');
  assert.deepEqual(violations([['scripts/when-subject.kt', source]], []), [
    'Unwaived unguarded-prefs-json scripts/when-subject.kt:3',
  ]);
});

test('continues property declarations across newlines before by', () => {
  const source = [
    'import android.content.SharedPreferences',
    'class DelegatedLineBreak(context: Context) {',
    '  private val prefs',
    '    by lazy { context.getSharedPreferences("p", Context.MODE_PRIVATE) }',
    '  fun parse() {',
    '    JSONObject(prefs.getString("a", null)!!)',
    '  }',
    '}',
  ].join('\n');
  assert.deepEqual(violations([['scripts/by-newline.kt', source]], []), [
    'Unwaived unguarded-prefs-json scripts/by-newline.kt:6',
  ]);
});

test('stops property initializer slices at top-level semicolons', () => {
  const source = [
    'import android.content.SharedPreferences',
    'class Box(context: Context) { private val extras = Bundle(); private val prefs = context.getSharedPreferences("p", 0); fun parse() { JSONObject(extras.getString("key", null)) } }',
  ].join('\n');
  assert.deepEqual(violations([['scripts/semicolon.kt', source]], []), []);
});

test('HomeWidgetStore waivers match its current unguarded parses', () => {
  const files = [...trackedSources()];
  const homeWidget = files.filter(([path]) => path === HOME_WIDGET_STORE);
  assert.deepEqual(violations(homeWidget, []), [
    `Unwaived unguarded-prefs-json ${HOME_WIDGET_STORE}:86`,
    `Unwaived unguarded-prefs-json ${HOME_WIDGET_STORE}:232`,
    `Unwaived unguarded-prefs-json ${HOME_WIDGET_STORE}:263`,
    `Unwaived unguarded-prefs-json ${HOME_WIDGET_STORE}:308`,
    `Unwaived unguarded-prefs-json ${HOME_WIDGET_STORE}:354`,
    `Unwaived unguarded-prefs-json ${HOME_WIDGET_STORE}:386`,
  ]);
  assert.deepEqual(violations(files), []);
});

test('tracked Android Kotlin modules match the exact baseline inventory', () => {
  const files = [...trackedSources()];
  const paths = files.map(([path]) => path);
  assert.ok(paths.includes(HOME_WIDGET_STORE), 'trackedSources must include HomeWidgetStore.kt');
  assert.ok(
    paths.includes(SESSION_NOTIFICATIONS),
    'trackedSources must include SessionNotifications.kt'
  );
  const unwaived = violations(files, []);
  for (const line of [64, 142, 500, 513]) {
    assert.ok(
      unwaived.includes(`Unwaived unguarded-prefs-json ${SESSION_NOTIFICATIONS}:${line}`),
      `SessionNotifications.kt:${line} must be reported as an unguarded parse`
    );
  }
  assert.deepEqual(
    violations(files),
    [],
    'the baseline must waive every current occurrence without any stale line entries'
  );
});
