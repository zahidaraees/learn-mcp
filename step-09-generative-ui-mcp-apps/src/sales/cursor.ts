// Opaque cursors for keyset ("seek") pagination.
//
// A page ends at some row; the next page starts strictly after it in the sort
// order. The cursor carries that row's sort key (for example its date and ID)
// so the next query can say WHERE (order_date, order_id) < ($d, $id). Unlike
// OFFSET, this stays fast on page 500 and never skips or repeats a row when new
// orders arrive between pages.
//
// The cursor also carries a short hash of the filters it was made with. Reusing
// a cursor with different filters would silently return a wrong page, so it is
// refused with a message the model can act on.
//
// The cursor holds no company: the company always comes from the token, and
// row-level security applies to every page. A cursor copied from another
// company's session just finds no rows of theirs.
import { createHash } from "node:crypto";
import { ToolInputError } from "./errors";

type Key = string | number;

interface CursorBody {
  v: 1;
  /** Which tool made it, so a list_orders cursor can't be fed to list_products. */
  t: string;
  /** The filters' hash. */
  f: string;
  /** The last row's sort key. */
  k: Key[];
}

/** A stable hash of the filters a page was asked for (undefined values ignored). */
export function filtersHash(filters: Record<string, unknown>): string {
  const stable = Object.keys(filters)
    .filter((key) => filters[key] !== undefined && filters[key] !== null)
    .sort()
    .map((key) => [key, filters[key]]);
  return createHash("sha256").update(JSON.stringify(stable)).digest("base64url").slice(0, 12);
}

export function encodeCursor(tool: string, filters: Record<string, unknown>, key: Key[]): string {
  const body: CursorBody = { v: 1, t: tool, f: filtersHash(filters), k: key };
  return Buffer.from(JSON.stringify(body), "utf8").toString("base64url");
}

const BAD_CURSOR =
  "That cursor isn't valid for this request. Call the tool again without cursor to start from the first page, " +
  "and pass nextCursor back unchanged, with the same filters, to get the next page.";

/** The last row's sort key, or a recoverable error if the cursor is malformed, from another tool or for other filters. */
export function decodeCursor(tool: string, filters: Record<string, unknown>, cursor: string, shape: Array<"string" | "number">): Key[] {
  let body: unknown;
  try {
    body = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new ToolInputError(BAD_CURSOR);
  }
  const b = body as Partial<CursorBody>;
  if (b?.v !== 1 || b.t !== tool || typeof b.f !== "string" || !Array.isArray(b.k) || b.k.length !== shape.length) {
    throw new ToolInputError(BAD_CURSOR);
  }
  if (!b.k.every((value, i) => typeof value === shape[i])) throw new ToolInputError(BAD_CURSOR);
  if (b.f !== filtersHash(filters)) {
    throw new ToolInputError(
      "That cursor was made for different filters. Use the same filters as the call that returned it, " +
        "or call again without cursor to start over with the new filters.",
    );
  }
  return b.k;
}

/** Escapes % _ and \ so a search term matches literally inside ILIKE ... ESCAPE '\'. */
export function likePattern(search: string): string {
  return `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}
