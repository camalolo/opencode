import { describe, expect, test } from "bun:test"
import { decodeDataUrl, decodeDataUrlBytes } from "../../src/util/data-url"

describe("decodeDataUrl", () => {
  test("decodes base64 data URLs", () => {
    const body = '{\n  "ok": true\n}\n'
    const url = `data:text/plain;base64,${Buffer.from(body).toString("base64")}`
    expect(decodeDataUrl(url)).toBe(body)
  })

  test("decodes plain data URLs", () => {
    expect(decodeDataUrl("data:text/plain,hello%20world")).toBe("hello world")
  })

  test("decodes raw bytes without utf8 conversion", () => {
    const bytes = Uint8Array.of(0x00, 0x01, 0xff, 0xfe)
    const url = `data:application/octet-stream;base64,${Buffer.from(bytes).toString("base64")}`
    expect(Array.from(decodeDataUrlBytes(url))).toEqual(Array.from(bytes))
    expect(decodeDataUrlBytes("data:text/plain")).toEqual(Buffer.alloc(0))
  })
})
