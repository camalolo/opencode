import { expect, test, type CDPSession } from "@playwright/test"
import {
  assistantMessage,
  partUpdated,
  setupTimeline,
  textPart,
  userMessage,
  type TimelineMessage,
} from "./fixture"

// Restoring a session is a cold mount: it opens at the end and fills older
// history page by page while every row above the viewport measures for the
// first time. The report is that a swipe up during that window is swallowed
// and the viewport snaps back to the end "irremediably".
test("a swipe up during restore is not dragged back to the end", async ({ page }) => {
  const followingID = "prt_restore_swipe_following"
  const timeline = await setupTimeline(page, {
    messages: [...tallHistory(30), userMessage(), assistantMessage([textPart(followingID, "Restored tail")], { completed: false })],
    viewport: { width: 390, height: 844 },
    cpuRate: 4,
    reducedMotion: true,
    historyPages: { size: 20, delayMs: 1200 },
  })
  const scroller = page.locator(".scroll-view__viewport", { has: page.locator("[data-timeline-row]") })
  const distanceFromEnd = () =>
    scroller.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop)
  await page.locator(".scroll-view__viewport [data-timeline-row]").first().waitFor()

  const devtools = await page.context().newCDPSession(page)
  await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 })
  let streamed = 0
  await swipe(devtools, {
    fromY: 200,
    toY: 620,
    steps: 30,
    onStep: async () => {
      streamed += 1
      await timeline.send(partUpdated(textPart(followingID, `Restored tail ${streamed}. ${"token ".repeat(streamed * 10)}`)))
    },
  })
  await timeline.settle()
  expect(await distanceFromEnd(), "the swipe should carry the viewport away from the end").toBeGreaterThan(60)

  const afterSwipe = await distanceFromEnd()
  await timeline.send(partUpdated(textPart(followingID, `Restored tail grown. ${"token ".repeat(400)}`)))
  await timeline.settle()
  expect(await distanceFromEnd(), "streaming below must not drag the viewport back").toBeGreaterThanOrEqual(
    afterSwipe - 2,
  )
})

test("a slow swipe up during streaming is not pinned to the end", async ({ page }) => {
  const followingID = "prt_restore_slow_following"
  const timeline = await setupTimeline(page, {
    messages: [...tallHistory(30), userMessage(), assistantMessage([textPart(followingID, "Slow tail")], { completed: false })],
    viewport: { width: 390, height: 844 },
    cpuRate: 4,
    reducedMotion: true,
    historyPages: { size: 20, delayMs: 1200 },
  })
  const scroller = page.locator(".scroll-view__viewport", { has: page.locator("[data-timeline-row]") })
  const distanceFromEnd = () =>
    scroller.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop)
  await page.locator(".scroll-view__viewport [data-timeline-row]").first().waitFor()

  const devtools = await page.context().newCDPSession(page)
  await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 })
  await swipe(devtools, {
    fromY: 250,
    toY: 650,
    // A slow finger moves the offset a few pixels per frame; follow must leave
    // on the intent, not on a scroll delta the next resize can erase.
    steps: 100,
    onStep: async () => {
      await timeline.send(partUpdated(textPart(followingID, `Slow tail. ${"token ".repeat(300)}`)))
    },
  })
  await timeline.settle()
  expect(await distanceFromEnd(), "a slow swipe should still leave the end").toBeGreaterThan(30)
})

test("returning to the end re-engages follow", async ({ page }) => {
  const followingID = "prt_restore_return_following"
  const timeline = await setupTimeline(page, {
    messages: [...tallHistory(30), userMessage(), assistantMessage([textPart(followingID, "Return tail")], { completed: false })],
    viewport: { width: 390, height: 844 },
    cpuRate: 4,
    reducedMotion: true,
    historyPages: { size: 20, delayMs: 800 },
  })
  const scroller = page.locator(".scroll-view__viewport", { has: page.locator("[data-timeline-row]") })
  const distanceFromEnd = () =>
    scroller.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop)
  await page.locator(".scroll-view__viewport [data-timeline-row]").first().waitFor()

  const devtools = await page.context().newCDPSession(page)
  await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 })
  await swipe(devtools, { fromY: 250, toY: 650, steps: 20 })
  await timeline.settle()
  expect(await distanceFromEnd()).toBeGreaterThan(60)

  for (let round = 0; round < 4 && (await distanceFromEnd()) > 2; round++) {
    await swipe(devtools, { fromY: 650, toY: 250, steps: 20 })
    await timeline.settle()
  }
  expect(await distanceFromEnd()).toBeLessThanOrEqual(2)

  await timeline.send(partUpdated(textPart(followingID, `Return tail. ${"token ".repeat(400)}`)))
  await timeline.settle()
  expect(await distanceFromEnd(), "growth keeps the viewport at the end again").toBeLessThanOrEqual(2)
})

async function swipe(
  devtools: CDPSession,
  input: { fromY: number; toY: number; steps: number; onStep?: () => Promise<void> },
) {
  const x = 195
  await devtools.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y: input.fromY }] })
  for (let step = 1; step <= input.steps; step++) {
    const y = Math.round(input.fromY + ((input.toY - input.fromY) * step) / input.steps)
    await devtools.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y }] })
    await input.onStep?.()
  }
  await devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
}

// Real restored sessions are dominated by tall rows (tool output, diffs) that
// have never been measured, so the estimate→actual error above the viewport is
// large and every one of them lands while the user scrolls.
function tallHistory(count: number): TimelineMessage[] {
  return Array.from({ length: count }, (_, index) => {
    const prefix = `msg_${String(index).padStart(4, "0")}_tall`
    const userID = `${prefix}_a_user`
    const body = Array.from({ length: 40 }, (_, line) => `Row ${index} line ${line} ${"filler ".repeat(8)}`).join("\n\n")
    return [
      userMessage(undefined, { id: userID, created: 1690000000000 + index * 10_000 }),
      assistantMessage([textPart(`prt_${String(index).padStart(4, "0")}_tall`, body)], {
        id: `${prefix}_b_assistant`,
        parentID: userID,
        created: 1690000001000 + index * 10_000,
      }),
    ]
  }).flat()
}
