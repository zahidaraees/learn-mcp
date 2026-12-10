// The migration runner's logic, kept apart from the command line so the tests
// can use it too.
//
// The rules (book lesson 19.6):
// - Migrations are numbered SQL files in db/migrations/, applied in order.
// - Each one runs once, inside its own transaction: it either applies fully or not at all.
// - public.schema_migrations records each file that ran, with a checksum of its text.
// - A file that already ran must never change. If its checksum differs, the
//   runner stops and asks you to write a NEW migration instead.
// - An advisory lock makes two runs at once take turns instead of racing.
import { createHash } from "node:crypto";

/** The few pg calls the runner needs, so it works with a Client from Node or the Workers runtime. */
export interface Queryable {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: R[]; rowCount: number | null }>;
}

export interface MigrationFile {
  /** The number at the start of the file name, such as "0004". */
  version: string;
  /** The whole file name, such as "0004_third_normal_form.sql". */
  name: string;
  sql: string;
  checksum: string;
}

export interface AppliedMigration {
  version: string;
  name: string;
  checksum: string;
}

const FILE_NAME = /^(\d{4})_[a-z0-9_]+\.sql$/;

// Any fixed number works, as long as nothing else in the database uses it.
const LOCK_KEY = 5_050_505;

/**
 * A checksum of the SQL text. Line endings are normalized first, because Git
 * on Windows may check files out with CRLF, and that must not look like an edit.
 */
export function checksumOf(sql: string): string {
  return createHash("sha256").update(sql.replace(/\r\n/g, "\n")).digest("hex");
}

/** Turns file names and their text into migrations, sorted by number. Rejects badly named or duplicate files. */
export function toMigrationFiles(files: Array<{ name: string; sql: string }>): MigrationFile[] {
  const seen = new Set<string>();
  return files
    .map(({ name, sql }) => {
      const match = FILE_NAME.exec(name);
      if (!match) throw new Error(`"${name}" is not a migration file name. Use 0001_short_name.sql.`);
      const version = match[1]!;
      if (seen.has(version)) throw new Error(`Two migration files have the number ${version}.`);
      seen.add(version);
      return { version, name, sql, checksum: checksumOf(sql) };
    })
    .sort((a, b) => a.version.localeCompare(b.version));
}

/**
 * Which migrations still need to run, in order. Throws if a file that already
 * ran was changed, or if the database has a migration this project doesn't.
 */
export function pendingMigrations(files: MigrationFile[], applied: AppliedMigration[]): MigrationFile[] {
  const byVersion = new Map(files.map((f) => [f.version, f]));
  for (const done of applied) {
    const file = byVersion.get(done.version);
    if (!file) {
      throw new Error(
        `The database has migration ${done.name}, but db/migrations/ doesn't. ` +
          `Are you pointing at the right database, or did a file get deleted?`,
      );
    }
    if (file.checksum !== done.checksum) {
      throw new Error(
        `${file.name} has changed since it was applied. Never edit an applied migration: ` +
          `undo your edit and add a new numbered migration that makes the change.`,
      );
    }
  }
  const appliedVersions = new Set(applied.map((a) => a.version));
  return files.filter((f) => !appliedVersions.has(f.version));
}

async function ensureLogTable(db: Queryable): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS public.schema_migrations (
      version    text        PRIMARY KEY,
      name       text        NOT NULL,
      checksum   text        NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
}

export async function appliedMigrations(db: Queryable): Promise<AppliedMigration[]> {
  await ensureLogTable(db);
  const { rows } = await db.query<{ version: string; name: string; checksum: string }>(
    "SELECT version, name, checksum FROM public.schema_migrations ORDER BY version",
  );
  return rows;
}

/** Applies every pending migration, each in its own transaction. Returns the names it applied. */
export async function migrate(
  db: Queryable,
  files: MigrationFile[],
  log: (message: string) => void = () => {},
): Promise<string[]> {
  // A session-level lock: the connection must stay the same for the whole run,
  // which is why the CLI uses Neon's direct (not pooled) connection string.
  await db.query("SELECT pg_advisory_lock($1)", [LOCK_KEY]);
  try {
    const pending = pendingMigrations(files, await appliedMigrations(db));
    if (pending.length === 0) log("Nothing to apply: the database is up to date.");
    for (const file of pending) {
      log(`Applying ${file.name} ...`);
      await db.query("BEGIN");
      try {
        await db.query(file.sql);
        await db.query("INSERT INTO public.schema_migrations (version, name, checksum) VALUES ($1, $2, $3)", [
          file.version,
          file.name,
          file.checksum,
        ]);
        await db.query("COMMIT");
      } catch (error) {
        await db.query("ROLLBACK");
        throw new Error(`${file.name} failed and was rolled back: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return pending.map((f) => f.name);
  } finally {
    await db.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]);
  }
}
