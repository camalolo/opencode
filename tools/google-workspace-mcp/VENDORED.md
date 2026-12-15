# Vendored: @alanxchen/google-workspace-mcp

Vendored copy of `@alanxchen/google-workspace-mcp@2.0.1` (npm, MIT, author alanx),
customized for this fork. The upstream npm package ships no repository URL and only
compiled `build/` output, so **`build/` is the source of truth here** — edit the JS
directly.

Why vendored: we previously ran it via `npx -y @alanxchen/google-workspace-mcp`, which
kept our local patches in `~/.npm/_npx/...` — invisible to git and wiped by npx cache
eviction or any upstream version bump. This copy is tracked and deploys with the repo.

## Local patches (vs upstream 2.0.1)

- `build/tools/gmail.js` — "pricefix" body extraction (2026-11-10, pre-existing local
  patch carried over): `read_email` walks the full MIME tree (nested multipart parts)
  with charset-aware decoding, prefers `text/plain`, falls back to a stripped
  `text/html` rendering instead of only looking at top-level parts.
- `build/tools/gmail.js` — draft replies (2026-11-11):
  - `reply_to_email` gained `draft?: boolean` — builds the reply (In-Reply-To /
    References / `Re:` subject) but stores it as a Gmail draft in the original thread
    via `drafts.create` instead of sending. The References chain now also carries the
    parent's own `References` header, not just its Message-ID.
  - `create_draft` gained `in_reply_to?` (Gmail message ID: derives thread ID +
    In-Reply-To + References from the parent), `thread_id?`, `references?`.
  - Fixed stock bug: both draft paths used `.filter(Boolean)` on the header array,
    which swallowed the blank line separating RFC822 headers from the body — the body
    got glued onto the last header line and Gmail silently discarded it.
- `build/tools/gmail.js` — image extraction (2026-11-14):
  - New `extract_email_images` tool: walks the MIME tree for `image/*` parts
    (inline `cid:` images and attached images alike), fetches large parts via
    `attachments.get` when only an `attachmentId` is present, and writes them to
    disk (optional `directory` arg, default `<tmpdir>/email-images/<messageId>`).
    Filenames come from the part, the Content-ID, or `image-N.<ext>`; collisions
    get `-N` suffixes. Returns local paths so the agent can open the files with
    normal file tools (show_image, parse, ...).
  - `embed` option (default true): the result carries a private `_embed_images`
    key `[{mimeType, data(base64)}]` which the `call_tool` handler converts to
    MCP `image` content blocks — multimodal clients (opencode `session/tools.ts`)
    turn those into tool-result attachments, and `message-v2.ts` puts them in the
    model context exactly like chat-uploaded images (inline for Anthropic/OpenAI/
    Gemini-3, synthetic user message elsewhere; text-only models get an explicit
    "does not support image input" text instead). svg and images over 3.5 MB
    (keeps base64 under Anthropic's 5 MB per-image limit) stay disk-only, flagged
    `embedded: false`.
  - `read_email` now returns an `attachments` array (filename, mimeType, size,
    attachmentId, inline flag) so the model can see images exist before extracting.
- `build/tools/gmail.js` — attachment extraction (2026-12-15):
  - New `extract_email_attachments` tool: walks the MIME tree for non-image
    attachments (filename, `attachmentId`, or `Content-Disposition: attachment`),
    fetches large parts via `attachments.get`, and writes them to disk (optional
    `directory` arg, default `<tmpdir>/email-attachments/<messageId>`).
    `includeImages` (default false) also saves `image/*` parts. Filenames come
    from the part, the Content-ID, or `attachment-N.<ext>`; collisions get `-N`
    suffixes. Returns local paths for the agent's file tools.
  - `build/index.js` — matching `extract_email_attachments` schema/description.
- `build/index.js` — matching input schemas/descriptions for the above; the
  `call_tool` handler strips `_embed_images` from the JSON text block and
  re-emits it as MCP image content blocks.
- Google Chat support (2026-11-17):
  - `build/auth.js` — added `chat.spaces.readonly`, `chat.memberships.readonly`,
    `chat.messages.readonly`, `chat.messages.create` to `SCOPES`, plus
    `missingScopes(token)`: a token that still refreshes fine but predates a scope
    is treated as `reauth_required` (and `getAuthStatus` reports
    `reason: missing_scopes` + `missingScopes`). Without this, an old token keeps
    working for Gmail/Drive/... forever and the new scope is never requested.
    The re-consent link carries the full scope set; after the callback exchange
    the new token replaces token.json and the retry proceeds. One consent click
    per server is needed (each server has its own auth dir/token).
  - `build/tools/chat.js` — new module, user-authenticated Chat API v1:
    `list_spaces` (named spaces, group chats, DMs; DM peer display names resolved
    from the membership list, 8-way concurrency, `includeDmPeers:false` to skip),
    `get_space`, `list_messages` (newest first by default, `since`/`until` →
    `create_time` filter, `thread` filter, pagination), `get_message`,
    `send_message` (text only, optional thread reply with
    `REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD`), `list_members`.
    Message shape includes sender, thread, deleted marker and attachment metadata
    (`driveFileId` for Drive-hosted attachments, usable with the Drive tools).
    API quirks found while testing: `messages.list` rejects a bare `DESC` orderBy
    (it wants `createTime DESC`, which the tool now sends), and `ASC` on some
    long-lived spaces returns an empty first page — the tool documents that.
    The caller's own membership is identified without the OIDC `profile` scope:
    Gmail profile gives the address and `spaces.members.get` accepts the email as
    a `users/{user}` alias (People `people/me` needs `profile`, which the shared
    token does not hold), resolved once per process and cached.
  - `build/index.js` — registered the six chat tools (55 definitions total) and
    fixed the lazily-cached tool map: `getAllTools()` cached the *rejected*
    promise when auth failed, so the "retry after re-consent" the error message
    asks for could never succeed until the MCP child was restarted. The cache is
    now cleared on failure and rebuilt on the next call.
  - Console prerequisites on the Google Cloud project (`camalolo-gws-mcp`):
    Chat API enabled; for an External (test-mode) OAuth app the four scopes must
    also be listed under Google Auth platform → Data Access. Internal Workspace
    apps don't need the scope list.
- `build/auth.js` — link-based re-auth (2026-11-17, supersedes the interactive
  flows as the `auto` default): when the refresh token is expired/revoked and
  `GOOGLE_WORKSPACE_MCP_PUBLIC_URL` (or `<authDir>/public-url`) is configured,
  a failed tool call returns fast with a Google consent link instead of
  hanging in browser auth (which waits 5 min on a `localhost:4100` callback
  no remote browser will ever hit; on Windows services there is no usable
  display either). The consent link redirects to
  `<public base>/oauth/google/callback` — a route in the opencode server —
  which writes the authorization code to `<authDir>/auth-code.json`; the next
  MCP call exchanges it and proceeds. Handles the multi-process race where
  several opencode-spawned MCP children compete for the single-use code (the
  losers re-read token.json, which the winner refreshed). Exchange uses
  `prompt=consent`, so the grant yields a durable refresh token — device-flow
  grants carry `refresh_token_expires_in ≈ 28h` and die daily; device flow is
  also rejected outright for desktop-type OAuth clients (`invalid_client`).
  Set `GOOGLE_WORKSPACE_MCP_AUTH_FLOW=browser` to use the old on-box browser
  flow; `auto` falls back to it (then device flow) only when no public URL is
  configured. The auth dir defaults to `~/.google-workspace-mcp` and is
  overridable with `GOOGLE_WORKSPACE_MCP_AUTH_DIR`.
- `build/tools/docs.js` — document editing (2026-12-03, pass 1 of a larger docs
  plan). Upstream only had `list_doc_structure` (top-level body elements),
  `read_doc_text` (body paragraphs only), `create_doc` and `append_doc_text`
  (`endIndex - 1` arithmetic), i.e. no way to insert at a position, delete a
  range, search & replace, or style text without hand-writing `batchUpdate`
  JSON. Now:
  - `get_doc` (replaces `list_doc_structure`) — structured, index-accurate read
    per tab: paragraphs (text, named style, bullet/list info), tables with
    per-cell ranges+text, table-of-contents/section-break elements, headers/
    footers/footnotes as segments (segmentId, bounds, text), named ranges,
    inline objects, tab list, `revisionId`; `includeStyles` adds
    `documentStyle`/`sectionStyle`. Elements/text are capped (`MAX_ELEMENTS`,
    `MAX_PARA_TEXT`) so huge docs cannot flood the model context.
  - `find_doc_text` — literal or regex (JavaScript) search across body, headers,
    footers and footnotes; returns exact `startIndex`/`endIndex`, 1-based
    per-segment `occurrence`, paragraph bounds and a context window.
    Non-overlapping matches, index mapping via a run/offset table (UTF-16
    indices line up with JS string offsets, so no Unicode offset math needed).
  - `edit_doc` — atomic multi-operation edit: `insert` / `delete` / `replace`,
    targeted by exact indices or by text anchors (`{find, occurrence,
    matchCase}`), plus `segmentId` for headers/footers/footnotes, `at:
    "start"|"end"` and `position: "before"|"after"` for inserts, and
    `requiredRevisionId` optimistic locking. Anchors resolve against one
    pre-edit snapshot; units are emitted highest-index-first; deletes that
    overlap another op's delete range and inserts inside one are rejected
    before anything is sent, so a bad batch changes nothing. `replace` defaults
    to `occurrence: "all"`.
  - `docs_batch_update` — raw `batchUpdate` passthrough (the escape hatch for
    styles, tables, images, named ranges, page breaks, tabs, ...).
  - `read_doc_text` now walks all tabs (titled), renders tables as markdown rows
    and takes `includeHeaders`/`includeFootnotes`; `append_doc_text` uses
    `endOfSegmentLocation` instead of last-element arithmetic; `create_doc`
    returns the document URL. Tools: 55 → 58 definitions.
  API quirks encoded in the code (learned by live testing):
  - proto3 omits an index of `0`, so a missing `startIndex` means 0. Body
    content starts at 1 (implicit leading section break at `[0,1)`); headers,
    footers and footnotes start at 0 — `segmentMinIndex()`.
  - `insertText` inherits the style of the character *preceding* the insertion
    index, so a style-preserving `replace` inserts at the match end and then
    deletes the original range (verified: bold text stays bold).
  - `createHeader`/`createFooter` need an explicit `type: "DEFAULT"`.
  New tools were smoke-tested against a throwaway doc (create → seed →
    find/regex → multi-op replace/delete/insert → style round-trip → table
    read → header segment → `writeControl` → failure/atomicity cases → trash).
- `build/tools/docs.js` + `build/index.js` — docs tools round 2 (2026-12-03),
  from feedback by an agent that used pass 1:
  - `get_doc` — `includeRuns` adds per-run ranges with text styles (bold/italic/
    underline/strikethrough, `fontSize` in points, `fontFamily`, hex
    `foreground`/`background`, `link`, `baselineOffset`); `maxTextLength`
    (default 400 per paragraph, 200 per cell; `-1` unlimited) with
    `truncated: true` + `textLength` on clipped paragraphs/runs/cells; the
    description now states the selected tab's elements are at the top level,
    one tab at a time.
  - `find_doc_text` — `normalizeWhitespace` matches soft line breaks (U+000B)
    as `\n`, so text rebuilt from a Markdown/HTML export matches; length
    preserving, so returned indices stay exact. Description warns that the live
    text differs from exports (soft breaks, entity-encoded quotes).
  - `edit_doc` — new `style` op (`bold`, `italic`, `underline`, `strikethrough`,
    `fontSize`, `fontFamily`, `foreground`/`background` hex, `link`,
    `baselineOffset`) on a `{find}` anchor or index range; `dryRun` validates
    ranges/anchors and returns resolved ranges, per-op mini diffs and
    `finalTextLengths` without writing; `onMissing: "error"|"warn"|"skip"`
    (default `error` — a zero-match anchor now aborts instead of silently
    succeeding; `warn` applies the rest and lists matches under `missing`);
    `normalizeWhitespace` applies to anchors too.
  - `scripts/smoke-docs.mjs` — live smoke test (creates a throwaway doc, runs
    every round-1/round-2 path, then deletes it). Run from this directory with
    `node scripts/smoke-docs.mjs`; all checks pass.

## Wiring

`~/.config/opencode/opencode.json` → `mcp["google-workspace"]` runs
`node <repo>/tools/google-workspace-mcp/build/index.js` (stdio). OAuth credentials
live outside the repo at `~/.google-workspace-mcp/{credentials.json,token.json}`
(same location the npx version used — no auth migration needed).

## Maintenance

Deps are pinned in `package.json`; `bun install` inside this directory creates a
self-contained `node_modules` (not a repo workspace member, so it never touches the
root lockfile). Check upstream occasionally (`npm view @alanxchen/google-workspace-mcp
version`); to take an upstream change, re-copy `build/` and re-apply the patches above.
