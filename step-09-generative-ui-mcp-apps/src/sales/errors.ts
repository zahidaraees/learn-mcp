// A problem the caller can fix, with a message that is safe to show the model.
//
// The tool layer (tools.ts) turns a ToolInputError into a recoverable tool
// error with exactly this text. Any other error becomes a generic message and
// an error ID: database errors can carry row values in their detail, and those
// must never reach the model or the logs (book lesson 19.10).
export class ToolInputError extends Error {
  override readonly name = "ToolInputError";
}

/**
 * "Not found" for a row the caller asked for by ID or reference.
 *
 * The SAME message whether the row doesn't exist or belongs to another company:
 * row-level security hides other companies' rows, so the query finds nothing in
 * both cases, and this message says nothing more. A different message for
 * "exists, but not yours" would tell an attacker which IDs other companies use.
 */
export function notFound(what: "order" | "customer" | "product", ids: Array<string | number>): ToolInputError {
  const list = ids.map((id) => String(id)).join(", ");
  const plural = ids.length > 1 ? `${what}s` : what;
  const hint =
    what === "order"
      ? "Check the order number, or find it with list_orders."
      : `Check the ID, or find it with list_${what}s.`;
  return new ToolInputError(`No ${plural} ${list} ${ids.length > 1 ? "were" : "was"} found. ${hint}`);
}
