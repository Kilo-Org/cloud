/* eslint-disable eslint-plugin-import/no-nodejs-modules, eslint-plugin-unicorn/prefer-module, max-lines -- this test reads the Kotlin sources from disk, the only place their contract is observable without an Android build */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { SILENT_ANDROID_NOTIFICATION_CHANNEL_IDS } from '@/lib/android-notification-channels';

/**
 * The session notification path is Kotlin plus a JS bridge, and only an Android
 * build compiles the Kotlin half. Two defects shipped that a compiler or an
 * emulator caught first: a call to a card helper that did not exist, and a
 * dismissal that cancelled the card but never told JS to unfollow. These tests
 * read the sources so both classes fail here, on any machine.
 */

const KOTLIN_DIR = join(
  __dirname,
  '../../modules/active-agents-live-update/android/src/main/java/com/kilocode/activeagentsliveupdate'
);

function kotlin(file: string): string {
  return readFileSync(join(KOTLIN_DIR, file), 'utf8');
}

const MODULE = kotlin('ActiveAgentsLiveUpdateModule.kt');
const NOTIFICATIONS = kotlin('SessionNotifications.kt');
const RECEIVER = kotlin('ActiveAgentsActionReceiver.kt');
const WORKER = kotlin('ActiveAgentsApproveWorker.kt');
const BRIDGE = readFileSync(join(__dirname, 'session-notification.ts'), 'utf8');
const APPROVE_TASK = readFileSync(join(__dirname, 'approve-task.ts'), 'utf8');
const REGISTER = readFileSync(join(__dirname, 'register.ts'), 'utf8');
const SESSION_CARD_CONTRACT: {
  keys: Record<string, string>;
  optionalStringFields: string[];
  absentOptionalString: string;
  finishedUntilKey: string;
} = JSON.parse(readFileSync(join(__dirname, 'session-notification-contract.json'), 'utf8'));
const BUILD_GRADLE = readFileSync(
  join(__dirname, '../../modules/active-agents-live-update/android/build.gradle'),
  'utf8'
);

function screamingSnake(key: string): string {
  return key.replaceAll(/([a-z0-9])([A-Z])/gu, '$1_$2').toUpperCase();
}

/** The text of one Kotlin function body, from its signature to its closing brace. */
function body(source: string, signature: string): string {
  const start = source.indexOf(signature);
  expect(start, `${signature} is missing`).toBeGreaterThan(-1);
  let depth = 0;
  for (let index = source.indexOf('{', start); index < source.length; index += 1) {
    if (source[index] === '{') {
      depth += 1;
    } else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(start, index + 1);
      }
    }
  }
  return source.slice(start);
}

/** Names matched by `pattern`'s first group, as a sorted unique list. */
function names(source: string, pattern: RegExp): string[] {
  return [...new Set([...source.matchAll(pattern)].map(match => match[1] ?? ''))].toSorted();
}

describe('SessionNotificationCard', () => {
  const fields = names(body(NOTIFICATIONS, 'class SessionNotificationCard'), /@Field var (\w+)/g);

  it('writes and reads back every field it declares', () => {
    expect(fields.length).toBeGreaterThan(0);
    const written = names(
      body(NOTIFICATIONS, 'fun toJson()'),
      /put\(BuildConfig\.SESSION_CARD_KEY_(\w+)/g
    );
    const read = names(body(NOTIFICATIONS, 'fun fillFromJson('), /^\s+(\w+) = /gm);
    expect(written).toEqual(fields.map(field => screamingSnake(field)).toSorted());
    expect(read).toEqual(fields);
  });

  it('declares every field the JS bridge sends', () => {
    const sent = names(body(BRIDGE, 'export type SessionNotificationCard = {'), /^\s{2}(\w+): /gm);
    expect(sent).toEqual(fields);
  });

  it('reads an absent optional field as absent, never as the text "null"', () => {
    const reader = body(NOTIFICATIONS, 'fun fillFromJson(');
    for (const field of SESSION_CARD_CONTRACT.optionalStringFields) {
      expect(reader, `${field} must go through optionalString`).toContain(
        `${field} = optionalString(json, BuildConfig.SESSION_CARD_KEY_${screamingSnake(field)})`
      );
    }
    expect(body(NOTIFICATIONS, 'private fun optionalString(')).toContain('json.isNull(key)');
    expect(body(NOTIFICATIONS, 'private fun optionalString(')).toContain(
      'BuildConfig.SESSION_CARD_ABSENT_OPTIONAL_STRING'
    );
  });

  it('parses the bridge JSON with the reader the store writes for', () => {
    expect(MODULE).toContain('fillFromJson(JSONObject(cardJson))');
  });

  it('shows a session Approve action only when the card recorded the full command', () => {
    const build = body(NOTIFICATIONS, 'private fun builder(');
    expect(build).toMatch(
      /card\.approveLabel\?\.let \{ label ->\s+if \(card\.approvalKey != null && card\.approveCommandShown\) \{\s+builder\.addAction\(ApprovalGate\.action/
    );
    expect(body(NOTIFICATIONS, 'fun fillFromJson(')).toContain(
      'approveCommandShown = json.optBoolean(BuildConfig.SESSION_CARD_KEY_APPROVE_COMMAND_SHOWN)'
    );
  });
});

describe('session notification contract', () => {
  it('is the one field list the TS bridge, Gradle, and Kotlin consume', () => {
    const fields = names(body(NOTIFICATIONS, 'class SessionNotificationCard'), /@Field var (\w+)/g);
    expect(Object.keys(SESSION_CARD_CONTRACT.keys).toSorted()).toEqual(fields);
    expect(SESSION_CARD_CONTRACT.absentOptionalString).toBe('');
    expect(SESSION_CARD_CONTRACT.finishedUntilKey).toBe('finishedUntil');

    expect(BRIDGE).toContain(
      "import SESSION_CARD_CONTRACT from './session-notification-contract.json'"
    );
    expect(BRIDGE).toContain('SESSION_CARD_CONTRACT.keys');
    expect(BRIDGE).toContain('SESSION_CARD_CONTRACT.absentOptionalString');
    expect(BRIDGE).toContain('[SESSION_CARD_CONTRACT.finishedUntilKey]');

    expect(BUILD_GRADLE).toContain('import groovy.json.JsonSlurper');
    expect(BUILD_GRADLE).toContain(
      "new File(projectDir, '../../../src/glanceable-android/session-notification-contract.json')"
    );
    expect(BUILD_GRADLE).toContain(
      "buildConfigField 'String', 'SESSION_CARD_ABSENT_OPTIONAL_STRING'"
    );
    expect(BUILD_GRADLE).toContain("buildConfigField 'String', 'SESSION_CARD_FINISHED_UNTIL_KEY'");
    expect(BUILD_GRADLE).toContain('SESSION_CARD_KEY_');

    for (const [field, key] of Object.entries(SESSION_CARD_CONTRACT.keys)) {
      expect(NOTIFICATIONS).toContain(`BuildConfig.SESSION_CARD_KEY_${screamingSnake(field)}`);
      expect(NOTIFICATIONS).not.toContain(`"${key}"`);
    }
    expect(NOTIFICATIONS).toContain('BuildConfig.SESSION_CARD_ABSENT_OPTIONAL_STRING');
    expect(NOTIFICATIONS).toContain('BuildConfig.SESSION_CARD_FINISHED_UNTIL_KEY');
    expect(NOTIFICATIONS).not.toContain(`"${SESSION_CARD_CONTRACT.finishedUntilKey}"`);
    expect(body(NOTIFICATIONS, 'fun toJson()')).not.toContain('?: ""');
    expect(body(NOTIFICATIONS, 'private fun optionalString(')).not.toContain('ifEmpty');
  });
});

describe('SessionNotifications', () => {
  it('defines every helper the module and the receiver call', () => {
    const called = names(MODULE + RECEIVER, /SessionNotifications\.(\w+)\(/g);
    expect(called.length).toBeGreaterThan(0);
    for (const name of called) {
      expect(NOTIFICATIONS, `SessionNotifications.${name} is never defined`).toContain(
        `fun ${name}(`
      );
    }
  });

  it('arms the finished-card timeout only where the API has it', () => {
    const post = body(NOTIFICATIONS, 'fun post(');
    expect(post).toMatch(
      /if \(timeoutMs > 0 && Build\.VERSION\.SDK_INT >= 26\) \{\s+builder\.setTimeoutAfter/
    );
  });

  it('keeps a finished card stored, marked with its window, so a teardown can cancel it', () => {
    // The restore reads `finishedUntil` to keep it out of the followed set; the
    // teardown's prune cancels every stored card, so an unstored one would
    // survive a sign-out.
    const post = body(NOTIFICATIONS, 'fun post(');
    expect(post).toMatch(
      /if \(timeoutMs > 0\) \{\s+stored\.put\(FINISHED_UNTIL, nowMs \+ timeoutMs\)/
    );
    expect(post).toContain('putString(KEY_PREFIX + card.sessionId, stored.toString())');
    expect(post).not.toContain('editor.remove(');
    expect(NOTIFICATIONS).toContain(
      'private const val FINISHED_UNTIL = BuildConfig.SESSION_CARD_FINISHED_UNTIL_KEY'
    );
    expect(BRIDGE).toContain('[SESSION_CARD_CONTRACT.finishedUntilKey]: z.number().optional()');
  });

  it('persists the effective card drawn at the post clock', () => {
    // The stored card must be the one shownAt drew, not the pre-quiet card, so
    // an elapsed quiet window changes the serialized state exactly once.
    const post = body(NOTIFICATIONS, 'fun post(');
    const shown = post.indexOf('val shown = card.shownAt(nowMs)');
    const stored = post.indexOf('val stored = shown.toJson()');
    const timeout = post.indexOf('if (timeoutMs > 0) {');
    expect(shown).toBeGreaterThan(-1);
    expect(stored).toBeGreaterThan(shown);
    expect(timeout).toBeGreaterThan(stored);
    expect(post).toContain('val builder = builder(context, shown)');
    expect(post.match(/card\.shownAt\(nowMs\)/g)).toHaveLength(1);
    expect(post).not.toContain('val stored = card.toJson()');
  });

  it('skips storage, rebuild, notify, sweep, and alarm work for an unchanged card', () => {
    const post = body(NOTIFICATIONS, 'fun post(');
    const guard = post.indexOf('previousJson == stored.toString()');
    expect(guard).toBeGreaterThan(-1);
    // Finished cards and forced restore/alarm reposts must never take the fast
    // path, and the legacy marker and stale retirement backlog must both match.
    expect(post).toMatch(
      /if \(\s*!force &&\s*timeoutMs == 0L &&\s*previousJson == stored\.toString\(\) &&\s*legacyRetired &&\s*staleRetiring\.isEmpty\(\)\s*\) \{\s*return\s*\}/
    );
    const ret = post.indexOf('return', guard);
    const write = post.indexOf('.commitOrReport("Cannot persist the followed session card")');
    const legacy = post.indexOf('cancelLegacy(context, card.sessionId, card)');
    const build = post.indexOf('val builder = builder(context, shown)');
    const notify = post.indexOf('manager(context).notify(');
    const sweep = post.indexOf('sweepRetiring(');
    const quiet = post.indexOf('scheduleQuiet(context, card, nowMs)');
    expect(ret).toBeGreaterThan(guard);
    expect(ret).toBeLessThan(write);
    expect(ret).toBeLessThan(legacy);
    expect(ret).toBeLessThan(build);
    expect(ret).toBeLessThan(notify);
    expect(ret).toBeLessThan(sweep);
    expect(ret).toBeLessThan(quiet);
    // Writing is itself conditional, so even a forced matching repost skips the
    // synchronous SharedPreferences commit while still rebuilding the card.
    expect(post).toMatch(
      /if \(previousJson != stored\.toString\(\)\) \{\s+state\(context\)\s+\.edit\(\)\s+\.putString\(KEY_PREFIX \+ card\.sessionId, stored\.toString\(\)\)\s+\.commitOrReport\("Cannot persist the followed session card"\)\s+\}/
    );
  });

  it('sweeps stale retiring asks and retires legacy records before using the fast path', () => {
    const post = body(NOTIFICATIONS, 'fun post(');
    expect(post).toContain(
      'retiring(context, card.sessionId) - setOfNotNull(card.approvalKey, previousApprovalKey)'
    );
    expect(post).toContain('if (!legacyRetired) {');
    const guard = post.indexOf('previousJson == stored.toString()');
    expect(post.indexOf('val staleRetiring =')).toBeGreaterThan(-1);
    expect(post.indexOf('val staleRetiring =')).toBeLessThan(guard);
    expect(post.indexOf('val legacyRetired =')).toBeGreaterThan(-1);
    expect(post.indexOf('val legacyRetired =')).toBeLessThan(guard);
  });

  it('forces restore and quiet-alarm reposts to rebuild while skipping a matching write', () => {
    const post = body(NOTIFICATIONS, 'fun post(');
    expect(post).toContain('force: Boolean = false');
    expect(post).toMatch(/!force &&[\s\S]*?previousJson == stored\.toString\(\)/);
    expect(body(NOTIFICATIONS, 'fun postQuiet(')).toContain('post(context, card, 0, force = true)');
    expect(body(NOTIFICATIONS, 'fun restore(')).toMatch(
      /post\(context, SessionNotificationCard\(\)\.apply \{[\s\S]*?fillFromJson\(json\)[\s\S]*?\}, 0, force = true\)/
    );
    const write = post.indexOf('.commitOrReport("Cannot persist the followed session card")');
    const build = post.indexOf('val builder = builder(context, shown)');
    expect(write).toBeLessThan(build);
  });

  it('skips a redundant failure restore when storage already holds the previous card', () => {
    const post = body(NOTIFICATIONS, 'fun post(');
    expect(post).toMatch(/if \(previousJson != stored\.toString\(\)\) \{\s+state\(context\)/);
    const restoreStored = body(NOTIFICATIONS, 'private fun restoreStored(');
    const equality = restoreStored.indexOf(
      'if (current == previousJson && (previousJson != null || !marker))'
    );
    const ret = restoreStored.indexOf('return', equality);
    const edit = restoreStored.indexOf('val editor = state(context).edit()');
    expect(equality).toBeGreaterThan(-1);
    expect(ret).toBeGreaterThan(equality);
    expect(edit).toBeGreaterThan(ret);
    expect(body(NOTIFICATIONS, 'private fun abandonPost(')).toContain(
      'restoreStored(context, card.sessionId, previousJson)'
    );
  });

  it('prunes every stale card through one shared editor and one commit', () => {
    const prune = body(NOTIFICATIONS, 'fun prune(');
    expect(prune).toContain(
      'val stale = storedSessionIds(context).filterNot { keepSet.contains(it) }'
    );
    const guard = prune.indexOf('if (stale.isEmpty())');
    const edit = prune.indexOf('val editor = state(context).edit()');
    expect(guard, 'empty prune must return before writing').toBeGreaterThan(-1);
    expect(edit, 'prune must open one shared editor').toBeGreaterThan(guard);
    expect(prune.match(/cancelWithEditor\(context, sessionId, editor\)/g)).toHaveLength(1);
    expect(prune).not.toMatch(/\bcancel\(context, sessionId\)/);
    expect(prune.match(/commitOrReport\(/g)).toHaveLength(1);
    const commit = prune.indexOf('.commitOrReport(');
    expect(commit).toBeGreaterThan(prune.indexOf('cancelWithEditor(context, sessionId, editor)'));
    expect(prune.slice(0, guard)).not.toContain('commitOrReport(');
  });

  it('commits a standalone cancellation once after its teardown', () => {
    const cancel = body(NOTIFICATIONS, 'fun cancel(');
    const edit = cancel.indexOf('val editor = state(context).edit()');
    const teardown = cancel.indexOf('cancelWithEditor(context, sessionId, editor)');
    const commit = cancel.indexOf('.commitOrReport(');
    expect(edit).toBeGreaterThan(-1);
    expect(teardown).toBeGreaterThan(edit);
    expect(commit).toBeGreaterThan(teardown);
    expect(cancel.match(/commitOrReport\(/g)).toHaveLength(1);
    const helper = body(NOTIFICATIONS, 'private fun cancelWithEditor(');
    expect(helper).not.toContain('commitOrReport(');
    expect(helper).not.toContain('.edit()');
  });

  it("retires a pruned session's asks through the shared editor without another commit", () => {
    const sweep = body(NOTIFICATIONS, 'private fun sweepRetiring(');
    expect(sweep).toContain('editor: SharedPreferences.Editor? = null');
    expect(sweep).toContain(
      'updateRetiring(context, sessionId, editor) { keys -> keys - cancelled }'
    );
    const update = body(NOTIFICATIONS, 'private fun updateRetiring(');
    expect(update).toContain('val target = editor ?: state(context).edit()');
    expect(update.match(/commitOrReport\(/g)).toHaveLength(1);
    const commit = update.indexOf('.commitOrReport(');
    expect(commit).toBeGreaterThan(-1);
    expect(update.slice(0, commit)).toContain('if (editor == null)');
  });

  it('gives each session its own explicit notification group', () => {
    expect(body(NOTIFICATIONS, 'private fun builder(')).toMatch(
      /\.setGroup\("followed-session:\$\{card\.sessionId\}"\)/
    );
    expect(NOTIFICATIONS).not.toContain('setGroupSummary(true)');
  });

  it('names a session through the shared identity, never through a derived id', () => {
    // The notification pair and every action record carry the whole session id,
    // so one session can never take another's card or another's action.
    const gate = kotlin('ApprovalGate.kt');
    const identity = kotlin('SessionNotificationIdentity.kt');
    const post = body(NOTIFICATIONS, 'fun post(');
    const cancel = body(NOTIFICATIONS, 'private fun cancelWithEditor(');
    expect(post).toContain('SessionNotificationIdentity.tag(card.sessionId)');
    expect(post).toContain('SessionNotificationIdentity.NOTIFICATION_ID');
    expect(cancel).toContain('SessionNotificationIdentity.tag(sessionId)');
    expect(cancel).toContain('SessionNotificationIdentity.NOTIFICATION_ID');
    expect(body(NOTIFICATIONS, 'private fun quietIntent(')).toContain(
      'SessionNotificationIdentity.sessionData(sessionId)'
    );
    expect(body(NOTIFICATIONS, 'private fun dismissIntent(')).toContain(
      'SessionNotificationIdentity.sessionData(sessionId)'
    );
    expect(body(gate, 'fun intent(')).toContain(
      'SessionNotificationIdentity.sessionData(sessionId)'
    );
    // The Approve record carries the ask as well as the session, so a newer ask
    // is a different record and cannot rewrite the one the card in the shade
    // still shows.
    expect(body(gate, 'fun intent(')).toContain(
      'SessionNotificationIdentity.askData(sessionId, approvalKey)'
    );
    // Nothing outside the retirement helpers may derive an identity from a hash.
    expect(identity).toContain('fun legacyNotificationId(');
    expect(identity).toContain('fun legacyRequestCode(');
    expect(NOTIFICATIONS).not.toContain('hashCode()');
  });

  it('restores the persisted live card through the same native posting path', () => {
    const restore = body(NOTIFICATIONS, 'fun restore(');
    expect(restore).toContain('getString(KEY_PREFIX + sessionId, null) ?: return');
    expect(restore).toContain('json.has(FINISHED_UNTIL)');
    expect(restore).toContain('fillFromJson(json)');
    expect(restore).toContain('post(context, SessionNotificationCard()');
    expect(restore).toContain('if (approvalKey != null && !approveCommandShown)');
    expect(MODULE).toContain('AsyncFunction("restoreSession")');
    expect(MODULE).toContain('SessionNotifications.restore(context, sessionId)');
  });

  it('clears Approve only for the matching ask and reposts the stored card', () => {
    const clear = body(NOTIFICATIONS, 'fun clearApproval(');
    expect(clear).toContain('json.has(FINISHED_UNTIL)');
    expect(clear).toContain('if (card.approvalKey != approvalKey)');
    expect(clear).toContain('card.approvalKey = null');
    expect(clear).toContain('card.approveLabel = null');
    expect(clear).toContain('card.approveCommandShown = false');
    expect(clear).toContain('post(context, card, 0, force = true)');
    expect(MODULE).toContain('AsyncFunction("clearSessionApproval")');
    expect(MODULE).toContain('SessionNotifications.clearApproval(context, sessionId, approvalKey)');
    expect(BRIDGE).toContain('clearSessionApproval(sessionId: string, approvalKey: string)');
  });

  it('retires the answered ask even when the stored entry cannot be read', () => {
    const clear = body(NOTIFICATIONS, 'fun clearApproval(');
    const guard = clear.indexOf('catch (error: JSONException)');
    expect(guard, 'an unreadable entry must be caught').toBeGreaterThan(-1);
    const recovery = clear.slice(guard);
    expect(recovery).toContain(
      'card = SessionNotificationCard().apply { this.approvalKey = approvalKey }'
    );
    expect(recovery).toContain('cancelWithEditor(');
    expect(recovery).not.toContain('card = null');
  });

  it('retires an earlier card before this post builds its own records', () => {
    // The retirement acts only on records the earlier build left, so it runs
    // before the post that builds this session's own records.
    const post = body(NOTIFICATIONS, 'fun post(');
    const retirement = post.indexOf('cancelLegacy(context, card.sessionId, card)');
    const build = post.indexOf('val builder = builder(');
    expect(retirement).toBeGreaterThan(-1);
    expect(build).toBeGreaterThan(-1);
    expect(retirement).toBeLessThan(build);
  });

  it('retires the earlier build once per followed session and clears the marker on cancel', () => {
    // Routine updates have nothing left to retire after the first pass, so the
    // cleanup is skipped by a per-session marker; cancelling still cleans up
    // unconditionally and drops the marker so a re-followed session retires it.
    const prefix = /private const val LEGACY_RETIRED_PREFIX = "([^"]+)"/.exec(NOTIFICATIONS)?.[1];
    expect(prefix).toBeDefined();
    expect(prefix?.startsWith('session:')).toBe(false);
    const post = body(NOTIFICATIONS, 'fun post(');
    const guard = post.indexOf(`getBoolean(LEGACY_RETIRED_PREFIX + card.sessionId, false)`);
    const retirement = post.indexOf('cancelLegacy(context, card.sessionId, card)');
    const marker = post.indexOf('putBoolean(LEGACY_RETIRED_PREFIX + card.sessionId, true)');
    expect(guard).toBeGreaterThan(-1);
    expect(retirement).toBeGreaterThan(guard);
    expect(marker).toBeGreaterThan(retirement);
    const cancel = body(NOTIFICATIONS, 'private fun cancelWithEditor(');
    expect(cancel).toContain('.remove(LEGACY_RETIRED_PREFIX + sessionId)');
    expect(cancel).toContain('cancelLegacy(context, sessionId, card)');
    expect(cancel).not.toContain('getBoolean(LEGACY_RETIRED_PREFIX');
  });

  it('retires a card under both Approve identities a build could have posted it', () => {
    // A card posted before the Approve record carried its ask keeps that record
    // under the session alone, so a teardown that cancelled only the ask-keyed
    // one would leave a stale Approve action behind its card.
    const actions = body(NOTIFICATIONS, 'private fun cancelActions(');
    const askKeyed = actions.indexOf(
      'ApprovalGate.cancel(context, APPROVE_REQUEST_CODE, sessionId, approvalKey)'
    );
    const sessionOnly = actions.indexOf(
      'ApprovalGate.cancel(context, APPROVE_REQUEST_CODE, sessionId, null)'
    );
    expect(askKeyed, 'the ask-keyed record must be cancelled').toBeGreaterThan(-1);
    expect(sessionOnly, 'the session-only record must be cancelled too').toBeGreaterThan(-1);
    expect(sessionOnly).toBeGreaterThan(askKeyed);
  });

  it('starts restoration even when registration loads after the app became active', () => {
    expect(REGISTER).toMatch(
      /if \(AppState\.currentState === 'active'\) \{\s+void sessionFollowStorage\(\)\.restoreFollowedSessionCardsFromStorage\(\)/
    );
  });

  it('keeps the notification silent independently of channel importance', () => {
    const build = body(NOTIFICATIONS, 'private fun builder(');
    expect(build).toContain('.setSound(null)');
    expect(build).toContain('.setVibrate(null)');
    expect(build).toContain('.setOnlyAlertOnce(true)');
  });

  it('posts the followed card on the channel the JS side creates silent', () => {
    // The channel id exists in two languages. Reading the Kotlin literal into the
    // JS list is what fails when either side renames the channel.
    const channelId = /private const val CHANNEL_ID = "([^"]+)"/.exec(NOTIFICATIONS)?.[1];
    expect(channelId).toBeDefined();
    expect(SILENT_ANDROID_NOTIFICATION_CHANNEL_IDS).toContain(channelId);
  });
});

describe('a post that does not land leaves the card answering the request it shows', () => {
  const post = body(NOTIFICATIONS, 'fun post(');
  const abandon = body(NOTIFICATIONS, 'private fun abandonPost(');

  it('reads the previous ask before it writes the stored card', () => {
    // A post that does not land leaves the previous card in the shade, so the
    // facts that describe it must be read before this call overwrites them.
    const read = post.indexOf('val previousApprovalKey = approvalKeyOf(previousJson)');
    const write = post.indexOf('putString(KEY_PREFIX + card.sessionId, stored.toString())');
    expect(read, 'post must read the previous ask').toBeGreaterThan(-1);
    expect(write, 'post must write the stored card').toBeGreaterThan(-1);
    expect(read).toBeLessThan(write);
  });

  it('treats a post the system cannot show as one that did not land', () => {
    // `notify` answers nothing, and it discards a post when the app or the card's
    // channel is turned off. Both are read before the post: reading the posted
    // set afterwards would race the system's own enqueue.
    const notify = post.indexOf('manager(context).notify(');
    const check = post.indexOf('if (!canShow(context, CHANNEL_ID)) {');
    expect(notify, 'post must post the card').toBeGreaterThan(-1);
    expect(check, 'post must check the card can be shown').toBeGreaterThan(-1);
    expect(check).toBeLessThan(notify);
    // Bounded to the branch: an unbounded slice would also match the catch's
    // call, so deleting this branch's call would still pass.
    expect(post.slice(check, notify)).toContain(
      'abandonPost(context, card, previousJson, previousApprovalKey)'
    );
    const canShow = body(NOTIFICATIONS, 'private fun canShow(');
    expect(canShow).toContain('manager.areNotificationsEnabled()');
    expect(canShow).toContain('channel.importance != NotificationManager.IMPORTANCE_NONE');
    expect(NOTIFICATIONS, 'nothing may read the posted set to decide this').not.toContain(
      'activeNotifications'
    );
  });

  it('puts the previous stored card back inside the catch a failed post falls into', () => {
    const guard = post.indexOf('} catch (error: Throwable) {');
    const rethrow = post.indexOf('throw error', guard);
    expect(guard, 'post must guard its own post').toBeGreaterThan(-1);
    expect(rethrow, 'the catch must rethrow').toBeGreaterThan(guard);
    // The catch is the second caller: the drop branch above it handles a post
    // the system discarded without throwing.
    const catchBody = post.slice(guard, rethrow);
    expect(catchBody, 'the catch must abandon the post').toContain(
      'abandonPost(context, card, previousJson, previousApprovalKey)'
    );
    expect(abandon).toContain('restoreStored(context, card.sessionId, previousJson)');
    const restoreStored = body(NOTIFICATIONS, 'private fun restoreStored(');
    expect(restoreStored).toContain('editor.putString(KEY_PREFIX + sessionId, previousJson)');
    expect(restoreStored, 'no predecessor leaves nothing stored').toContain(
      'editor.remove(KEY_PREFIX + sessionId)'
    );
    // A failed first post creates no card, so its retirement marker must not
    // outlive it; nothing scans markers without a stored card to find them.
    expect(restoreStored, 'no predecessor leaves no retirement marker').toContain(
      'editor.remove(LEGACY_RETIRED_PREFIX + sessionId)'
    );
  });

  it('drops a newer ask only when it differs from the one the card shows', () => {
    // A re-post of the same ask must leave that ask's record alone: it is the one
    // the card in the shade is serving.
    expect(abandon).toMatch(
      /if \(card\.approvalKey != null && card\.approvalKey != previousApprovalKey\) \{\s+ApprovalGate\.cancel\(context, APPROVE_REQUEST_CODE, card\.sessionId, card\.approvalKey\)/
    );
  });

  it('retires the superseded ask only after the card is posted, and records it first', () => {
    const notify = post.indexOf('manager(context).notify(');
    const sweep = post.indexOf('sweepRetiring(');
    const retire = post.indexOf('retire(context, card.sessionId, previousApprovalKey)');
    expect(notify, 'post must post the card').toBeGreaterThan(-1);
    expect(sweep, 'post must sweep an ask a crash left recorded').toBeGreaterThan(notify);
    expect(retire, 'the superseded ask must be retired').toBeGreaterThan(sweep);
    // The record names the ask before cancelling it, so a crash between the two
    // steps leaves it for the next post or teardown.
    const retireBody = body(NOTIFICATIONS, 'private fun retire(');
    const record = retireBody.indexOf('keys -> keys + approvalKey');
    const cancel = retireBody.indexOf('ApprovalGate.cancel(');
    expect(record, 'retire must record the ask first').toBeGreaterThan(-1);
    expect(cancel).toBeGreaterThan(record);
    expect(retireBody.slice(cancel)).toContain('keys -> keys - approvalKey');
  });

  it('sweeps every recorded ask but the ones a card in the shade answers', () => {
    // A repeat of one request carries the same key, so a recorded ask can be
    // the ask a card still shows. Cancelling it would leave that card's Approve
    // action answering nothing, so both asks are kept: the one this card shows
    // and the one the previous card showed, which survives a failed post.
    expect(post).toMatch(
      /sweepRetiring\(\s+context,\s+card\.sessionId,\s+setOfNotNull\(card\.approvalKey, previousApprovalKey\)\s+\)/
    );
    const sweep = body(NOTIFICATIONS, 'private fun sweepRetiring(');
    expect(sweep).toContain('retiring(context, sessionId) - keep');
    expect(sweep).toContain(
      'updateRetiring(context, sessionId, editor) { keys -> keys - cancelled }'
    );
    // The teardown removes the cards themselves, so it keeps nothing.
    expect(body(NOTIFICATIONS, 'private fun cancelWithEditor(')).toContain(
      'sweepRetiring(context, sessionId, editor = editor)'
    );
  });

  it('keeps the post alive when a stored entry cannot be read', () => {
    const askOf = body(NOTIFICATIONS, 'private fun approvalKeyOf(');
    const attempt = askOf.indexOf('try {');
    const parse = askOf.indexOf('SessionNotificationCard().apply { fillFromJson(JSONObject(it)) }');
    const guard = askOf.indexOf('catch (error: JSONException)');
    expect(attempt, 'the stored entry must be parsed in a guard').toBeGreaterThan(-1);
    expect(parse, 'the stored entry must be parsed').toBeGreaterThan(attempt);
    expect(guard, 'an unreadable entry must be caught').toBeGreaterThan(parse);
    expect(askOf.slice(guard), 'the catch must answer no ask').toMatch(
      /catch \(error: JSONException\) \{[\s\S]*?\bnull\b/
    );
  });

  it('retires an ask a crash left recorded from the teardown too', () => {
    expect(body(NOTIFICATIONS, 'private fun cancelWithEditor(')).toContain(
      'sweepRetiring(context, sessionId, editor = editor)'
    );
    expect(NOTIFICATIONS).toContain('private const val RETIRING_PREFIX = "retiring:"');
  });

  it('arms no quiet moment on the failure path', () => {
    // The surviving card keeps whatever quiet moment it already had.
    const rethrow = post.indexOf('throw error');
    const schedule = post.indexOf('scheduleQuiet(context, card, nowMs)');
    expect(rethrow, 'the catch must rethrow').toBeGreaterThan(-1);
    expect(schedule, 'post must arm the quiet moment').toBeGreaterThan(rethrow);
  });
});

describe('the shared card helpers', () => {
  const GATE = kotlin('PromotionGate.kt');
  const STYLE = kotlin('CardStyle.kt');
  const BUILDERS = kotlin('CardBuilders.kt');

  it('asks the promotion question in the gate alone, never in either card', () => {
    // A capability tested twice can promote one card and fall back on the other.
    expect(GATE).toContain('canPostPromotedNotifications()');
    expect(MODULE).not.toContain('canPostPromotedNotifications');
    expect(NOTIFICATIONS).not.toContain('canPostPromotedNotifications');
  });

  it('requests promotion through the documented extra, never the unsettable flag', () => {
    // The platform clears FLAG_PROMOTED_ONGOING from every post, so setting it
    // promotes nothing; one request form keeps both cards promotable.
    expect(MODULE + NOTIFICATIONS).not.toContain('FLAG_PROMOTED_ONGOING');
    expect(GATE).toContain('putBoolean(EXTRA_REQUEST_PROMOTED_ONGOING, true)');
  });

  it('looks the drawable name up once, so a rename has one place to land', () => {
    // A second copy of the drawable name silently posts a card with no icon.
    expect(STYLE).toContain('getIdentifier(ICON, "drawable"');
    expect(MODULE + NOTIFICATIONS).not.toContain('getIdentifier(');
  });

  it('spells the day-primary hex once and reports a refused card write', () => {
    // A copied hex drifts from global.css, and a dropped commit loses the card.
    expect((MODULE + NOTIFICATIONS + STYLE).match(/#4F5A10/g)).toHaveLength(1);
    expect(body(NOTIFICATIONS, 'fun post(')).toContain('commitOrReport(');
    expect(body(NOTIFICATIONS, 'fun cancel(')).toContain('commitOrReport(');
  });

  it('builds both cards through one builder fork and one action record', () => {
    // A second copy of the fork can correct the legacy branch on one card only.
    expect(BUILDERS).toContain('Notification.Builder(context, channelId)');
    expect(BUILDERS).toContain('Notification.Action.Builder(');
    expect(BUILDERS).toContain('Build.VERSION.SDK_INT >= 26');
    expect(MODULE + NOTIFICATIONS).not.toContain('Notification.Builder(');
    expect(MODULE + NOTIFICATIONS).not.toContain('Notification.Action.Builder(');
  });
});

describe('the quiet moment of a Working card', () => {
  it('posts the card as it shows now, then arms or disarms its quiet alarm', () => {
    const post = body(NOTIFICATIONS, 'fun post(');
    expect(post).toContain('val shown = card.shownAt(nowMs)');
    expect(post).toContain('builder(context, shown)');
    expect(post.indexOf('scheduleQuiet(context, card, nowMs)')).toBeGreaterThan(
      post.indexOf('.notify(')
    );
    const schedule = body(NOTIFICATIONS, 'private fun scheduleQuiet(');
    expect(
      schedule.indexOf('alarmManager.cancel(operation)'),
      'scheduleQuiet must cancel before it arms'
    ).toBeGreaterThan(-1);
    expect(schedule.indexOf('alarmWhileIdle('), 'scheduleQuiet must arm').toBeGreaterThan(-1);
    expect(schedule.indexOf('alarmManager.cancel(operation)')).toBeLessThan(
      schedule.indexOf('alarmWhileIdle(')
    );
  });

  it('reads the clock once per post, so the drawn card and the quiet alarm agree', () => {
    const post = body(NOTIFICATIONS, 'fun post(');
    expect(post.match(/System\.currentTimeMillis\(\)/g)).toHaveLength(1);
    expect(post).toContain('val nowMs = System.currentTimeMillis()');
    const schedule = body(NOTIFICATIONS, 'private fun scheduleQuiet(');
    expect(schedule).toContain('nowMs: Long');
    expect(schedule).not.toContain('System.currentTimeMillis()');
    expect(schedule).toContain('if (quietAt <= nowMs');
  });

  it('swaps to the quiet text and the last-activity timer once the window passed', () => {
    const shown = body(NOTIFICATIONS, 'fun shownAt(');
    expect(shown).toContain('nowMs < quietAtMs.toLong()');
    expect(shown).toContain('shown.text = quiet');
    expect(shown).toContain('shown.whenMs = quietWhenMs');
  });

  it('re-posts only the stored card that armed the alarm', () => {
    const quiet = body(NOTIFICATIONS, 'fun postQuiet(');
    expect(quiet).toContain('?: return');
    expect(quiet).toContain('json.has(FINISHED_UNTIL)');
    expect(quiet).toContain('card.quietAtMs.toLong() != quietAtMs');
    expect(quiet).toContain('post(context, card, 0, force = true)');
    expect(body(NOTIFICATIONS, 'private fun cancelWithEditor(')).toContain(
      'quietIntent(context, sessionId, 0)'
    );
  });

  it('routes the quiet alarm to the re-post, with no JS', () => {
    const receive = body(RECEIVER, 'override fun onReceive(');
    const quiet = receive.slice(receive.indexOf('if (action == ACTION_QUIET)'));
    expect(quiet).toMatch(
      /SessionNotifications\.postQuiet\(context, sessionId, intent\.getLongExtra\(EXTRA_QUIET_AT, 0\)\)/
    );
    expect(quiet.slice(0, quiet.indexOf('return'))).not.toContain('enqueueHeadless');
    expect(body(NOTIFICATIONS, 'private fun quietIntent(')).toContain(
      '.setAction(ActiveAgentsActionReceiver.ACTION_QUIET)'
    );
  });

  it('draws the expanded-only line in the big-text style alone, never in the header', () => {
    const build = body(NOTIFICATIONS, 'private fun builder(');
    const anchor = build.indexOf('PromotionGate.request(context, builder, card.compactText)');
    // indexOf answers -1 for a missing anchor, and slice(-1) would start at the
    // end and pass on an empty fallback, so the anchor must be found first.
    expect(anchor, 'the promotion gate call is missing').toBeGreaterThan(-1);
    const fallback = build.slice(build.indexOf('} else {', anchor));
    expect(fallback).toContain('card.expandedText?.let');
    expect(fallback).toContain('Notification.BigTextStyle().bigText(');
    expect(build.match(/expandedText/g)).toHaveLength(1);
    expect(build).toContain('.setSubText(card.subText)');
  });

  it('hides the relative system time on every card that does not count up', () => {
    const build = body(NOTIFICATIONS, 'private fun builder(');
    expect(build).toContain('builder.setWhen(0).setShowWhen(false)');
    expect(build.match(/setWhen\(card\.whenMs\.toLong\(\)\)/g)).toHaveLength(1);
    expect(NOTIFICATIONS).not.toContain('@Field var showWhen');
  });
});

describe('ActiveAgentsActionReceiver', () => {
  const receive = body(RECEIVER, 'override fun onReceive(');
  const dismiss = receive.slice(receive.indexOf('if (action == ACTION_DISMISS)'));
  const quiet = receive.slice(receive.indexOf('if (action == ACTION_QUIET)'));

  it('routes a dismissal to the headless unfollow, after dropping the stored card', () => {
    const cancel = dismiss.indexOf('SessionNotifications.cancel(context, sessionId)');
    const enqueue = dismiss.indexOf('enqueueDismiss(');
    expect(cancel, 'the stored card must be dropped').toBeGreaterThan(-1);
    expect(enqueue, 'the dismissal must reach headless JS').toBeGreaterThan(cancel);
    expect(dismiss.slice(enqueue)).toMatch(/enqueueDismiss\(context, sessionId\)/);
  });

  it('keeps the card writes off the broadcast thread', () => {
    // The receiver's own contract is that it only enqueues: the prefs fsync,
    // the notify and the alarm calls belong to the process's durable queue.
    for (const [branch, call] of [
      [quiet, 'SessionNotifications.postQuiet('],
      [dismiss, 'SessionNotifications.cancel('],
    ] as const) {
      const queued = branch.indexOf('enqueueDurableWrite {');
      expect(queued, `${call} must be queued`).toBeGreaterThan(-1);
      expect(branch.indexOf(call), `${call} must run inside the queued body`).toBeGreaterThan(
        queued
      );
    }
  });

  it('gives each dismissed session its own work, so a clear-all unfollows all of them', () => {
    expect(RECEIVER).toContain('private const val DISMISS_WORK_PREFIX = "active-agents-dismiss:"');
    expect(body(RECEIVER, 'private fun enqueueDismiss(')).toContain(
      'enqueueUniqueWork("$DISMISS_WORK_PREFIX$sessionId", ExistingWorkPolicy.KEEP, request)'
    );
  });

  it('starts the worker that runs the registered headless task', () => {
    const enqueue = body(RECEIVER, 'private fun enqueueDismiss(');
    expect(enqueue).toContain('OneTimeWorkRequest.Builder(ActiveAgentsApproveWorker::class.java)');
    expect(enqueue).toContain('.putString(ActiveAgentsApproveWorker.KEY_ACTION, ACTION_DISMISS)');
    expect(enqueue).toContain('.putString(ActiveAgentsApproveWorker.KEY_SESSION_ID, sessionId)');
    expect(WORKER).toContain('Arguments.makeNativeMap(inputData.keyValueMap)');
    expect(WORKER).toContain('const val KEY_ACTION = "action"');
    expect(WORKER).toContain('const val KEY_SESSION_ID = "session_id"');
  });

  it('names the dismissal action the JS task reads', () => {
    const kotlinAction = /const val ACTION_DISMISS = "([^"]+)"/.exec(RECEIVER)?.[1];
    const jsAction = /export const SESSION_DISMISS_ACTION = '([^']+)'/.exec(APPROVE_TASK)?.[1];
    expect(kotlinAction).toBeDefined();
    expect(jsAction).toBe(kotlinAction);
  });
});

describe('the Approve presence gate', () => {
  const GATE = kotlin('ApprovalGate.kt');
  const BUILDERS = kotlin('CardBuilders.kt');
  const ACTIVITY = kotlin('ActiveAgentsApprovalActivity.kt');
  const MANIFEST = readFileSync(join(KOTLIN_DIR, '../../../../AndroidManifest.xml'), 'utf8');

  it('sends every Approve action through the gate activity', () => {
    expect(MODULE).not.toContain('PendingIntent.getBroadcast');
    expect(MODULE).toContain(
      'ApprovalGate.pendingIntent(context, APPROVE_REQUEST_CODE, sessionId, null, permissionId)'
    );
    expect(NOTIFICATIONS).toContain('ApprovalGate.pendingIntent(');
    expect(GATE).toContain('PendingIntent.getActivity(');
    expect(MANIFEST).toContain('com.kilocode.activeagentsliveupdate.ActiveAgentsApprovalActivity');
    expect(MANIFEST).toMatch(/ActiveAgentsApprovalActivity"[\s\S]*?android:exported="false"/);
  });

  it('marks the action with the platform authentication requirement where it exists', () => {
    expect(GATE).toContain(
      'CardBuilders.action(context, icon, label, pendingIntent, authenticationRequired = true)'
    );
    expect(BUILDERS).toMatch(
      /if \(authenticationRequired && Build\.VERSION\.SDK_INT >= 31\) \{\s+setAuthenticationRequired\(true\)/
    );
    expect(MODULE).toContain('approvePendingIntent(approveSessionId, approvePermissionId)');
    expect(NOTIFICATIONS).toContain(
      'ApprovalGate.action(context, icon, label, approveIntent(context, card))'
    );
  });

  it('binds the aggregate Approve action to the session and permission it shows', () => {
    const post = body(MODULE, 'private fun post(');
    const label = post.indexOf('card.approveLabel');
    const session = post.indexOf('card.approveSessionId');
    const permission = post.indexOf('card.approvePermissionId');
    expect(label, 'the card reads its Approve label').toBeGreaterThan(-1);
    expect(session, 'the card reads the bound session id').toBeGreaterThan(-1);
    expect(permission, 'the card reads the bound permission id').toBeGreaterThan(-1);
    // Approve is offered only when all three binding fields are present, and
    // the pending intent names both identifiers instead of an unbound tap.
    expect(post).toContain(
      'approveLabel != null && approveSessionId != null && approvePermissionId != null'
    );
    expect(post).toContain('approvePendingIntent(approveSessionId, approvePermissionId)');
    // A failed post drops only the newly created record, while a superseded
    // record is retired after notify lands.
    const notify = post.indexOf('notificationManager.notify(');
    const catchGuard = post.indexOf('if (offersApprove &&');
    const cancelNew = post.indexOf('ApprovalGate.cancel(', catchGuard);
    expect(catchGuard).toBeGreaterThan(-1);
    expect(cancelNew).toBeGreaterThan(catchGuard);
    const cancelPrevious = post.indexOf('previousApproveSessionId', post.indexOf('commitOpenUrl('));
    expect(notify).toBeGreaterThan(-1);
    expect(cancelPrevious).toBeGreaterThan(notify);
    // Dismiss retires both the stored binding and the legacy unbound record.
    const dismiss = body(MODULE, 'private fun dismiss(');
    expect(dismiss).toContain('APPROVE_SESSION_ID');
    expect(dismiss).toContain('APPROVE_PERMISSION_ID');
    expect(dismiss).toContain(
      'ApprovalGate.cancel(context, APPROVE_REQUEST_CODE, null, null, null)'
    );
  });

  it('runs the approval after the keyguard is dismissed, on every API', () => {
    const create = body(ACTIVITY, 'override fun onCreate(');
    expect(create).toContain('if (!ApprovalGate.isDeviceLocked(this))');
    expect(create).toContain('keyguard().requestDismissKeyguard(');
    expect(create).toMatch(/if \(Build\.VERSION\.SDK_INT < 26\) \{\s+finish\(\)/);
    expect(ACTIVITY).toContain('override fun onDismissSucceeded() = approveAndFinish()');
    expect(ACTIVITY).toContain('override fun onDismissCancelled() = finish()');
    expect(ACTIVITY).toContain('override fun onDismissError() = finish()');
  });

  it("routes an older card's action through the same unlocked-device check", () => {
    const receive = body(RECEIVER, 'override fun onReceive(');
    expect(receive).toContain('if (ApprovalGate.isDeviceLocked(context))');
    expect(receive.slice(receive.indexOf('ApprovalGate.isDeviceLocked'))).toContain(
      'ApprovalGate.enqueue(context, intent)'
    );
  });

  it('names each ask its own work, so a different approval is not dropped', () => {
    const enqueue = body(GATE, 'fun enqueue(');
    expect(enqueue).toContain('workName(sessionId, approvalKey, permissionId)');
    expect(enqueue).toContain(
      '.putString(ActiveAgentsApproveWorker.KEY_PERMISSION_ID, permissionId)'
    );
    expect(enqueue).not.toContain('ActiveAgentsApproveWorker.UNIQUE_WORK_NAME');

    const name = body(GATE, 'private fun workName(');
    // A session card names the ask it answers; the aggregate card names the
    // session and permission pair, with its own prefix so the two never collide.
    expect(name).toContain('if (sessionId != null && permissionId != null) {');
    expect(name).toContain('AGGREGATE_APPROVE_WORK_PREFIX');
    expect(name).toMatch(/\$\{sessionId\.length\}:\$sessionId\$permissionId/);
    expect(name).toContain('if (sessionId == null || approvalKey == null) {');
    expect(name).toContain('return ActiveAgentsApproveWorker.UNIQUE_WORK_NAME');
    expect(name).toContain('APPROVE_WORK_PREFIX');
    expect(name).toMatch(/\$\{sessionId\.length\}:\$sessionId\$approvalKey/);
    expect(GATE).toContain('private const val APPROVE_WORK_PREFIX = "active-agents-approve:"');
    expect(GATE).toContain(
      'private const val AGGREGATE_APPROVE_WORK_PREFIX = "active-agents-approve-permission:"'
    );
  });

  it('routes the aggregate intent through the session and permission extras', () => {
    const intent = body(GATE, 'fun intent(');
    expect(intent).toContain(
      'SessionNotificationIdentity.aggregateAskData(sessionId, permissionId)'
    );
    expect(intent).toContain(
      'intent.putExtra(ActiveAgentsApproveWorker.KEY_PERMISSION_ID, permissionId)'
    );
    expect(intent).toContain('ActiveAgentsApproveWorker.KEY_APPROVAL_KEY, approvalKey');
  });
});

describe('ActiveAgentsDeadlineReceiver', () => {
  const DEADLINE = kotlin('ActiveAgentsDeadlineReceiver.kt');

  it('reports a refused commit and keeps the process alive', () => {
    // Both commits run on a broadcast and on the JS bridge; neither has an
    // error surface, and a throw on the broadcast thread ends the process.
    expect(DEADLINE).not.toContain('check(');
    expect(DEADLINE).toContain(
      'Log.e(ACTIVE_AGENTS_TAG, "Cannot persist the active agents deadline")'
    );
    expect(DEADLINE).toContain(
      'Log.e(ACTIVE_AGENTS_TAG, "Cannot consume the active agents deadline")'
    );
    expect(body(DEADLINE, 'private fun replace(')).toMatch(
      /if \(!editor\.commit\(\)\) \{\s+Log\.e\([\s\S]*?\n\s+return false\n\s+\}/
    );
    const replace = body(DEADLINE, 'private fun replace(');
    expect(replace).toContain('val previousValues = preferences.all');
    expect(replace).toContain('restorePreviousValues(preferences, previousValues, touchedKeys)');
    expect(DEADLINE).toContain('private fun restorePreviousValues(');
    expect(DEADLINE).toContain('for (key in keys)');
    expect(DEADLINE).toContain('null -> restore.remove(key)');
    expect(DEADLINE).toContain('restore.putString(key, value)');
    expect(DEADLINE).toContain('restore.putBoolean(key, value)');
    expect(DEADLINE).toContain('restore.apply()');
    expect(body(DEADLINE, 'private fun replace(')).toMatch(
      /redrawTimes: List<Long>\? = null\s*\)\s*:\s*Boolean\s*\{/
    );
    expect(body(DEADLINE, 'fun setWidgetSnapshot(')).toMatch(/\)\s*:\s*Boolean\s*\{/);
    expect(body(DEADLINE, 'fun setWidgetSnapshot(')).toContain('replace(context, WIDGET');
    expect(body(DEADLINE, 'private fun expire(')).toMatch(
      /if \(!preferences\.edit\(\)[\s\S]*?commit\(\)\s*\)\s*\{\s+Log\.e\([\s\S]*?\n\s+return\n\s+\}/
    );
  });

  it('runs both broadcast branches on the durable queue', () => {
    const receive = body(DEADLINE, 'override fun onReceive(');
    expect(receive).toMatch(/enqueueDurableWrite \{ restoreWidgetDeadline\(context\) \}/);
    expect(receive).toMatch(/enqueueDurableWrite \{ expire\(context, intent\) \}/);
  });

  it('stores the deadline before it arms the alarm', () => {
    const replace = body(DEADLINE, 'private fun replace(');
    const arm = body(DEADLINE, 'private fun armAlarm(');
    expect(replace.indexOf('if (!editor.commit())')).toBeLessThan(replace.indexOf('armAlarm('));
    expect(arm).toContain('as AlarmManager');
    expect(arm).toContain('if (deadline <= System.currentTimeMillis())');
  });

  it('schedules local widget redraws for the snapshot boundaries without a periodic tick', () => {
    const write = body(DEADLINE, 'fun setWidgetSnapshot(');
    const replace = body(DEADLINE, 'private fun replace(');
    const redraw = body(DEADLINE, 'private fun redraw(');
    expect(write).toContain('): Boolean {');
    expect(replace).toContain('): Boolean {');
    expect(replace).toContain('return false');
    expect(replace).toContain('return true');
    expect(DEADLINE).toContain('private const val WIDGET_REDRAW = "widget-redraw"');
    expect(write).toContain('parseTimes(redrawTimesJson)');
    expect(replace).toContain('putString(REDRAW_TIMES, JSONArray(scheduledRedraws).toString())');
    expect(replace).toContain('armAlarm(context, WIDGET_REDRAW, redrawDeadline, redrawGeneration)');
    expect(redraw).toContain('deadline != intent.getLongExtra(DEADLINE, 0)');
    expect(redraw).toContain('generation != intent.getStringExtra(GENERATION)');
    expect(replace).toContain('it > now');
    expect(replace).not.toContain('it < deadline');
    expect(replace).toContain('elapsedRedraw');
    expect(redraw).toContain('armAlarm(context, WIDGET_REDRAW, next, nextGeneration)');
    expect(redraw).toContain('triggerWidgetRedraw(context)');
    expect(DEADLINE).toContain('context.sendBroadcast(');
    expect(DEADLINE).toContain('Intent(AppWidgetManager.ACTION_APPWIDGET_UPDATE)');
  });

  it('keeps pending redraws when the widget expires and restores them after boot', () => {
    const expire = body(DEADLINE, 'private fun expire(');
    const restore = body(DEADLINE, 'private fun restoreWidgetDeadline(');
    expect(expire).not.toContain('remove(WIDGET_REDRAW)');
    expect(expire).not.toContain('cancelAlarm(context, WIDGET_REDRAW)');
    expect(restore).toContain('preferences.getLong(WIDGET_REDRAW, 0)');
    expect(restore).toContain('redraw(context, Intent(WIDGET_REDRAW)');
    expect(restore).not.toContain('if (deadline <= 0) return');
    expect(restore.indexOf('preferences.getLong(WIDGET_REDRAW, 0)')).toBeGreaterThan(
      restore.indexOf('if (deadline > 0)')
    );
  });

  it('reuses the alarm and generation for snapshot-only updates with the same deadline', () => {
    const replace = body(DEADLINE, 'private fun replace(');
    const guard = replace.indexOf('val reuseAlarm =');
    expect(guard).toBeGreaterThan(-1);
    expect(replace.slice(guard, replace.indexOf('val generation ='))).toMatch(
      /snapshot != null && storedGeneration != null && storedArmed &&\s+storedDeadline == deadline &&\s+\(deadline == 0L \|\| \(armedGenerations\[action\] == storedGeneration && deadline > now\)\)/
    );
    expect(replace).toContain(
      'val generation = if (reuseAlarm) storedGeneration!! else UUID.randomUUID().toString()'
    );
    expect(replace).toMatch(/if \(!reuseAlarm\) \{\s+editor\.putLong\(action, deadline\)/);
    expect(replace).toMatch(/if \(snapshot != null\) editor\.putString\(SNAPSHOT, snapshot\)/);
    expect(replace).toMatch(/if \(!reuseAlarm\) \{\s+val armed = armAlarm\(/);
    expect(replace).toContain('if (snapshot != null)');
    expect(replace.indexOf('if (!reuseAlarm)')).toBeLessThan(
      replace.indexOf('armAlarm(context, action, deadline, generation)')
    );
  });

  it('only reuses the alarm after arming completed, so a failed or interrupted arm re-arms', () => {
    const replace = body(DEADLINE, 'private fun replace(');
    const arm = body(DEADLINE, 'private fun armAlarm(');
    expect(replace).toContain('val storedArmed = preferences.getBoolean("$action-$ARMED", false)');
    expect(replace).toContain('.putBoolean("$action-$ARMED", false)');
    expect(arm).toContain('alarmWhileIdle(alarms, deadline, operation)');
    expect(arm.indexOf('alarmWhileIdle(alarms, deadline, operation)')).toBeGreaterThan(
      arm.indexOf('PendingIntent.getBroadcast(')
    );
    const armDone = replace.indexOf('val armed = armAlarm(context, action, deadline, generation)');
    const markArmed = replace.indexOf('putBoolean("$action-$ARMED", true)');
    expect(armDone).toBeGreaterThan(replace.indexOf('if (!editor.commit())'));
    expect(markArmed).toBeGreaterThan(armDone);
    expect(body(DEADLINE, 'private fun expire(')).toContain('.remove("$action-$ARMED")');
  });

  it('only reuses an alarm this process armed after the last OS reset', () => {
    // Persisted ARMED survives force-stop while the OS cancels the alarm, so
    // the reuse guard must also check the process-local armed generation.
    const replace = body(DEADLINE, 'private fun replace(');
    const guard = replace.slice(
      replace.indexOf('val reuseAlarm ='),
      replace.indexOf('val generation =')
    );
    expect(guard).toContain(
      '(deadline == 0L || (armedGenerations[action] == storedGeneration && deadline > now))'
    );
    const arm = body(DEADLINE, 'private fun armAlarm(');
    expect(arm).toContain('armedGenerations[action] = generation');
    expect(arm).toContain('armedGenerations.remove(action)');
    expect(body(DEADLINE, 'private fun expire(')).toContain('armedGenerations.remove(action)');
    expect(DEADLINE).toContain('private val armedGenerations = mutableMapOf<String, String>()');
  });

  it('reuses zero-deadline snapshot updates without an in-memory armed alarm', () => {
    // A zero deadline never arms an alarm, so armedGenerations has no entry for
    // it. Privacy and signed-out snapshot updates still reuse the persisted
    // generation instead of minting a UUID and repeating the full alarm path.
    const replace = body(DEADLINE, 'private fun replace(');
    const guard = replace.slice(
      replace.indexOf('val reuseAlarm ='),
      replace.indexOf('val generation =')
    );
    expect(guard).toContain('deadline == 0L || (armedGenerations[action] == storedGeneration');
    expect(guard).toContain('storedDeadline == deadline');
    expect(guard).toContain('storedArmed');
  });

  it('restores the stored notification deadline after process start', () => {
    const restore = body(DEADLINE, 'private fun restoreNotificationDeadline(');
    expect(restore).toContain('preferences.getLong(NOTIFICATION, 0)');
    expect(restore).toContain('replace(context, NOTIFICATION, deadline)');
    expect(restore).toContain('expire(context, Intent(NOTIFICATION)');
  });

  it('heals alarms cancelled by force-stop when the app process starts', () => {
    const restoreOnStart = body(DEADLINE, 'fun restoreDeadlinesAfterProcessStart(');
    expect(restoreOnStart).toContain('.putBoolean("$WIDGET-$ARMED", false)');
    expect(restoreOnStart).toContain('.putBoolean("$NOTIFICATION-$ARMED", false)');
    expect(restoreOnStart).toContain('restoreWidgetDeadline(context)');
    expect(restoreOnStart).toContain('restoreNotificationDeadline(context)');
    expect(DEADLINE).toContain('private fun restoreNotificationDeadline(');
    const create = body(MODULE, 'OnCreate {');
    expect(create).toContain('restoreDeadlinesAfterProcessStart(context)');
    expect(create).toContain('DurableWrites.durable');
  });

  it('bypasses the reuse guard for snapshot-less callers so boot restore re-arms', () => {
    const replace = body(DEADLINE, 'private fun replace(');
    expect(replace).toContain('snapshot: String? = null');
    expect(replace).toContain('snapshot != null && storedGeneration != null');
    const restore = body(DEADLINE, 'private fun restoreWidgetDeadline(');
    expect(restore).toContain('replace(context, WIDGET, deadline)');
    expect(DEADLINE).toContain('replace(context, NOTIFICATION, deadline)');
  });
});
