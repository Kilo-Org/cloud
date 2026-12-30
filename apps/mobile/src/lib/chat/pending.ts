/* eslint-disable max-lines -- kept-question storage keeps the legacy reader and referenced-image lifecycle together */
import { z } from 'zod';

import { type LocalImage } from '@/lib/agent-attachments/local-image';
import {
  getItem,
  getItems,
  listEntries,
  removeItem,
  removeItemIfValue,
  setItem,
} from '@/lib/persist/encrypted-kv';

import { EFFORTS } from './effort';
import { type ChatTarget, type Displaced, type Question } from './state';
import { type ChatSummary, type ChatSummaryTitle } from './store';
import { derivedChatText } from './title';

/**
 * The question a chat is waiting on an answer to.
 *
 * The SDK writes a question and its answer together or neither, which is what
 * keeps a paid-for question from going back out with every later request. It
 * also means a question whose answer never arrived — the app was killed, the
 * network went, the person pressed stop — is nowhere afterwards.
 *
 * So the app remembers it with the target it was asked of and the images it
 * carries, and the chat screen draws it as the last thing said with a Retry
 * under it. It is written before any move or request and removed when the
 * answer lands, so what is here is always a question with no answer, never one
 * silently rerouted by a failed move.
 *
 * A chat keeps one such question at a time, so a later one takes its place.
 * What it took the place of is remembered too, in the order it was asked, and
 * stays until the chat is deleted: its words may be all the person has left of
 * what they pasted.
 */

const SCOPE = 'chat-asked-target';
const LEGACY_SCOPE = 'chat-asked';
/**
 * The questions a later one took the slot from. A failed question is nowhere in
 * the session store, so what is written here is the only copy of its words.
 */
const KEPT_SCOPE = 'chat-kept-questions';
/**
 * The retained question images, one immutable row per image. They live apart
 * from the kept list so a later change to the list rewrites only its text
 * metadata instead of every base64 payload it carries.
 */
const IMAGE_SCOPE = 'chat-kept-question-images';
/**
 * The first question of a chat, which names it while no answer has been stored.
 * Kept apart from the other two because a question can be asked again after
 * another one took its place, and the chat is still named for what opened it.
 */
const NAME_SCOPE = 'chat-first-question';
const inlineImageSchema = z.object({ media: z.string(), data: z.string() });
const referencedImageSchema = z.object({ ref: z.string(), media: z.string() });
const storedImageSchema = z.union([referencedImageSchema, inlineImageSchema]);
const imagesSchema = z.array(inlineImageSchema).default([]);
const askedSchema = z.object({
  text: z.string(),
  model: z.string(),
  // The kept question this one asks again, when it is a retry of one.
  from: z.union([z.string(), z.number()]).transform(String).nullable().optional(),
  /* How many turns the conversation held when this was asked. An answer to it is
     one of the turns after that count, which is how a question repeated later is
     told from the same words answered earlier. */
  after: z.number().int().nonnegative().optional(),
  // A question remembered before efforts existed asked with the model's default.
  effort: z.enum(EFFORTS).nullable().default(null),
  // A question remembered before images existed carries none.
  images: imagesSchema,
  // A question remembered before failures were kept says nothing about one.
  failureKey: z.string().nullable().default(null),
  // The words a stopped or failed answer had reached; absent for every other question.
  answer: z.string().optional(),
});
const keptEntrySchema = z.object({
  /* An identifier made by this version; an entry written while it was still a
     number of the list keeps its number as its name. */
  id: z.union([z.string(), z.number()]).transform(String),
  text: z.string(),
  model: z.string(),
  effort: z.enum(EFFORTS).nullable().default(null),
  // Referenced entries hold the image's row key; legacy entries carry it inline.
  images: z.array(storedImageSchema).default([]),
  afterTurns: z.number().int().nonnegative(),
  // A question kept before the outcome was recorded failed its answer.
  outcome: z.enum(['failed', 'stopped']).default('failed'),
  /* Why it failed, so its bubble can state the same cause after the slot moved
     on. A question kept before this was written says nothing about one. */
  failureKey: z.string().nullable().default(null),
  // The words its answer had reached when it was stopped or failed.
  answer: z.string().optional(),
});
/** The stored list, before any entry is read: one broken entry is dropped alone. */
const keptRecordsSchema = z.array(z.unknown());

type StoredKeptEntry = z.infer<typeof keptEntrySchema>;

let keptCounter = 0;
let imageCounter = 0;
/**
 * The image refs written for each live image object, so keeping the same image
 * again reuses its immutable row. The weak key bounds this to images the app
 * still holds in memory.
 */
const storedImageRefs = new WeakMap<LocalImage, Map<string, string>>();

function newImageRef(): string {
  imageCounter += 1;
  return `${Date.now().toString(36)}-${imageCounter.toString(36)}`;
}

function imageKey(sessionId: string, ref: string): string {
  return `${encodeURIComponent(sessionId)}:${ref}`;
}

function rememberImageRef(sessionId: string, image: LocalImage, ref: string): void {
  let refs = storedImageRefs.get(image);
  if (refs === undefined) {
    refs = new Map();
    storedImageRefs.set(image, refs);
  }
  refs.set(sessionId, ref);
}

/**
 * An identifier for a kept question, which names its bubble and is what its
 * Retry finds it by. It is taken from the clock and a counter rather than from
 * the list, so a question the written list does not hold yet cannot take one
 * another question already has.
 */
export function newKeptId(): string {
  keptCounter += 1;
  return `${Date.now().toString(36)}-${keptCounter.toString(36)}`;
}

/**
 * A question with no answer: the target and effort it was asked of, its images,
 * and the fixed copy key for why its answer failed.
 *
 * The failure is kept with the question because it outlives the process. The
 * registry holds a live failure until the next send, but a restart drops it
 * while the question stays — and the one failure whose copy carries an action
 * (the credits block and its Add credits control) would go with it.
 */
export type Asked = Question &
  ChatTarget & {
    readonly from?: string | null;
    /** How many stored turns came before it, so its answer is searched after them. */
    readonly after?: number;
    /** Why the last answer ended without one, or null when nothing says why. */
    readonly failureKey: string | null;
    /** The words the answer had reached when it was stopped or failed, if any arrived. */
    readonly answer?: string;
  };

/** A question as it is remembered: no failure is known yet when it is asked. */
export type AskedToRemember = Omit<Asked, 'failureKey'> & {
  readonly failureKey?: string | null;
};

export async function rememberAsked(sessionId: string, asked: AskedToRemember): Promise<void> {
  await setItem(
    SCOPE,
    sessionId,
    JSON.stringify({ ...asked, failureKey: asked.failureKey ?? null })
  );
  await removeItem(LEGACY_SCOPE, sessionId);
}

/**
 * Says why the remembered question failed, so a reopened chat still tells the
 * reader instead of reading as a question the person stopped.
 *
 * A question nobody remembers has nowhere to keep it: the reason is then only
 * on screen for as long as the chat stays open, which is all there was before.
 */
export async function recordAskedFailure(sessionId: string, failureKey: string): Promise<void> {
  const asked = await askedIn(sessionId);
  if (asked === null || asked.failureKey === failureKey) {
    return;
  }
  await rememberAsked(sessionId, { ...asked, failureKey });
}

/**
 * Keeps the words a stopped or failed answer had reached beside the question, so a
 * reopened chat still shows them under it. Like a failure, a question nobody
 * remembers has nowhere to keep them.
 */
export async function recordAskedAnswer(sessionId: string, answer: string): Promise<void> {
  const asked = await askedIn(sessionId);
  if (asked === null || asked.answer === answer) {
    return;
  }
  await rememberAsked(sessionId, { ...asked, answer });
}

export async function forgetAsked(sessionId: string): Promise<void> {
  await removeItem(SCOPE, sessionId);
  await removeItem(LEGACY_SCOPE, sessionId);
}

/**
 * The question a chat is waiting on an answer to, or null when nothing is
 * stored or what is stored cannot be read.
 *
 * A record written by another version, or one whose write was cut short, is
 * answered absent rather than thrown out of: every open of the chat awaits
 * this, and one value nothing can read would otherwise leave the chat
 * unopenable for good.
 */
async function readAskedRecord(sessionId: string, stored: string): Promise<Asked | null> {
  let reason = 'it is not json';
  try {
    const read = askedSchema.safeParse(JSON.parse(stored));
    if (read.success) {
      return read.data;
    }
    reason = 'it is not written as a question';
  } catch {
    // Not JSON at all, which the reason already says.
  }
  /* The question's own words are not in the log, because they are the person's:
     only what is wrong with the record is. It is dropped so the next open reads
     a chat instead of failing on the same value again, and only the record this
     reader owns is removed, since the legacy text is what upgrades the chat. */
  // eslint-disable-next-line no-console -- the record is gone by the time a screen could mention it
  console.warn(`[chat] a stored question could not be read: ${reason}`);
  try {
    /* Compared and deleted in one statement: a read followed by a delete is two
       store calls, and a question written in the gap would be deleted here. */
    await removeItemIfValue(SCOPE, sessionId, stored);
  } catch {
    // A store that refuses the delete is still read as absent.
  }
  return null;
}

export async function askedIn(sessionId: string): Promise<Asked | null> {
  const stored = await getItem(SCOPE, sessionId);
  return stored === null ? null : readAskedRecord(sessionId, stored);
}

function parseKeptStored(kept: string): readonly StoredKeptEntry[] {
  /* One entry this version cannot read must not take the others: the readable
     ones are answered, and the next write replaces the list with what it drew.
     A record nothing can read is the same answer, because a chat that opens
     without one bubble beats a chat that does not open. */
  try {
    const written = keptRecordsSchema.parse(JSON.parse(kept));
    return written.flatMap(entry => {
      const parsed = keptEntrySchema.safeParse(entry);
      return parsed.success ? [parsed.data] : [];
    });
  } catch {
    return [];
  }
}

function referencedRefs(entries: readonly StoredKeptEntry[]): Set<string> {
  const refs = new Set<string>();
  for (const entry of entries) {
    for (const image of entry.images) {
      if ('ref' in image) {
        refs.add(image.ref);
      }
    }
  }
  return refs;
}

/** Writes the questions a later send took the slot from, in the order they were asked. */
async function writeKept(sessionId: string, kept: readonly Displaced[]): Promise<void> {
  const previous = await getItem(KEPT_SCOPE, sessionId);
  const previousRefs =
    previous === null ? new Set<string>() : referencedRefs(parseKeptStored(previous));

  const assigned = new Map<LocalImage, string>();
  const fresh: { key: string; image: LocalImage }[] = [];
  const metadata = kept.map(entry => {
    const images = entry.images.map(image => {
      const alreadyAssigned = assigned.get(image);
      if (alreadyAssigned !== undefined) {
        return { ref: alreadyAssigned, media: image.media };
      }
      const cached = storedImageRefs.get(image)?.get(sessionId);
      /* The row must still be referenced by the committed list: a list that
         dropped it removed the row too. */
      if (cached !== undefined && previousRefs.has(cached)) {
        assigned.set(image, cached);
        return { ref: cached, media: image.media };
      }
      const ref = newImageRef();
      assigned.set(image, ref);
      fresh.push({ key: imageKey(sessionId, ref), image });
      return { ref, media: image.media };
    });
    return { ...entry, images };
  });

  /* The rows go first, so a crash before the list changes leaves only rows no
     entry names yet rather than an entry naming a row that is not there. */
  if (fresh.length > 0) {
    try {
      await Promise.all(
        fresh.map(({ key, image }) =>
          setItem(IMAGE_SCOPE, key, JSON.stringify({ media: image.media, data: image.data }))
        )
      );
    } catch (error) {
      await Promise.allSettled(fresh.map(({ key }) => removeItem(IMAGE_SCOPE, key)));
      throw error;
    }
  }
  try {
    await setItem(KEPT_SCOPE, sessionId, JSON.stringify(metadata));
  } catch (error) {
    await Promise.allSettled(fresh.map(({ key }) => removeItem(IMAGE_SCOPE, key)));
    throw error;
  }
  for (const [image, ref] of assigned) {
    rememberImageRef(sessionId, image, ref);
  }
  /* Rows the committed list no longer names go only after that list landed, so
     a refused write never takes away an image the old list still points at. */
  const keptRefs = new Set(assigned.values());
  const orphanRefs = [...previousRefs].filter(ref => !keptRefs.has(ref));
  if (orphanRefs.length > 0) {
    // An orphan row left behind is picked up when the chat is forgotten.
    await Promise.allSettled(
      orphanRefs.map(ref => removeItem(IMAGE_SCOPE, imageKey(sessionId, ref)))
    );
  }
}

function withInlineImages(entry: StoredKeptEntry, images: readonly LocalImage[]): Displaced {
  return { ...entry, images };
}

export async function keptIn(sessionId: string): Promise<readonly Displaced[]> {
  const kept = await getItem(KEPT_SCOPE, sessionId);
  if (kept === null) {
    return [];
  }
  const entries = parseKeptStored(kept);
  const refs = referencedRefs(entries);
  const keys = [...refs].map(ref => imageKey(sessionId, ref));
  const values = keys.length === 0 ? new Map<string, string>() : await getItems(IMAGE_SCOPE, keys);
  return entries.map(entry => {
    const images = entry.images.flatMap(image => {
      if (!('ref' in image)) {
        return [{ media: image.media, data: image.data }];
      }
      const stored = values.get(imageKey(sessionId, image.ref));
      if (stored === undefined) {
        return [];
      }
      try {
        const parsed = inlineImageSchema.safeParse(JSON.parse(stored));
        if (!parsed.success) {
          return [];
        }
        rememberImageRef(sessionId, parsed.data, image.ref);
        return [parsed.data];
      } catch {
        return [];
      }
    });
    return withInlineImages(entry, images);
  });
}

/**
 * Writes the kept questions as the chat holds them.
 *
 * The list is handed in whole rather than changed in place: the chat's state is
 * what decides which questions are in the transcript, and writing it out means a
 * write that was refused is repaired by the next one instead of leaving a record
 * behind that the chat no longer draws.
 */
export async function replaceKept(sessionId: string, kept: readonly Displaced[]): Promise<void> {
  await writeKept(sessionId, kept);
}

/** Remembers the words a chat is named for, which are the first ones said in it. */
export async function rememberFirstQuestion(sessionId: string, text: string): Promise<void> {
  await setItem(NAME_SCOPE, sessionId, text);
}

export function firstQuestionIn(sessionId: string): Promise<string | null> {
  return getItem(NAME_SCOPE, sessionId);
}

/**
 * Forgets everything a chat's questions left outside its store: the one waiting
 * for an answer, the ones a later send kept, and the words that named it.
 * Deleting a chat and signing out both do this, so one call cannot forget half
 * of it.
 */
export async function forgetQuestions(sessionId: string): Promise<void> {
  const [kept, rows] = await Promise.all([
    getItem(KEPT_SCOPE, sessionId),
    listEntries(IMAGE_SCOPE),
  ]);
  const refs = kept === null ? new Set<string>() : referencedRefs(parseKeptStored(kept));
  /* Rows left behind by a crash between writing them and the metadata, or by a
     metadata list that no longer names them, are found by their session prefix
     instead of only through the list. */
  const prefix = `${encodeURIComponent(sessionId)}:`;
  const keys = new Set<string>([
    ...[...refs].map(ref => imageKey(sessionId, ref)),
    ...rows.map(row => row.k).filter(key => key.startsWith(prefix)),
  ]);
  await Promise.all([
    forgetAsked(sessionId),
    ...[...keys].map(key => removeItem(IMAGE_SCOPE, key)),
    removeItem(KEPT_SCOPE, sessionId),
    removeItem(NAME_SCOPE, sessionId),
  ]);
}

/** Upgrades old text-only questions once, using their stored session's target. */
export async function migrateAsked(sessionId: string, model: string): Promise<void> {
  const text = await getItem(LEGACY_SCOPE, sessionId);
  if (text === null) {
    return;
  }
  await ((await askedIn(sessionId)) === null
    ? rememberAsked(sessionId, { text, model, effort: null, images: [] })
    : removeItem(LEGACY_SCOPE, sessionId));
}

/** Carries the questions across a model switch, which opens a new session. */
export async function moveQuestions(from: string, to: string): Promise<void> {
  const [asked, kept, name] = await Promise.all([
    askedIn(from),
    keptIn(from),
    firstQuestionIn(from),
  ]);
  if (asked !== null) {
    await rememberAsked(to, asked);
  }
  if (kept.length > 0) {
    await writeKept(to, kept);
  }
  if (name !== null) {
    await rememberFirstQuestion(to, name);
  }
  await forgetQuestions(from);
}

/**
 * Answers the stored, kept, or waiting fallback for each untitled session,
 * stage by stage, reading only the keys of the sessions still unresolved.
 */
async function askedTitleFallbacks(sessionIds: readonly string[]): Promise<Map<string, string>> {
  const fallbacks = new Map<string, string>();
  if (sessionIds.length === 0) {
    return fallbacks;
  }
  const names = await getItems(NAME_SCOPE, sessionIds);
  let pending = sessionIds.filter(sessionId => {
    const name = names.get(sessionId);
    if (name === undefined) {
      return true;
    }
    fallbacks.set(sessionId, name);
    return false;
  });
  if (pending.length > 0) {
    const kept = await getItems(KEPT_SCOPE, pending);
    for (const [sessionId, stored] of kept) {
      /* Only the lightweight list is read here; image rows are never loaded to
         name a chat. */
      const text = parseKeptStored(stored)[0]?.text;
      if (text !== undefined) {
        fallbacks.set(sessionId, text);
      }
    }
    pending = pending.filter(sessionId => !fallbacks.has(sessionId));
  }
  if (pending.length > 0) {
    const asked = await getItems(SCOPE, pending);
    const storedAsked = pending.flatMap(sessionId => {
      const stored = asked.get(sessionId);
      return stored === undefined ? [] : [{ sessionId, stored }];
    });
    const parsedAsked = await Promise.all(
      storedAsked.map(async ({ sessionId, stored }) => ({
        sessionId,
        parsed: await readAskedRecord(sessionId, stored),
      }))
    );
    for (const { sessionId, parsed } of parsedAsked) {
      if (parsed !== null) {
        fallbacks.set(sessionId, parsed.text);
      }
    }
  }
  return fallbacks;
}

/**
 * Names each row that has no name yet with the first question it holds. A chat
 * whose only question failed has no stored turn to take a title from, and it
 * read as untitled although the person can see what they asked.
 *
 * The first question is the name, not the latest one: a failure a later send
 * kept, or asked again, still leaves the chat named for what it was opened for,
 * and the row does not rename itself while the person works through the
 * failures. A chat opened before the first question was remembered falls back to
 * the oldest question it still holds.
 *
 * The question stands in for a name, so it is reduced to one short line: the
 * header draws it in one row and reads it out as the rename control's name, and
 * a long question is not a name.
 */
export async function titledByAsked(chats: readonly ChatSummary[]): Promise<ChatSummary[]> {
  const untitledIds = [
    ...new Set(chats.filter(chat => chat.title === '').map(chat => chat.sessionId)),
  ];
  if (untitledIds.length === 0) {
    return [...chats];
  }
  const fallbacks = await askedTitleFallbacks(untitledIds);
  return chats.map(chat => {
    if (chat.title !== '') {
      return chat;
    }
    return { ...chat, title: derivedChatText(fallbacks.get(chat.sessionId) ?? '') };
  });
}

/**
 * Names one chat with the same fallback precedence as the list, reading only
 * that chat's keys and stopping at the first fallback it finds.
 */
export async function titledChat(chat: ChatSummaryTitle): Promise<ChatSummaryTitle> {
  if (chat.title !== '') {
    return chat;
  }
  const fallbacks = await askedTitleFallbacks([chat.sessionId]);
  return { ...chat, title: derivedChatText(fallbacks.get(chat.sessionId) ?? '') };
}
