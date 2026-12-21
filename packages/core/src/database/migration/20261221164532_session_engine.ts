import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261221164532_session_engine",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`session\` ADD \`engine\` text;`)
      // Rows created before the engine marker existed use whichever message
      // store already holds their messages. Remaining unattended rows were
      // all v2 executions; everything else defaults to v1.
      yield* tx.run(
        `UPDATE \`session\` SET \`engine\` = 'v2' WHERE \`engine\` IS NULL AND id IN (SELECT session_id FROM \`session_message\`);`,
      )
      yield* tx.run(
        `UPDATE \`session\` SET \`engine\` = 'v1' WHERE \`engine\` IS NULL AND id IN (SELECT session_id FROM \`message\`);`,
      )
      yield* tx.run(`UPDATE \`session\` SET \`engine\` = 'v2' WHERE \`engine\` IS NULL AND \`unattended\` = 1;`)
      yield* tx.run(`UPDATE \`session\` SET \`engine\` = 'v1' WHERE \`engine\` IS NULL;`)
    })
  },
} satisfies DatabaseMigration.Migration
