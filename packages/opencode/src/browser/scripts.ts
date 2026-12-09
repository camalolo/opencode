export * as BrowserScripts from "./scripts"

// Page-side JavaScript shared by the browser engines. Every script is a plain
// expression so both daemons can run it in the page and return JSON.

export const PAGE_TEXT_LIMIT = 20000
export const LIST_LIMIT = 50
export const POLL_MS = 500

export function evalScript(body: string): string {
  return `(() => { ${body} })()`
}

export function typeScript(selector: string, index: number, text: string, clear: boolean): string {
  const payload = JSON.stringify({ selector, index, text, clear })
  return evalScript(`
    const payload = ${payload};
    let matches = [];
    try { matches = Array.from(document.querySelectorAll(payload.selector)); } catch { return { ok: false, error: "Invalid selector" }; }
    const element = matches[payload.index];
    if (!element) return { ok: false, error: "Element not found" };
    const tag = element.tagName ? element.tagName.toUpperCase() : "";
    if (tag === "INPUT" || tag === "TEXTAREA") {
      if (payload.clear) element.value = "";
      element.value = (element.value || "") + payload.text;
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true };
    }
    if (element.isContentEditable) {
      if (payload.clear) element.textContent = "";
      element.textContent = (element.textContent || "") + payload.text;
      element.dispatchEvent(new Event("input", { bubbles: true }));
      return { ok: true };
    }
    return { ok: false, error: "Element is not typable" };
  `)
}

export function selectScript(selector: string, index: number, value: string | undefined, label: string | undefined, optionIndex: number | null): string {
  const payload = JSON.stringify({ selector, index, value: value ?? null, label: label ?? null, optionIndex })
  return evalScript(`
    const payload = ${payload};
    let matches = [];
    try { matches = Array.from(document.querySelectorAll(payload.selector)); } catch { return { ok: false, error: "Invalid selector" }; }
    const element = matches[payload.index];
    if (!element) return { ok: false, error: "Element not found" };
    if (!element.tagName || element.tagName.toUpperCase() !== "SELECT") return { ok: false, error: "Element is not a select" };
    const options = Array.from(element.options || []);
    let chosen = null;
    if (payload.value !== null) chosen = options.find((option) => option.value === payload.value) || null;
    if (!chosen && payload.label !== null) {
      const target = payload.label.trim();
      chosen = options.find((option) => (option.label || option.textContent || "").trim() === target) || null;
    }
    if (!chosen && payload.optionIndex !== null) chosen = options[payload.optionIndex] || null;
    if (!chosen) return { ok: false, error: "Option not found" };
    element.value = chosen.value;
    chosen.selected = true;
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true, value: element.value, label: (chosen.label || chosen.textContent || "").trim() };
  `)
}

export function pageTextScript(limit: number, pattern: string | null, flags: string): string {
  const payload = JSON.stringify({ limit, pattern, flags })
  return evalScript(`
    const payload = ${payload};
    const safeString = (value) => (typeof value === "string" ? value : "");
    const bodyText = safeString(document.body ? document.body.innerText : "");
    const inputText = Array.from(document.querySelectorAll("input, textarea, [contenteditable='true']"))
      .map((element) => {
        if (element.tagName === "INPUT" || element.tagName === "TEXTAREA") return safeString(element.value);
        return safeString(element.textContent);
      })
      .filter(Boolean)
      .join("\\n");
    const combined = [bodyText, inputText].filter(Boolean).join("\\n\\n");
    const maxSize = Number.isFinite(payload.limit) ? payload.limit : ${PAGE_TEXT_LIMIT};
    const text = combined.slice(0, Math.max(0, maxSize));
    let matches = [];
    if (payload.pattern) {
      try {
        const re = new RegExp(payload.pattern, payload.flags || "i");
        let match;
        while ((match = re.exec(text)) && matches.length < 50) {
          matches.push(match[0]);
          if (!re.global) break;
        }
      } catch { matches = []; }
    }
    return { url: location.href, title: document.title, text, matches };
  `)
}

export function listScript(selector: string, limit: number): string {
  const payload = JSON.stringify({ selector, limit })
  return evalScript(`
    const payload = ${payload};
    let nodes = [];
    try { nodes = Array.from(document.querySelectorAll(payload.selector)); } catch { return { ok: false, error: "Invalid selector" }; }
    const maxItems = Math.min(Math.max(1, payload.limit || ${LIST_LIMIT}), 200);
    const items = nodes.slice(0, maxItems).map((element) => ({
      text: (element.innerText || element.textContent || "").trim().slice(0, 200),
      tag: (element.tagName || "").toLowerCase(),
      ariaLabel: element.getAttribute ? element.getAttribute("aria-label") : null,
    }));
    return { ok: true, value: { items, count: nodes.length } };
  `)
}

export function highlightScript(selector: string, index: number, color: string, durationMs: number, showInfo: boolean): string {
  const payload = JSON.stringify({ selector, index, color, durationMs, showInfo })
  return evalScript(`
    const payload = ${payload};
    let matches = [];
    try { matches = Array.from(document.querySelectorAll(payload.selector)); } catch { return { ok: false, error: "Invalid selector" }; }
    const element = matches[payload.index];
    if (!element) return { ok: false, error: "Element not found", matched: matches.length };
    const rect = element.getBoundingClientRect();
    const previous = element.getAttribute("style") || "";
    element.style.outline = "2px solid " + payload.color;
    element.style.outlineOffset = "1px";
    let info = null;
    if (payload.showInfo) {
      info = document.createElement("div");
      info.textContent = payload.selector + " " + Math.round(rect.width) + "x" + Math.round(rect.height);
      info.style.cssText = "position:fixed;z-index:2147483647;top:" + Math.max(0, rect.top - 18) + "px;left:" + Math.max(0, rect.left) + "px;background:" + payload.color + ";color:#fff;font:12px monospace;padding:2px 5px;border-radius:3px;pointer-events:none;";
      document.documentElement.appendChild(info);
    }
    setTimeout(() => {
      if (previous) element.setAttribute("style", previous); else element.removeAttribute("style");
      if (info) info.remove();
    }, payload.durationMs);
    return { ok: true, matched: matches.length, rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) }, durationMs: payload.durationMs };
  `)
}

export function nthScript(kind: "value" | "attribute" | "property" | "html", selector: string, index: number, key?: string): string {
  const payload = JSON.stringify({ selector, index, key: key ?? null })
  const readValue =
    kind === "value"
      ? "const value = element.value !== undefined ? element.value : \"\"; return { ok: true, value: typeof value === \"string\" ? value : String(value ?? \"\") };"
      : kind === "attribute"
        ? "return { ok: true, value: element.getAttribute ? element.getAttribute(payload.key) : null };"
        : kind === "property"
          ? "return { ok: true, value: element[payload.key] };"
          : "return { ok: true, value: element.outerHTML };"
  return evalScript(`
    const payload = ${payload};
    let nodes = [];
    try { nodes = Array.from(document.querySelectorAll(payload.selector)); } catch { return { ok: false, error: "Invalid selector" }; }
    const element = nodes[payload.index];
    if (!element) return { ok: false, error: "Element not found" };
    ${readValue}
  `)
}

export function ensureEvalResult(result: any, fallback: string): any {
  if (!result || typeof result !== "object" || result.ok !== true) {
    throw new Error(typeof result?.error === "string" ? result.error : fallback)
  }
  return result.value
}

// Clamps a scroll delta to what the page can consume and reports the position.
export function scrollByScript(x: number, y: number): string {
  return evalScript(`
    window.scrollBy(${x}, ${y});
    return { x: Math.round(window.scrollX), y: Math.round(window.scrollY) };
  `)
}
