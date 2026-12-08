// Seeds a bench session with N user messages (one step-start part each) so
// O(history) paths can be exercised on the throwaway instance. Writes the
// isolated opencode.db directly; the session itself must already exist.
// Usage: bun seed-session.ts <db-file> <session-id> <count>
import { Database } from "bun:sqlite"

const [file, sessionID, countRaw] = process.argv.slice(2)
if (!file || !sessionID || !countRaw) {
  console.error("usage: bun seed-session.ts <db-file> <session-id> <count>")
  process.exit(1)
}

const count = Number(countRaw)
const toolEvery = Number(process.env.SEED_TOOL_EVERY ?? 0)
const toolChars = Number(process.env.SEED_TOOL_CHARS ?? 4000)
const db = new Database(file)
db.run("PRAGMA busy_timeout = 5000")
const message = db.prepare("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)")
const part = db.prepare("INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)")
const now = Date.now()

db.transaction(() => {
  for (let i = 0; i < count; i++) {
    const time = now - (count - i) * 1000
    const suffix = String(i).padStart(6, "0")
    const id = `msg_${sessionID}_seed_${suffix}`
    message.run(
      id,
      sessionID,
      time,
      time,
      JSON.stringify({
        role: "user",
        time: { created: time },
        agent: "bench",
        model: { providerID: "test", modelID: "test-model" },
        tools: {},
        mode: "",
      }),
    )
    // step-start parts are not rendered or sent to the model, but they still
    // make each message hydrate a part row like a real turn does.
    part.run(
      `prt_${sessionID}_seed_${suffix}`,
      id,
      sessionID,
      time,
      time,
      JSON.stringify({ type: "step-start" }),
    )
    // Completed tool parts give prune real output to mark (and to stop at on
    // the next run). Tool parts on user messages are ignored by prompt
    // conversion, so they cannot disturb the bench's stream.
    if (toolEvery > 0 && i % toolEvery === 0) {
      part.run(
        `prt_${sessionID}_seed_${suffix}_tool`,
        id,
        sessionID,
        time,
        time,
        JSON.stringify({
          type: "tool",
          callID: `call_${sessionID}_seed_${suffix}`,
          tool: "bash",
          state: {
            status: "completed",
            input: {},
            output: "x".repeat(toolChars),
            title: "seeded",
            metadata: {},
            time: { start: time, end: time },
          },
        }),
      )
    }
  }
})()

db.close()
console.log(`seeded ${count} messages into ${sessionID}`)
