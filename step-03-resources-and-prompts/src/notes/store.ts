// The only file that touches Workers KV. The tools never call KV directly, so
// when the notes become per-user (step 4) only the key names here change.
//
// Why KV and not a Map in this module: Cloudflare runs many copies (isolates) of
// the Worker and any of them may answer the next call. A note kept in one copy's
// memory is missing in every other copy, and lost when that copy is recycled.
// KV is shared by every copy. It is eventually consistent (a write can take up
// to a minute to reach other locations), which is fine for notes.
//
// Layout:
//   key       note:<id>                               (one key per note)
//   value     the full Note as JSON
//   metadata  { title, account, category, createdAt } (so list_notes can build
//             summaries from one KV list call, without reading every note)
import { Note, NoteSummary } from "./schemas";

const KEY_PREFIX = "note:";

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

const keyFor = (id: string) => `${KEY_PREFIX}${id}`;

export async function putNote(kv: KVNamespace, note: Note): Promise<void> {
  const metadata: NoteMetadata = {
    title: note.title,
    account: note.account,
    category: note.category,
    createdAt: note.createdAt,
  };
  await kv.put(keyFor(note.id), JSON.stringify(note), { metadata });
}

/** Returns the note, or null if no note has this ID. */
export async function getNote(kv: KVNamespace, id: string): Promise<Note | null> {
  const raw = await kv.get(keyFor(id), "json");
  // Parse what we stored, so a damaged value fails here and not in a tool result.
  return raw === null ? null : Note.parse(raw);
}

export async function listNotes(
  kv: KVNamespace,
  limit: number,
  cursor?: string,
): Promise<{ notes: NoteSummary[]; nextCursor: string | null }> {
  let page: KVNamespaceListResult<NoteMetadata, string>;
  try {
    page = await kv.list<NoteMetadata>({ prefix: KEY_PREFIX, limit, cursor });
  } catch (error) {
    // KV rejects a cursor it didn't issue or no longer recognises. Any other
    // failure is a storage problem, so let it through to the tool's catch.
    if (cursor !== undefined) throw new InvalidCursorError(String(error));
    throw error;
  }

  const notes: NoteSummary[] = [];
  for (const key of page.keys) {
    const id = key.name.slice(KEY_PREFIX.length);
    if (key.metadata) {
      notes.push(NoteSummary.parse({ id, ...key.metadata }));
    } else {
      // Every note we write has metadata; this only guards against a key written another way.
      const note = await getNote(kv, id);
      if (note) notes.push(NoteSummary.parse(note));
    }
  }
  return { notes, nextCursor: page.list_complete ? null : page.cursor };
}

/** Deletes the note and returns what was deleted, or null if no note has this ID. */
export async function deleteNote(kv: KVNamespace, id: string): Promise<Note | null> {
  const note = await getNote(kv, id);
  if (note === null) return null;
  await kv.delete(keyFor(id));
  return note;
}

/**
 * Up to `limit` note IDs that start with `idPrefix`, newest first. Used to
 * autocomplete the {id} in note://{id}. One KV list call, no note reads.
 */
export async function listNoteIds(kv: KVNamespace, idPrefix: string, limit: number): Promise<string[]> {
  const page = await kv.list({ prefix: `${KEY_PREFIX}${idPrefix}`, limit });
  return page.keys.map((key) => key.name.slice(KEY_PREFIX.length));
}
