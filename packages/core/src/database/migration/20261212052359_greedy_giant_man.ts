import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261212052359_greedy_giant_man",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`session_file_read\` (
          \`session_id\` text NOT NULL,
          \`path\` text NOT NULL,
          \`time_created\` integer NOT NULL,
          CONSTRAINT \`session_file_read_pk\` PRIMARY KEY(\`session_id\`, \`path\`),
          CONSTRAINT \`fk_session_file_read_session_id_session_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session\`(\`id\`) ON DELETE CASCADE
        );
      `)
    })
  },
} satisfies DatabaseMigration.Migration
