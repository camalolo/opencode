// Live smoke test for the docs tools (get_doc / find_doc_text / edit_doc).
// Creates a throwaway Google Doc, exercises the round-2 features (dryRun,
// onMissing, style, normalizeWhitespace, truncation flags), then deletes it.
//
//   node scripts/smoke-docs.mjs
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const client = new Client({ name: "smoke", version: "1.0.0" });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["build/index.js"],
  cwd: new URL("..", import.meta.url).pathname,
  stderr: "ignore",
});

let failures = 0;
const check = (condition, message) => {
  if (condition) console.log(`ok   ${message}`);
  else {
    failures += 1;
    console.log(`FAIL ${message}`);
  }
};
const call = async (name, args) => {
  const result = await client.callTool({ name, arguments: args });
  const text = result.content?.find((item) => item.type === "text")?.text ?? "";
  if (result.isError) throw new Error(text);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};
const expectError = async (name, args, message) => {
  try {
    await call(name, args);
    check(false, `${message} (no error thrown)`);
  } catch (error) {
    check(/content|error|Error|range|match|No match|overlap|unknown|required|valid/i.test(String(error)), `${message} -> ${String(error.message ?? error).split("\n")[0]}`);
  }
};
const paragraphTexts = (doc) => (doc.elements ?? []).filter((element) => element.kind === "paragraph").map((element) => (element.text ?? "").replace(/\n$/, ""));

const longTail = "x".repeat(500);
const seed = [
  "Alpha beta gamma start.",
  "formatted target text and another target text.",
  "soft\u000Bbreak line here",
  `long paragraph ${longTail}`,
  "end of seed.",
].join("\n");

await client.connect(transport);
let trackedDocId;
try {
  const tools = await client.listTools();
  const editDoc = tools.tools.find((tool) => tool.name === "edit_doc");
  const getDoc = tools.tools.find((tool) => tool.name === "get_doc");
  check(Boolean(editDoc?.inputSchema.properties.dryRun), "edit_doc schema has dryRun");
  check(Boolean(editDoc?.inputSchema.properties.onMissing), "edit_doc schema has onMissing");
  check(Boolean(editDoc?.inputSchema.properties.normalizeWhitespace), "edit_doc schema has normalizeWhitespace");
  check(editDoc?.inputSchema.properties.operations.items.properties.op.enum.includes("style"), "edit_doc schema has style op");
  check(Boolean(getDoc?.inputSchema.properties.includeRuns), "get_doc schema has includeRuns");
  check(Boolean(getDoc?.inputSchema.properties.maxTextLength), "get_doc schema has maxTextLength");

  const created = await call("create_doc", { title: `opencode smoke ${new Date().toISOString()}`, content: seed });
  const documentId = created.documentId;
  trackedDocId = documentId;
  console.log(`doc ${documentId}`);

  // Seeded via create_doc, edit_doc insert must land at the start.
  const inserted = await call("edit_doc", {
    documentId,
    operations: [{ op: "insert", at: "start", text: "PREFIX.\n" }],
  });
  check(inserted.requestCount === 1, "edit_doc insert at start applies");
  let doc = await call("get_doc", { documentId });
  check(paragraphTexts(doc)[0] === "PREFIX.", `insert at start landed first (got ${JSON.stringify(paragraphTexts(doc)[0])})`);

  // normalizeWhitespace: soft breaks are U+000B in the live text.
  const plain = await call("find_doc_text", { documentId, query: "soft\nbreak" });
  const normalized = await call("find_doc_text", { documentId, query: "soft\nbreak", normalizeWhitespace: true });
  const raw = await call("find_doc_text", { documentId, query: "soft\u000Bbreak" });
  check(plain.totalMatches === 0, "literal \\n does not match soft break");
  check(normalized.totalMatches === 1, "normalizeWhitespace matches soft break as \\n");
  check(normalized.normalizeWhitespace === true, "find_doc_text echoes normalizeWhitespace");
  check(raw.totalMatches === 1, "literal U+000B matches soft break");

  // Truncation flags.
  const truncated = await call("get_doc", { documentId, maxTextLength: 20 });
  const longParagraph = paragraphTexts(truncated).find((text) => text.startsWith("long paragraph"));
  const longElement = truncated.elements.find((element) => element.kind === "paragraph" && element.text?.startsWith("long paragraph"));
  check(longParagraph?.length <= 20, "maxTextLength caps paragraph text");
  check(longElement?.truncated === true && longElement.textLength > 500, "truncated flag and textLength reported");
  const full = await call("get_doc", { documentId, maxTextLength: -1 });
  check(paragraphTexts(full).some((text) => text.includes(longTail)), "maxTextLength -1 returns full text");

  // style op via anchor, then verify runs expose it.
  const styled = await call("edit_doc", {
    documentId,
    operations: [
      { op: "style", target: { find: "formatted target text", occurrence: 1 }, style: { bold: true, foreground: "#ff0000", fontSize: 15 } },
    ],
  });
  check(styled.applied?.[0]?.fields?.includes("bold"), "style op reports fields");
  doc = await call("get_doc", { documentId, includeRuns: true });
  const targetParagraph = doc.elements.find((element) => element.kind === "paragraph" && element.text?.startsWith("formatted target text"));
  const styledRun = targetParagraph?.runs?.find((run) => run.text === "formatted target text");
  check(styledRun?.style?.bold === true, "includeRuns exposes bold");
  check(styledRun?.style?.foreground === "#ff0000", "includeRuns exposes foreground colour");
  check(styledRun?.style?.fontSize === 15, "includeRuns exposes fontSize");

  // dryRun must validate and diff without writing.
  const dry = await call("edit_doc", {
    documentId,
    dryRun: true,
    operations: [{ op: "replace", find: "gamma", text: "GAMMA" }],
  });
  check(dry.dryRun === true && dry.valid === true, "dry run reports valid");
  check(Array.isArray(dry.operations?.[0]?.diffs) && dry.operations[0].diffs.length === 1, "dry run returns diffs");
  check(dry.operations[0].diffs[0].includes("[-gamma+]"), "dry run diff shows removed text");
  check(dry.operations[0].diffs[0].includes("[+GAMMA]"), "dry run diff shows inserted text");
  check(typeof dry.finalTextLengths?.body === "number", "dry run returns finalTextLengths");
  const afterDry = await call("find_doc_text", { documentId, query: "gamma" });
  check(afterDry.totalMatches === 1, "dry run wrote nothing");

  // onMissing: default error, warn applies the rest, skip drops silently.
  await expectError(
    "edit_doc",
    { documentId, operations: [{ op: "replace", find: "no-such-text-zzz", text: "x" }] },
    "default onMissing errors on zero match",
  );
  const warned = await call("edit_doc", {
    documentId,
    onMissing: "warn",
    operations: [
      { op: "replace", find: "no-such-text-zzz", text: "x" },
      { op: "replace", find: "Alpha", text: "ALPHA" },
    ],
  });
  check(warned.missing?.length === 1 && warned.requestCount === 2, "onMissing warn applies others and lists missing");
  check((await call("find_doc_text", { documentId, query: "ALPHA" })).totalMatches === 1, "warned valid op applied");
  const skipped = await call("edit_doc", {
    documentId,
    onMissing: "skip",
    operations: [{ op: "replace", find: "no-such-text-zzz", text: "x" }],
  });
  check(skipped.missing === undefined && skipped.requestCount === 0, `onMissing skip drops silently (got ${JSON.stringify(skipped)})`);

  // Structural guards.
  await expectError(
    "edit_doc",
    {
      documentId,
      operations: [
        { op: "delete", target: { startIndex: 1, endIndex: 10 } },
        { op: "delete", target: { startIndex: 5, endIndex: 12 } },
      ],
    },
    "overlapping delete ranges rejected",
  );
  await expectError(
    "edit_doc",
    {
      documentId,
      operations: [
        { op: "delete", target: { startIndex: 1, endIndex: 10 } },
        { op: "insert", at: { index: 5 }, text: "boom" },
      ],
    },
    "insert inside a deleted range rejected",
  );
  await expectError("edit_doc", { documentId, operations: [] }, "empty operations rejected");
  await expectError(
    "edit_doc",
    { documentId, operations: [{ op: "style", target: { startIndex: 1, endIndex: 3 }, style: {} }] },
    "empty style rejected",
  );
  await expectError(
    "edit_doc",
    { documentId, operations: [{ op: "replace", find: "Alpha", text: "x" }], onMissing: "explode" },
    "invalid onMissing rejected",
  );

  // Range style by index + delete still work together.
  doc = await call("get_doc", { documentId });
  const firstParagraph = doc.elements.find((element) => element.kind === "paragraph" && element.text?.startsWith("PREFIX."));
  const rangeStyled = await call("edit_doc", {
    documentId,
    operations: [
      { op: "style", target: { startIndex: firstParagraph.startIndex, endIndex: firstParagraph.endIndex - 1 }, style: { italic: true, background: "#FFF2CC" } },
    ],
  });
  check(rangeStyled.applied?.[0]?.styled === 1, "index-range style applies");
  doc = await call("get_doc", { documentId, includeRuns: true });
  const italicRun = doc.elements.find((element) => element.kind === "paragraph" && element.text?.startsWith("PREFIX."))?.runs?.[0];
  check(italicRun?.style?.italic === true && italicRun?.style?.background === "#fff2cc", "index-range style visible in runs");
} finally {
  if (trackedDocId) {
    try {
      await call("delete_file", { fileId: trackedDocId });
      console.log(`cleaned up ${trackedDocId}`);
    } catch (error) {
      console.log(`cleanup failed for ${trackedDocId}: ${error.message ?? error}`);
    }
  }
  await client.close();
}

console.log(failures ? `${failures} failure(s)` : "all checks passed");
process.exit(failures ? 1 : 0);
