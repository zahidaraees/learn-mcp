// The only file that touches Workers KV. The tools never call KV directly.
//
// Step 4: notes are per user, inside their company. Every key starts with the
// company and the owner, both taken from the verified token (never from a tool
// argument), and every read, list and delete stays inside that prefix. So
// another user's note is not "forbidden", it is simply not reachable: there is
// no key a caller can name that leaves their own prefix (book lesson 18.12).
//
// Why KV and not a Map in this module: Cloudflare runs many copies (isolates) of
// the Worker and any of them may answer the next call. A note kept in one copy's
// memory is missing in every other copy, and lost when that copy is recycled.
// KV is shared by every copy. It is eventually consistent (a write can take up
// to a minute to reach other locations), which is fine for notes.
//
// Layout:
//   key       org:<orgId>:user:<userId>:note:<id>     (one key per note)
//   value     the full Note as JSON
//   metadata  { title, account, category, createdAt } (so list_notes can build
//             summaries from one KV list call, without reading every note)
import { Note, NoteSummary } from "./schemas";

/** Whose notes these are. Built only from the verified identity. */
export interface NoteOwner {
  orgId: string;
  userId: string;
}

/** org:<orgId>:user:<userId>:note: — every key of this owner starts with it. */
export function ownerPrefix(owner: NoteOwner): string {
  // The IDs come from our own auth server, but a ":" inside one could make two
  // prefixes overlap, so refuse it outright rather than trust it.
  if (!SAFE_ID.test(owner.orgId) || !SAFE_ID.test(owner.userId)) {
    throw new Error("Refusing a company or user ID that isn't a plain identifier.");
  }
  return `org:${owner.orgId}:user:${owner.userId}:note:`;
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

// Larger than any millisecond timestamp we will see (year 2286), so
// MAX_TIME - Date.now() stays positive and fits in 13 digits.
const MAX_TIME = 9_999_999_999_999;

type NoteMetadata = Omit<NoteSummary, "id">;

/** The cursor came from an earlier listing that KV no longer accepts. */
export class InvalidCursorError extends Error {}

/**
 * New IDs use a reversed timestamp, so KV's alphabetical key order lists the
 * newest note first, plus 8 random hex characters so two notes created in the
 * same millisecond never collide.
 */
export function newNoteId(now: number = Date.now()): string {
  const reversed = String(MAX_TIME - now).padStart(13, "0");
  const random = Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(16).padStart(2, "0")).join("");
  return `note_${reversed}_${random}`;
}

const keyFor = (owner: NoteOwner, id: string) => `${ownerPrefix(owner)}${id}`;

export async function putNote(kv: KVNamespace, owner: NoteOwner, note: Note): Promise<void> {
  const metadata: NoteMetadata = {
    title: note.title,
    account: note.account,
    category: note.category,
    createdAt: note.createdAt,
  };
  await kv.put(keyFor(owner, note.id), JSON.stringify(note), { metadata });
}

/** Returns this owner's note, or null if they have no note with this ID (whoever else might). */
export async function getNote(kv: KVNamespace, owner: NoteOwner, id: string): Promise<Note | null> {
  const raw = await kv.get(keyFor(owner, id), "json");
  // Parse what we stored, so a damaged value fails here and not in a tool result.
  return raw === null ? null : Note.parse(raw);
}

export async function listNotes(
  kv: KVNamespace,
  owner: NoteOwner,
  limit: number,
  cursor?: string,
): Promise<{ notes: NoteSummary[]; nextCursor: string | null }> {
  const prefix = ownerPrefix(owner);
  let page: KVNamespaceListResult<NoteMetadata, string>;
  try {
    // KV cursors are tied to the prefix they were issued for, so a cursor from
    // someone else's listing can't page through this owner's prefix into theirs.
    page = await kv.list<NoteMetadata>({ prefix, limit, cursor });
  } catch (error) {
    // KV rejects a cursor it didn't issue or no longer recognises. Any other
    // failure is a storage problem, so let it through to the tool's catch.
    if (cursor !== undefined) throw new InvalidCursorError(String(error));
    throw error;
  }

  const notes: NoteSummary[] = [];
  for (const key of page.keys) {
    const id = key.name.slice(prefix.length);
    if (key.metadata) {
      notes.push(NoteSummary.parse({ id, ...key.metadata }));
    } else {
      // Every note we write has metadata; this only guards against a key written another way.
      const note = await getNote(kv, owner, id);
      if (note) notes.push(NoteSummary.parse(note));
    }
  }
  return { notes, nextCursor: page.list_complete ? null : page.cursor };
}

/** Deletes this owner's note and returns it, or null if they have no note with this ID. */
export async function deleteNote(kv: KVNamespace, owner: NoteOwner, id: string): Promise<Note | null> {
  const note = await getNote(kv, owner, id);
  if (note === null) return null;
  await kv.delete(keyFor(owner, id));
  return note;
}

/**
 * Up to `limit` note IDs that start with `idPrefix`, newest first. Used to
 * autocomplete the {id} in note://{id}. One KV list call, no note reads.
 */
export async function listNoteIds(kv: KVNamespace, owner: NoteOwner, idPrefix: string, limit: number): Promise<string[]> {
  const prefix = ownerPrefix(owner);
  const page = await kv.list({ prefix: `${prefix}${idPrefix}`, limit });
  return page.keys.map((key) => key.name.slice(prefix.length));
}
