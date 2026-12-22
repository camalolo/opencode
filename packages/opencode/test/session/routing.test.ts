import { describe, expect, test } from "bun:test"
import { SessionRouting } from "@/session/routing"

// Header values from the proxy's contract documentation.
const SERVED_ONLY = '{"served":"zai/glm-5.3-flash","status":200,"attempt":1}'
const REROUTED =
  '{"served":"opencode-go/deepseek-v4.1-flash","status":200,"attempt":2,"dropped":[{"candidate":"zai/glm-5.3-flash","status":429,"reason":"overloaded"}]}'
const REROUTED_WITH_SKIP =
  '{"served":"opencode-go/deepseek-v4.1-flash","status":200,"attempt":1,"dropped":[{"candidate":"zai/glm-5.3-flash","status":429}],"skipped":["zai/glm-5.3-flash (dead until 2026-12-22T18:04:00Z - 429 usage limit)"]}'
const CHAIN_FAILED =
  '{"attempt":2,"dropped":[{"candidate":"zai/glm-5.3-flash","status":429},{"candidate":"opencode-go/deepseek-v4.1-flash","status":503}]}'

describe("SessionRouting.parse", () => {
  test("parses a served-only header", () => {
    expect(SessionRouting.parse(SERVED_ONLY)).toEqual({
      served: "zai/glm-5.3-flash",
      status: 200,
      attempt: 1,
    })
  })

  test("parses a rerouted header with a drop reason", () => {
    expect(SessionRouting.parse(REROUTED)).toEqual({
      served: "opencode-go/deepseek-v4.1-flash",
      status: 200,
      attempt: 2,
      dropped: [{ candidate: "zai/glm-5.3-flash", status: 429, reason: "overloaded" }],
    })
  })

  test("parses a pre-flight skip with attempt 1", () => {
    const routing = SessionRouting.parse(REROUTED_WITH_SKIP)!
    expect(routing.attempt).toBe(1)
    expect(routing.dropped).toEqual([{ candidate: "zai/glm-5.3-flash", status: 429 }])
    expect(routing.skipped).toEqual(["zai/glm-5.3-flash (dead until 2026-12-22T18:04:00Z - 429 usage limit)"])
    expect(SessionRouting.isReroute(routing)).toBe(true)
  })

  test("parses a whole-chain failure without served", () => {
    expect(SessionRouting.parse(CHAIN_FAILED)).toEqual({
      attempt: 2,
      dropped: [
        { candidate: "zai/glm-5.3-flash", status: 429 },
        { candidate: "opencode-go/deepseek-v4.1-flash", status: 503 },
      ],
    })
  })

  test("treats garbage as absent", () => {
    expect(SessionRouting.parse("not json")).toBeUndefined()
    expect(SessionRouting.parse("")).toBeUndefined()
    expect(SessionRouting.parse(undefined)).toBeUndefined()
    expect(SessionRouting.parse("null")).toBeUndefined()
    expect(SessionRouting.parse("42")).toBeUndefined()
    expect(SessionRouting.parse("[]")).toBeUndefined()
    expect(SessionRouting.parse("{}")).toBeUndefined()
  })

  test("drops malformed fields but keeps the valid ones", () => {
    expect(
      SessionRouting.parse(
        '{"served":"","status":"200","attempt":2,"dropped":[{"candidate":"a","status":429},"b",null],"skipped":["x",1]}',
      ),
    ).toEqual({ attempt: 2, dropped: [{ candidate: "a", status: 429 }], skipped: ["x"] })
  })
})

describe("SessionRouting.fromHeaders", () => {
  test("reads the lowercased key", () => {
    expect(SessionRouting.fromHeaders({ "x-routing": SERVED_ONLY })?.served).toBe("zai/glm-5.3-flash")
  })

  test("matches the header name case-insensitively", () => {
    expect(SessionRouting.fromHeaders({ "X-Routing": SERVED_ONLY })?.served).toBe("zai/glm-5.3-flash")
  })

  test("is absent without headers", () => {
    expect(SessionRouting.fromHeaders(undefined)).toBeUndefined()
    expect(SessionRouting.fromHeaders({})).toBeUndefined()
  })
})

describe("SessionRouting.isReroute", () => {
  test("is false for a served-only record", () => {
    expect(SessionRouting.isReroute(SessionRouting.parse(SERVED_ONLY)!)).toBe(false)
  })

  test("is true when candidates dropped or were skipped", () => {
    expect(SessionRouting.isReroute(SessionRouting.parse(REROUTED)!)).toBe(true)
    expect(SessionRouting.isReroute(SessionRouting.parse(CHAIN_FAILED)!)).toBe(true)
  })
})

describe("SessionRouting.merge", () => {
  test("returns the next record without a previous one", () => {
    const next = SessionRouting.parse(REROUTED)!
    expect(SessionRouting.merge(undefined, next)).toBe(next)
  })

  test("takes serving fields from the newest record", () => {
    const merged = SessionRouting.merge(
      { served: "a/one", status: 200, attempt: 1 },
      { served: "b/two", status: 200, attempt: 2, dropped: [{ candidate: "a/one", status: 429 }] },
    )
    expect(merged).toEqual({
      served: "b/two",
      status: 200,
      attempt: 2,
      dropped: [{ candidate: "a/one", status: 429 }],
    })
  })

  test("accumulates dropped and skipped candidates without duplicates", () => {
    const merged = SessionRouting.merge(
      { served: "b/two", status: 200, attempt: 2, dropped: [{ candidate: "a/one", status: 429 }], skipped: ["x/y"] },
      {
        served: "c/three",
        status: 200,
        attempt: 3,
        dropped: [
          { candidate: "a/one", status: 429 },
          { candidate: "b/two", status: 503, reason: "overloaded" },
        ],
        skipped: ["x/y", "z/w"],
      },
    )
    expect(merged.dropped).toEqual([
      { candidate: "a/one", status: 429 },
      { candidate: "b/two", status: 503, reason: "overloaded" },
    ])
    expect(merged.skipped).toEqual(["x/y", "z/w"])
  })

  test("keeps the previous serving fields when the newest record omits them", () => {
    const merged = SessionRouting.merge({ served: "a/one", status: 200, attempt: 1 }, { dropped: [{ candidate: "b" }] })
    expect(merged).toEqual({ served: "a/one", status: 200, attempt: 1, dropped: [{ candidate: "b" }] })
  })
})
