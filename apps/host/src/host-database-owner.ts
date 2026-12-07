import { existsSync, lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import Database from "better-sqlite3";

const sqliteSuffixes = ["", "-wal", "-shm", "-journal"];

export function assertHostDatabaseFiles(path: string) {
  if (path === ":memory:") return;
  for (const database of [path, `${path}.owner.sqlite`]) {
    for (const suffix of sqliteSuffixes) {
      const stat = lstatSync(database + suffix, { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || stat.nlink !== 1)) {
        throw new Error("Fieldwork SQLite files must be ordinary files with one name");
      }
    }
  }
}

export function acquireHostDatabase(path: string): () => void {
  if (path === ":memory:") return () => {};
  const canonical = existsSync(path)
    ? realpathSync.native(path)
    : join(realpathSync.native(dirname(path)), basename(path));
  // SQLite releases the write lock if the process exits unexpectedly. A separate
  // file keeps the production database available for pairing and online backup.
  const owner = new Database(`${canonical}.owner.sqlite`, { timeout: 0 });
  try {
    owner.exec("BEGIN IMMEDIATE");
  } catch (error) {
    owner.close();
    if (
      error instanceof Database.SqliteError &&
      (error.code === "SQLITE_BUSY" || error.code === "SQLITE_LOCKED")
    ) {
      throw new Error("Another Fieldwork host owns this database", { cause: error });
    }
    throw error;
  }
  return () => owner.close();
}
