import { describe, expect, test } from "bun:test"
import { BrowserDaemon } from "../../src/browser/daemon"

describe("daemon tab contract", () => {
  test("parses tab_list responses into typed tabs", () => {
    const tabs = BrowserDaemon.parseTabList({
      lifecycle: { reused: true },
      tabs: [
        { active: false, label: null, tabId: "t1", targetId: "AAA", title: "", type: "page", url: "about:blank" },
        { active: true, label: "docs", tabId: "t2", targetId: "BBB", title: "Docs", type: "page", url: "https://example.com/" },
      ],
    })
    expect(tabs).toEqual([
      { tabId: "t1", url: "about:blank", title: "", active: false, targetId: "AAA", label: null },
      { tabId: "t2", url: "https://example.com/", title: "Docs", active: true, targetId: "BBB", label: "docs" },
    ])
  })

  test("tab_list entries without tabId fail loudly instead of dropping the field", () => {
    // The 0.4.x index protocol shape that broke get_tabs/open_tab on 0.37.1.
    const legacy = { tabs: [{ index: 0, url: "about:blank", title: "", active: true }] }
    expect(() => BrowserDaemon.parseTabList(legacy)).toThrow(/tab_list response violates the tab contract \(missing tabId\)/)
    expect(() => BrowserDaemon.parseTabList({})).toThrow(/missing tabs array/)
    expect(() => BrowserDaemon.parseTabList(null)).toThrow(/missing tabs array/)
    expect(() => BrowserDaemon.parseTabList({ tabs: [null] })).toThrow(/entry is not an object/)
    expect(() => BrowserDaemon.parseTabList({ tabs: [{ tabId: "t1", title: "", active: true }] })).toThrow(/missing url/)
  })

  test("parseTabRef requires the tabId handle on tab_new responses", () => {
    expect(BrowserDaemon.parseTabRef("tab_new", { tabId: "t2", total: 2, lifecycle: {} })).toBe("t2")
    expect(() => BrowserDaemon.parseTabRef("tab_new", { index: 1 })).toThrow(/tab_new response violates the tab contract \(missing tabId\)/)
    expect(() => BrowserDaemon.parseTabRef("tab_new", undefined)).toThrow(/tab_new response violates the tab contract/)
  })
})
