// OpenAI-compatible streaming stub for the temporary test instance.
// Every /v1/chat/completions request streams MOCK_CHUNKS content deltas.
const port = Number(process.argv[2] ?? 4098)
const chunks = Number(process.env.MOCK_CHUNKS ?? 600)
const delay = Number(process.env.MOCK_DELAY_MS ?? 1)

const enc = new TextEncoder()

function line(delta: object, finish?: string, usage?: object) {
  return JSON.stringify({
    id: "chatcmpl-mock",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta, ...(finish ? { finish_reason: finish } : {}) }],
    ...(usage ? { usage } : {}),
  })
}

const server = Bun.serve({
  port,
  hostname: "127.0.0.1",
  idleTimeout: 120,
  async fetch(req) {
    const url = new URL(req.url)
    if (url.pathname.endsWith("/chat/completions")) {
      await req.json().catch(() => ({}))
      const body = new ReadableStream({
        async start(controller) {
          const send = (value: string) => controller.enqueue(enc.encode(`data: ${value}\n\n`))
          send(line({ role: "assistant" }))
          for (let i = 0; i < chunks; i++) {
            send(line({ content: "word " }))
            if (delay) await Bun.sleep(delay)
          }
          send(line({}, "stop", { prompt_tokens: 10, completion_tokens: chunks, total_tokens: 10 + chunks }))
          controller.enqueue(enc.encode("data: [DONE]\n\n"))
          controller.close()
        },
      })
      return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } })
    }
    if (url.pathname.endsWith("/models")) {
      return Response.json({ object: "list", data: [{ id: "test-model", object: "model" }] })
    }
    return new Response("not found", { status: 404 })
  },
})

console.log(`mock llm listening on ${server.url}`)
