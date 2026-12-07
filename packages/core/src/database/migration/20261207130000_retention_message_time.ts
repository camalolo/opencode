import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261207130000_retention_message_time",
  up(tx) {
    return Effect.gen(function* () {
      // message.updated events carry info.time = { created, completed? } and
      // never info.time.updated, so the original expression indexed NULL for
      // every message event and the retention sweep could not prune them (on
      // the main install that left 9 GB of 10 GB of journal rows unprunable).
      // The expression must stay byte-identical to the `eventTime` template
      // in event-retention.ts or the planner will not use the index.
      yield* tx.run(`DROP INDEX IF EXISTS \`event_type_time_idx\`;`)
      yield* tx.run(
        `CREATE INDEX \`event_type_time_idx\` ON \`event\` (\`type\`, coalesce(json_extract(\`data\`, '$.time'), json_extract(\`data\`, '$.info.time.updated'), json_extract(\`data\`, '$.info.time.completed'), json_extract(\`data\`, '$.info.time.created')));`,
      )
    })
  },
} satisfies DatabaseMigration.Migration
