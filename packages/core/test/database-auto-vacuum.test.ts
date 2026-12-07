import { describe, expect, test } from "bun:test"
import { Database } from "@opencode-ai/core/database/database"
import { Effect } from "effect"
import { sql } from "drizzle-orm"
import path from "path"
import { tmpdir } from "./fixture/tmpdir"

const open = <A, E>(filename: string, effect: Effect.Effect<A, E, Database.Service>) =>
  effect.pipe(Effect.provide(Database.layerFromPath(filename)), Effect.scoped, Effect.runPromise)

const mode = (db: Database.Interface["db"]) =>
  db.get<{ auto_vacuum: number }>(sql`PRAGMA auto_vacuum`).pipe(Effect.orDie)

describe("database auto-vacuum", () => {
  test("a new database enables incremental auto-vacuum", async () => {
    await using tmp = await tmpdir()
    const result = await open(
      path.join(tmp.path, "fresh.sqlite"),
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        const before = yield* mode(db)
        yield* db.run(sql`CREATE TABLE t(a INTEGER PRIMARY KEY, b BLOB)`).pipe(Effect.orDie)
        yield* db
          .run(sql`INSERT INTO t(a, b) VALUES (1, zeroblob(8000)), (2, zeroblob(8000))`)
          .pipe(Effect.orDie)
        yield* db.run(sql`DELETE FROM t WHERE a = 1`).pipe(Effect.orDie)
        const pages = yield* db
          .get<{ pages: number }>(sql`SELECT page_count AS pages FROM pragma_page_count`)
          .pipe(Effect.orDie)
        yield* db.run("PRAGMA incremental_vacuum(100)").pipe(Effect.orDie)
        const shrunk = yield* db
          .get<{ pages: number }>(sql`SELECT page_count AS pages FROM pragma_page_count`)
          .pipe(Effect.orDie)
        return { before: before?.auto_vacuum, pages, shrunk }
      }),
    )
    expect(result.before).toBe(2)
    expect(result.shrunk?.pages).toBeLessThan(result.pages!.pages)
  })

  test("a legacy database is converted on open and keeps its rows", async () => {
    await using tmp = await tmpdir()
    const filename = path.join(tmp.path, "legacy.sqlite")

    // Build a real (migrated) database, then revert it to the pre-auto-vacuum
    // layout so the open-time conversion has something to convert.
    await open(
      filename,
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        yield* db.run(sql`CREATE TABLE t(a INTEGER PRIMARY KEY, b BLOB)`).pipe(Effect.orDie)
        for (let i = 1; i <= 50; i++)
          yield* db.run(sql`INSERT INTO t(a, b) VALUES (${i}, zeroblob(8000))`).pipe(Effect.orDie)
        yield* db.run(sql`DELETE FROM t WHERE a <= 25`).pipe(Effect.orDie)
      }),
    )

    const sqlite = await import("bun:sqlite")
    const legacy = new sqlite.Database(filename)
    legacy.run("PRAGMA journal_mode = DELETE")
    legacy.run("PRAGMA auto_vacuum = NONE")
    legacy.run("VACUUM")
    legacy.run("PRAGMA journal_mode = WAL")
    const before = legacy.query("PRAGMA auto_vacuum").get() as { auto_vacuum: number } | null
    legacy.close()
    expect(before?.auto_vacuum).toBe(0)

    const result = await open(
      filename,
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        const autoVacuum = yield* mode(db)
        const rows = yield* db.get<{ count: number }>(sql`SELECT count(*) AS count FROM t`).pipe(Effect.orDie)
        const journal = yield* db.get<{ journal_mode: string }>(sql`PRAGMA journal_mode`).pipe(Effect.orDie)
        return { autoVacuum: autoVacuum?.auto_vacuum, rows: rows?.count, journal: journal?.journal_mode }
      }),
    )

    expect(result.autoVacuum).toBe(2)
    expect(result.rows).toBe(25)
    expect(result.journal).toBe("wal")

    const reopened = await open(
      filename,
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        const autoVacuum = yield* mode(db)
        const rows = yield* db.get<{ count: number }>(sql`SELECT count(*) AS count FROM t`).pipe(Effect.orDie)
        return { autoVacuum: autoVacuum?.auto_vacuum, rows: rows?.count }
      }),
    )
    expect(reopened).toEqual({ autoVacuum: 2, rows: 25 })
  })
})
