// A database in memory, for a space that isn't in a store (the golden questions build theirs in
// memory), so searching it runs the same index and the same queries as a stored one. It's Node only,
// and loads node:sqlite when called, not when imported, so a runtime without it can still import the
// store and never calls this.
import type { SqlDriver } from "./store";

export function memoryDriver(): SqlDriver {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(":memory:");
  let layout = 0;
  return {
    label: "a space in memory",
    all: (sql, ...params) => db.prepare(sql).all(...params),
    run: (sql, ...params) => Number(db.prepare(sql).run(...params).changes),
    transaction(change) {
      db.exec("BEGIN");
      try {
        const result = change();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    dataVersion: () => 0,
    layout: () => layout,
    setLayout: (version) => {
      layout = version;
    },
    markErasure: () => {},
    finishErasing: () => true,
    backup: () => Promise.reject(new Error("A space in memory has no backups.")),
    integrityCheck: () => ["ok"],
    close: () => db.close(),
  };
}
