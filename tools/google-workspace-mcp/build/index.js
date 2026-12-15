#!/usr/bin/env node
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, } from '@modelcontextprotocol/sdk/types.js';
import { getAuthenticatedClient, getAuthStatus } from './auth.js';
import { registerGmailTools } from './tools/gmail.js';
import { registerCalendarTools } from './tools/calendar.js';
import { registerDriveTools } from './tools/drive.js';
import { registerDocsTools } from './tools/docs.js';
import { registerSheetsTools } from './tools/sheets.js';
import { registerSlidesTools } from './tools/slides.js';
import { registerPeopleTools } from './tools/people.js';
import { registerChatTools } from './tools/chat.js';
const SERVER_NAME = 'google-workspace-mcp';
const SERVER_VERSION = '1.0.2';
// Tool definitions for MCP
const TOOL_DEFINITIONS = [
    // Gmail tools
    {
        name: 'search_emails',
        description: 'Search emails using Gmail query syntax (e.g., "is:unread", "from:example@gmail.com")',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'Gmail search query' },
                maxResults: { type: 'number', description: 'Maximum number of results (default: 10)' },
            },
            required: ['query'],
        },
    },
    {
        name: 'read_email',
        description: 'Read a specific email by its message ID (headers, decoded body, attachment metadata)',
        inputSchema: {
            type: 'object',
            properties: {
                messageId: { type: 'string', description: 'Gmail message ID' },
            },
            required: ['messageId'],
        },
    },
    {
        name: 'extract_email_images',
        description: 'Extract image parts (inline and attached) from an email and save them to disk as files. Returns local file paths; embeds the images in the response by default so multimodal models can see them directly.',
        inputSchema: {
            type: 'object',
            properties: {
                messageId: { type: 'string', description: 'Gmail message ID' },
                directory: { type: 'string', description: 'Target directory for the saved images (optional; defaults to a per-message folder under the system temp dir)' },
                embed: { type: 'boolean', description: 'Embed the images as image content in the response so multimodal models can see them directly (default true; svg and images over 3.5 MB stay disk-only)' },
            },
            required: ['messageId'],
        },
    },
    {
        name: 'extract_email_attachments',
        description: 'Extract non-image attachment parts (PDFs, Word/Excel/PowerPoint, archives, ...) from an email and save them to disk as files. Returns local file paths so they can be opened with file tools. Inline images are skipped (use extract_email_images); set includeImages=true to also save them.',
        inputSchema: {
            type: 'object',
            properties: {
                messageId: { type: 'string', description: 'Gmail message ID' },
                directory: { type: 'string', description: 'Target directory for the saved attachments (optional; defaults to a per-message folder under the system temp dir)' },
                includeImages: { type: 'boolean', description: 'Also extract image/* parts (default false; images have their own extract_email_images tool)' },
            },
            required: ['messageId'],
        },
    },
    {
        name: 'send_email',
        description: 'Send a new email (supports optional file attachments)',
        inputSchema: {
            type: 'object',
            properties: {
                to: { type: 'string', description: 'Recipient email address' },
                subject: { type: 'string', description: 'Email subject' },
                body: { type: 'string', description: 'Email body text' },
                cc: { type: 'string', description: 'CC recipients (optional)' },
                bcc: { type: 'string', description: 'BCC recipients (optional)' },
                attachmentPaths: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Attachment file paths (optional)',
                },
                attachments: {
                    type: 'array',
                    description: 'Detailed attachments with optional filename/mimeType overrides',
                    items: {
                        type: 'object',
                        properties: {
                            filePath: { type: 'string', description: 'Attachment file path' },
                            filename: { type: 'string', description: 'Override attachment filename' },
                            mimeType: { type: 'string', description: 'Override attachment MIME type' },
                        },
                        required: ['filePath'],
                    },
                },
            },
            required: ['to', 'subject', 'body'],
        },
    },
    {
        name: 'reply_to_email',
        description: 'Reply to an existing email (threaded: In-Reply-To/References headers + same thread). Set draft=true to create a draft instead of sending.',
        inputSchema: {
            type: 'object',
            properties: {
                messageId: { type: 'string', description: 'ID of message to reply to' },
                body: { type: 'string', description: 'Reply body text' },
                draft: { type: 'boolean', description: 'Create as a draft reply instead of sending (optional, default false)' },
            },
            required: ['messageId', 'body'],
        },
    },
    {
        name: 'create_draft',
        description: 'Create an email draft. Pass in_reply_to (a Gmail message ID) to file the draft as a threaded reply with proper In-Reply-To/References headers.',
        inputSchema: {
            type: 'object',
            properties: {
                to: { type: 'string', description: 'Recipient email address' },
                subject: { type: 'string', description: 'Email subject' },
                body: { type: 'string', description: 'Email body text' },
                cc: { type: 'string', description: 'CC recipients (optional)' },
                bcc: { type: 'string', description: 'BCC recipients (optional)' },
                in_reply_to: { type: 'string', description: "Gmail message ID this draft replies to (optional). Adds In-Reply-To/References headers, files the draft into that message's thread." },
                thread_id: { type: 'string', description: 'Gmail thread ID to file the draft into (optional). Ignored when in_reply_to is given.' },
                references: { type: 'string', description: 'Explicit References header chain (optional). Defaults to the parent chain derived from in_reply_to.' },
            },
            required: ['to', 'subject', 'body'],
        },
    },
    {
        name: 'trash_email',
        description: 'Move an email to trash',
        inputSchema: {
            type: 'object',
            properties: {
                messageId: { type: 'string', description: 'Gmail message ID' },
            },
            required: ['messageId'],
        },
    },
    {
        name: 'mark_as_read',
        description: 'Mark an email as read',
        inputSchema: {
            type: 'object',
            properties: {
                messageId: { type: 'string', description: 'Gmail message ID' },
            },
            required: ['messageId'],
        },
    },
    {
        name: 'mark_as_unread',
        description: 'Mark an email as unread',
        inputSchema: {
            type: 'object',
            properties: {
                messageId: { type: 'string', description: 'Gmail message ID' },
            },
            required: ['messageId'],
        },
    },
    {
        name: 'list_labels',
        description: 'List all Gmail labels',
        inputSchema: {
            type: 'object',
            properties: {},
        },
    },
    {
        name: 'add_label',
        description: 'Add a label to a message',
        inputSchema: {
            type: 'object',
            properties: {
                messageId: { type: 'string', description: 'Gmail message ID' },
                labelId: { type: 'string', description: 'Label ID to add' },
            },
            required: ['messageId', 'labelId'],
        },
    },
    {
        name: 'get_unsubscribe_options',
        description: 'Inspect List-Unsubscribe headers and available unsubscribe methods for an email',
        inputSchema: {
            type: 'object',
            properties: {
                messageId: { type: 'string', description: 'Gmail message ID' },
            },
            required: ['messageId'],
        },
    },
    {
        name: 'unsubscribe_email',
        description: 'Attempt unsubscribe via List-Unsubscribe (one-click POST, URL GET, or mailto draft fallback)',
        inputSchema: {
            type: 'object',
            properties: {
                messageId: { type: 'string', description: 'Gmail message ID' },
                method: {
                    type: 'string',
                    enum: ['auto', 'url_one_click', 'url_get', 'mailto'],
                    description: 'Unsubscribe strategy (default: auto)',
                },
                dryRun: { type: 'boolean', description: 'Preview action without executing it' },
                allowHttp: { type: 'boolean', description: 'Allow insecure http:// unsubscribe URLs (default: false)' },
            },
            required: ['messageId'],
        },
    },
    {
        name: 'get_profile',
        description: 'Get Gmail profile information',
        inputSchema: {
            type: 'object',
            properties: {},
        },
    },
    // Calendar tools
    {
        name: 'list_calendars',
        description: 'List all available calendars',
        inputSchema: {
            type: 'object',
            properties: {},
        },
    },
    {
        name: 'list_events',
        description: 'List upcoming calendar events',
        inputSchema: {
            type: 'object',
            properties: {
                calendarId: { type: 'string', description: 'Calendar ID (default: "primary")' },
                maxResults: { type: 'number', description: 'Maximum number of results (default: 10)' },
                timeMin: { type: 'string', description: 'Start time (ISO 8601 format)' },
                timeMax: { type: 'string', description: 'End time (ISO 8601 format)' },
            },
        },
    },
    {
        name: 'get_event',
        description: 'Get details of a specific calendar event',
        inputSchema: {
            type: 'object',
            properties: {
                calendarId: { type: 'string', description: 'Calendar ID (default: "primary")' },
                eventId: { type: 'string', description: 'Event ID' },
            },
            required: ['eventId'],
        },
    },
    {
        name: 'create_event',
        description: 'Create a new calendar event',
        inputSchema: {
            type: 'object',
            properties: {
                calendarId: { type: 'string', description: 'Calendar ID (default: "primary")' },
                summary: { type: 'string', description: 'Event title' },
                description: { type: 'string', description: 'Event description' },
                location: { type: 'string', description: 'Event location' },
                start: { type: 'string', description: 'Start time (ISO 8601 format)' },
                end: { type: 'string', description: 'End time (ISO 8601 format)' },
                attendees: { type: 'array', items: { type: 'string' }, description: 'Attendee email addresses' },
                timeZone: { type: 'string', description: 'Time zone' },
            },
            required: ['summary', 'start', 'end'],
        },
    },
    {
        name: 'update_event',
        description: 'Update an existing calendar event',
        inputSchema: {
            type: 'object',
            properties: {
                calendarId: { type: 'string', description: 'Calendar ID (default: "primary")' },
                eventId: { type: 'string', description: 'Event ID' },
                summary: { type: 'string', description: 'Event title' },
                description: { type: 'string', description: 'Event description' },
                location: { type: 'string', description: 'Event location' },
                start: { type: 'string', description: 'Start time (ISO 8601 format)' },
                end: { type: 'string', description: 'End time (ISO 8601 format)' },
                attendees: { type: 'array', items: { type: 'string' }, description: 'Attendee email addresses' },
            },
            required: ['eventId'],
        },
    },
    {
        name: 'delete_event',
        description: 'Delete a calendar event',
        inputSchema: {
            type: 'object',
            properties: {
                calendarId: { type: 'string', description: 'Calendar ID (default: "primary")' },
                eventId: { type: 'string', description: 'Event ID' },
            },
            required: ['eventId'],
        },
    },
    {
        name: 'find_free_time',
        description: 'Find free time slots across calendars',
        inputSchema: {
            type: 'object',
            properties: {
                timeMin: { type: 'string', description: 'Start time (ISO 8601 format)' },
                timeMax: { type: 'string', description: 'End time (ISO 8601 format)' },
                calendars: { type: 'array', items: { type: 'string' }, description: 'Calendar IDs to check' },
            },
            required: ['timeMin', 'timeMax'],
        },
    },
    {
        name: 'quick_add_event',
        description: 'Create event using natural language (e.g., "Lunch tomorrow at noon")',
        inputSchema: {
            type: 'object',
            properties: {
                calendarId: { type: 'string', description: 'Calendar ID (default: "primary")' },
                text: { type: 'string', description: 'Natural language event description' },
            },
            required: ['text'],
        },
    },
    // Drive tools
    {
        name: 'list_files',
        description: 'List files in Google Drive',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'Drive query string' },
                maxResults: { type: 'number', description: 'Maximum number of results (default: 10)' },
                orderBy: { type: 'string', description: 'Order by (e.g., "modifiedTime desc")' },
            },
        },
    },
    {
        name: 'get_file',
        description: 'Get metadata for a specific file',
        inputSchema: {
            type: 'object',
            properties: {
                fileId: { type: 'string', description: 'File ID' },
            },
            required: ['fileId'],
        },
    },
    {
        name: 'search_files',
        description: 'Search files by name or content',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'Search query' },
                maxResults: { type: 'number', description: 'Maximum number of results (default: 20)' },
            },
            required: ['query'],
        },
    },
    {
        name: 'create_folder',
        description: 'Create a new folder in Drive',
        inputSchema: {
            type: 'object',
            properties: {
                name: { type: 'string', description: 'Folder name' },
                parentId: { type: 'string', description: 'Parent folder ID (optional)' },
            },
            required: ['name'],
        },
    },
    {
        name: 'delete_file',
        description: 'Delete a file from Drive',
        inputSchema: {
            type: 'object',
            properties: {
                fileId: { type: 'string', description: 'File ID' },
            },
            required: ['fileId'],
        },
    },
    {
        name: 'copy_file',
        description: 'Create a copy of a file',
        inputSchema: {
            type: 'object',
            properties: {
                fileId: { type: 'string', description: 'File ID to copy' },
                name: { type: 'string', description: 'New file name (optional)' },
                parentId: { type: 'string', description: 'Parent folder ID (optional)' },
            },
            required: ['fileId'],
        },
    },
    {
        name: 'move_file',
        description: 'Move a file to a different folder',
        inputSchema: {
            type: 'object',
            properties: {
                fileId: { type: 'string', description: 'File ID' },
                newParentId: { type: 'string', description: 'New parent folder ID' },
            },
            required: ['fileId', 'newParentId'],
        },
    },
    {
        name: 'share_file',
        description: 'Share a file with someone',
        inputSchema: {
            type: 'object',
            properties: {
                fileId: { type: 'string', description: 'File ID' },
                email: { type: 'string', description: 'Email address to share with' },
                role: { type: 'string', enum: ['reader', 'writer', 'commenter'], description: 'Permission role' },
                sendNotification: { type: 'boolean', description: 'Send email notification' },
            },
            required: ['fileId', 'email'],
        },
    },
    {
        name: 'get_file_content',
        description: 'Get content of a text file',
        inputSchema: {
            type: 'object',
            properties: {
                fileId: { type: 'string', description: 'File ID' },
                mimeType: { type: 'string', description: 'MIME type (optional)' },
            },
            required: ['fileId'],
        },
    },
    {
        name: 'export_file',
        description: 'Export a Google Doc/Sheet/Slides to another format',
        inputSchema: {
            type: 'object',
            properties: {
                fileId: { type: 'string', description: 'File ID' },
                mimeType: { type: 'string', description: 'Export MIME type (e.g., "text/plain", "application/pdf")' },
            },
            required: ['fileId', 'mimeType'],
        },
    },
    {
        name: 'get_storage_quota',
        description: 'Get Drive storage quota information',
        inputSchema: {
            type: 'object',
            properties: {},
        },
    },
    // Docs tools
    {
        name: 'get_doc',
        description: "Get a Google Doc's structured content with exact API indices: paragraphs (text, style, list info, optional per-run styles), tables (rows/cells with ranges), headers/footers/footnotes (segmentId), named ranges, inline objects and the tab list. The selected tab's elements are at the top level, one tab at a time. Long paragraphs are truncated with truncated: true and textLength; pass maxTextLength to widen or -1 for full text. Use it to plan edits, find_doc_text to locate text, and edit_doc to change it.",
        inputSchema: {
            type: 'object',
            properties: {
                documentId: { type: 'string', description: 'Google Doc document ID' },
                tabId: { type: 'string', description: 'Tab to read (optional; defaults to the first tab). Call without tabId first to list all tabs.' },
                includeStyles: { type: 'boolean', description: 'Include document style info (page size, margins, background) (default false)' },
                includeRuns: { type: 'boolean', description: 'Include per-run text with exact ranges and text styles (bold, italic, colour, font, size, link) (default false)' },
                maxTextLength: { type: 'number', description: 'Maximum characters of text per paragraph/run/cell (default 400 paragraphs, 200 cells); -1 for unlimited. Truncated items carry truncated: true and textLength.' },
            },
            required: ['documentId'],
        },
    },
    {
        name: 'find_doc_text',
        description: 'Find occurrences of text in a Google Doc with their exact API indices (startIndex/endIndex), 1-based occurrence per segment, paragraph bounds and context. Literal substring by default, regex with regex:true. Overlapping matches are skipped; a zero result is reported as totalMatches: 0. Matches the live document text: soft line breaks are U+000B and quotes are plain characters, while exports render soft breaks as \n and entity-encode quotes - strings rebuilt from an export may not match. Set normalizeWhitespace to treat soft breaks as \n (indices stay exact). Indices shift after any edit, so re-find after editing. edit_doc accepts the same anchors directly.',
        inputSchema: {
            type: 'object',
            properties: {
                documentId: { type: 'string', description: 'Google Doc document ID' },
                query: { type: 'string', description: 'Text to search for (literal substring, or regex when regex is true)' },
                regex: { type: 'boolean', description: 'Treat query as a JavaScript regex (default false)' },
                matchCase: { type: 'boolean', description: 'Case-sensitive search (default false)' },
                maxResults: { type: 'number', description: 'Maximum matches to return (default 20, max 200)' },
                tabId: { type: 'string', description: 'Tab to search (optional; defaults to the first tab). Headers, footers and footnotes of that tab are searched too and tagged with their segmentId.' },
                normalizeWhitespace: { type: 'boolean', description: 'Treat soft line breaks (U+000B) as \n when matching, so text rebuilt from a Markdown/HTML export matches (default false; length-preserving, indices stay exact)' },
            },
            required: ['documentId', 'query'],
        },
    },
    {
        name: 'edit_doc',
        description: 'Edit a Google Doc atomically in one batchUpdate call: insert/delete/replace text and apply text styles. Targets accept exact API indices or text anchors ({find, occurrence, matchCase}) resolved against the document as it is before this call. With raw index operations in one call, list higher indices first; anchors have no ordering constraint. Use dryRun first on risky edits: it validates ranges/anchors and returns per-operation diffs without writing. A zero-match anchor raises an error by default; set onMissing to "warn" or "skip". For tables, images and other request types use docs_batch_update.',
        inputSchema: {
            type: 'object',
            properties: {
                documentId: { type: 'string', description: 'Google Doc document ID' },
                tabId: { type: 'string', description: 'Tab to edit (optional; defaults to the first tab)' },
                requiredRevisionId: { type: 'string', description: 'Fail the whole edit if the document changed since this revision (pass get_doc.revisionId)' },
                dryRun: { type: 'boolean', description: 'Validate and report per-operation diffs, resolved ranges and finalTextLengths without writing anything (default false)' },
                onMissing: { type: 'string', enum: ['error', 'warn', 'skip'], description: 'What to do when a find anchor matches nothing: error aborts the call (default), warn applies the other operations and lists it under missing, skip drops it silently' },
                normalizeWhitespace: { type: 'boolean', description: 'Treat soft line breaks (U+000B) as \n when matching anchors, so text rebuilt from a Markdown/HTML export matches (default false; length-preserving)' },
                operations: {
                    type: 'array',
                    maxItems: 100,
                    description: 'Operations applied as one atomic batchUpdate. Anchor occurrences are 1-based per segment; the body is the default segment (segmentId targets a header/footer/footnote). Ranges must not overlap and inserts must not land inside another operation\'s deleted range.',
                    items: {
                        type: 'object',
                        properties: {
                            op: { type: 'string', enum: ['insert', 'delete', 'replace', 'style'] },
                            text: { type: 'string', description: 'insert: text to insert (non-empty). replace: replacement text (empty string deletes the matches).' },
                            at: {
                                description: 'insert: "start", "end" (default), {index: N} (1..bodyEndIndex-1), or an anchor {find, occurrence?, matchCase?, position?: "before"|"after" (default "before")}.',
                                anyOf: [
                                    { type: 'string', enum: ['start', 'end'] },
                                    { type: 'object', properties: { index: { type: 'number' } }, required: ['index'] },
                                    { type: 'object', properties: { find: { type: 'string' }, occurrence: {}, matchCase: { type: 'boolean' }, position: { type: 'string', enum: ['before', 'after'] } }, required: ['find'] },
                                ],
                            },
                            target: {
                                description: 'delete/style: what to affect: {startIndex, endIndex} (exact indices) or an anchor {find, occurrence (1-based, default 1 for delete and "all" for style, or "all"), matchCase?}.',
                                anyOf: [
                                    { type: 'object', properties: { startIndex: { type: 'number' }, endIndex: { type: 'number' } }, required: ['startIndex', 'endIndex'] },
                                    { type: 'object', properties: { find: { type: 'string' }, occurrence: {}, matchCase: { type: 'boolean' } }, required: ['find'] },
                                ],
                            },
                            find: { type: 'string', description: 'replace: text to find (literal; case-insensitive unless matchCase).' },
                            occurrence: { description: 'replace: which match(es): 1-based number or "all" (default "all"). delete target: 1-based number (default 1) or "all".' },
                            matchCase: { type: 'boolean', description: 'Case-sensitive anchor matching (default false)' },
                            style: {
                                description: 'style: properties to apply to the target range(s); provide at least one.',
                                type: 'object',
                                properties: {
                                    bold: { type: 'boolean' },
                                    italic: { type: 'boolean' },
                                    underline: { type: 'boolean' },
                                    strikethrough: { type: 'boolean' },
                                    fontSize: { type: 'number', description: 'Font size in points' },
                                    fontFamily: { type: 'string', description: 'Font family, e.g. "Arial"' },
                                    foreground: { type: 'string', description: 'Text colour as hex, e.g. "#FF6600"' },
                                    background: { type: 'string', description: 'Highlight/background colour as hex, e.g. "#FFF2CC"' },
                                    link: { type: 'string', description: 'http(s) URL to link the range to' },
                                    baselineOffset: { type: 'string', enum: ['NONE', 'SUPERSCRIPT', 'SUBSCRIPT'], description: 'Superscript/subscript (NONE resets)' },
                                },
                            },
                            segmentId: { type: 'string', description: 'Edit a header/footer/footnote segment instead of the body (ids from get_doc or find_doc_text)' },
                        },
                        required: ['op'],
                    },
                },
            },
            required: ['documentId', 'operations'],
        },
    },
    {
        name: 'docs_batch_update',
        description: 'Run raw Google Docs API batchUpdate requests (insertText, deleteContentRange, updateTextStyle, updateParagraphStyle, createParagraphBullets, insertTable, insertTableRow, insertTableColumn, insertInlineImage, insertPageBreak, createNamedRange, createHeader, updateDocumentStyle, ...). Escape hatch for document operations edit_doc does not model. Requests apply in order; with raw indices, send highest index first because earlier requests shift later indices.',
        inputSchema: {
            type: 'object',
            properties: {
                documentId: { type: 'string', description: 'Google Doc document ID' },
                requests: { type: 'array', items: { type: 'object' }, maxItems: 500, description: 'Docs API request objects: https://developers.google.com/workspace/docs/api/reference/rest/v1/documents/batchUpdate' },
                requiredRevisionId: { type: 'string', description: 'Fail the whole update if the document changed since this revision' },
            },
            required: ['documentId', 'requests'],
        },
    },
    {
        name: 'read_doc_text',
        description: 'Read a Google Doc as plain text: all tabs (titled), paragraphs, tables as markdown rows, optional headers/footers/footnotes. For structure with exact indices use get_doc.',
        inputSchema: {
            type: 'object',
            properties: {
                documentId: { type: 'string', description: 'Google Doc document ID' },
                tabId: { type: 'string', description: 'Read a single tab (optional; default all tabs)' },
                includeHeaders: { type: 'boolean', description: 'Include header and footer text (default false)' },
                includeFootnotes: { type: 'boolean', description: 'Include footnote text (default false)' },
            },
            required: ['documentId'],
        },
    },
    {
        name: 'create_doc',
        description: 'Create a new Google Doc with optional initial content',
        inputSchema: {
            type: 'object',
            properties: {
                title: { type: 'string', description: 'Document title' },
                content: { type: 'string', description: 'Initial document text (optional)' },
            },
            required: ['title'],
        },
    },
    {
        name: 'append_doc_text',
        description: 'Append text to the end of a Google Doc (body of the given tab)',
        inputSchema: {
            type: 'object',
            properties: {
                documentId: { type: 'string', description: 'Google Doc document ID' },
                text: { type: 'string', description: 'Text to append' },
                tabId: { type: 'string', description: 'Tab to append to (optional; defaults to the first tab)' },
            },
            required: ['documentId', 'text'],
        },
    },
    // Sheets tools
    {
        name: 'get_sheet_values',
        description: 'Read values from a spreadsheet range',
        inputSchema: {
            type: 'object',
            properties: {
                spreadsheetId: { type: 'string', description: 'Spreadsheet ID' },
                range: { type: 'string', description: 'A1 range (e.g., Sheet1!A1:C10)' },
            },
            required: ['spreadsheetId', 'range'],
        },
    },
    {
        name: 'update_sheet_values',
        description: 'Update values in a spreadsheet range',
        inputSchema: {
            type: 'object',
            properties: {
                spreadsheetId: { type: 'string', description: 'Spreadsheet ID' },
                range: { type: 'string', description: 'A1 range (e.g., Sheet1!A1:C10)' },
                values: { type: 'array', items: { type: 'array', items: {} }, description: '2D values array' },
                valueInputOption: { type: 'string', enum: ['RAW', 'USER_ENTERED'] },
            },
            required: ['spreadsheetId', 'range', 'values'],
        },
    },
    {
        name: 'append_sheet_values',
        description: 'Append rows to a spreadsheet range',
        inputSchema: {
            type: 'object',
            properties: {
                spreadsheetId: { type: 'string', description: 'Spreadsheet ID' },
                range: { type: 'string', description: 'A1 range (e.g., Sheet1!A:C)' },
                values: { type: 'array', items: { type: 'array', items: {} }, description: '2D values array' },
                valueInputOption: { type: 'string', enum: ['RAW', 'USER_ENTERED'] },
            },
            required: ['spreadsheetId', 'range', 'values'],
        },
    },
    {
        name: 'create_spreadsheet',
        description: 'Create a new Google Spreadsheet',
        inputSchema: {
            type: 'object',
            properties: {
                title: { type: 'string', description: 'Spreadsheet title' },
                sheetTitle: { type: 'string', description: 'Initial sheet tab name' },
            },
            required: ['title'],
        },
    },
    // Slides tools
    {
        name: 'get_presentation',
        description: 'Get metadata and slides for a Google Slides presentation',
        inputSchema: {
            type: 'object',
            properties: {
                presentationId: { type: 'string', description: 'Presentation ID' },
            },
            required: ['presentationId'],
        },
    },
    {
        name: 'create_presentation',
        description: 'Create a new Google Slides presentation',
        inputSchema: {
            type: 'object',
            properties: {
                title: { type: 'string', description: 'Presentation title' },
            },
            required: ['title'],
        },
    },
    {
        name: 'create_slide',
        description: 'Create a slide in an existing presentation',
        inputSchema: {
            type: 'object',
            properties: {
                presentationId: { type: 'string', description: 'Presentation ID' },
                layout: { type: 'string', description: 'Layout enum, e.g. TITLE_AND_BODY' },
            },
            required: ['presentationId'],
        },
    },
    // People tools
    {
        name: 'list_contacts',
        description: 'List contacts from Google People',
        inputSchema: {
            type: 'object',
            properties: {
                pageSize: { type: 'number', description: 'Page size (default 50)' },
                pageToken: { type: 'string', description: 'Pagination token' },
            },
        },
    },
    {
        name: 'search_contacts',
        description: 'Search contacts by name/email/phone',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'Search query' },
                pageSize: { type: 'number', description: 'Page size (default 20)' },
            },
            required: ['query'],
        },
    },
    {
        name: 'create_contact',
        description: 'Create a contact in Google People',
        inputSchema: {
            type: 'object',
            properties: {
                givenName: { type: 'string', description: 'First name' },
                familyName: { type: 'string', description: 'Last name' },
                email: { type: 'string', description: 'Email address' },
                phone: { type: 'string', description: 'Phone number' },
                company: { type: 'string', description: 'Company name' },
            },
            required: ['givenName'],
        },
    },
    {
        name: 'get_contact',
        description: 'Get a contact by People resource name',
        inputSchema: {
            type: 'object',
            properties: {
                resourceName: { type: 'string', description: 'Resource name like people/c123456789' },
            },
            required: ['resourceName'],
        },
    },
    // Chat tools
    {
        name: 'list_spaces',
        description: 'List Google Chat spaces (named spaces, group chats and DMs) the user is a member of. DMs are only listed once a message was sent. For DM spaces the peer display name is resolved automatically (dmPeer).',
        inputSchema: {
            type: 'object',
            properties: {
                pageSize: { type: 'number', description: 'Maximum number of spaces to return (default 100, max 1000)' },
                pageToken: { type: 'string', description: 'Pagination token from a previous list_spaces call' },
                filter: { type: 'string', description: 'Optional filter, e.g. space_type = "SPACE" (valid values SPACE, GROUP_CHAT, DIRECT_MESSAGE, combinable with OR)' },
                includeDmPeers: { type: 'boolean', description: 'Resolve the other person for DM spaces (default true; costs one membership call per DM)' },
            },
        },
    },
    {
        name: 'get_space',
        description: 'Get details of one Google Chat space, including the peer name for a DM',
        inputSchema: {
            type: 'object',
            properties: {
                space: { type: 'string', description: 'Space resource name, e.g. spaces/AAAAAAA' },
            },
            required: ['space'],
        },
    },
    {
        name: 'list_messages',
        description: 'List messages in a Google Chat space, newest first by default. Use since/until (RFC 3339 timestamps) to narrow the window, or thread to read one thread. Message names and thread names can be passed back to get_message and send_message.',
        inputSchema: {
            type: 'object',
            properties: {
                space: { type: 'string', description: 'Space resource name, e.g. spaces/AAAAAAA' },
                pageSize: { type: 'number', description: 'Maximum number of messages to return (default 50, max 1000)' },
                pageToken: { type: 'string', description: 'Pagination token from a previous list_messages call' },
                order: { type: 'string', enum: ['desc', 'asc'], description: 'Order by create time (default desc = newest first; asc starts from the earliest available history and some spaces return an empty first page)' },
                since: { type: 'string', description: 'Only messages created after this RFC 3339 timestamp (e.g. 2026-11-01T00:00:00Z)' },
                until: { type: 'string', description: 'Only messages created before this RFC 3339 timestamp' },
                thread: { type: 'string', description: 'Restrict to one thread: spaces/{space}/threads/{thread} or just the thread id' },
                showDeleted: { type: 'boolean', description: 'Include deleted messages (content unavailable, default false)' },
            },
            required: ['space'],
        },
    },
    {
        name: 'get_message',
        description: 'Get one Google Chat message by its resource name',
        inputSchema: {
            type: 'object',
            properties: {
                name: { type: 'string', description: 'Message resource name, e.g. spaces/AAAAAAA/messages/BBBBBBBBB.BBBBBBBBBBB' },
            },
            required: ['name'],
        },
    },
    {
        name: 'send_message',
        description: 'Send a text message to a Google Chat space the user is a member of (the message is attributed to the user). Pass thread to reply in a thread; threads fall back to a new thread if not found.',
        inputSchema: {
            type: 'object',
            properties: {
                space: { type: 'string', description: 'Space resource name, e.g. spaces/AAAAAAA' },
                text: { type: 'string', description: 'Message text (max 32000 bytes)' },
                thread: { type: 'string', description: 'Optional thread to reply in: spaces/{space}/threads/{thread} or just the thread id' },
            },
            required: ['space', 'text'],
        },
    },
    {
        name: 'list_members',
        description: 'List members of a Google Chat space',
        inputSchema: {
            type: 'object',
            properties: {
                space: { type: 'string', description: 'Space resource name, e.g. spaces/AAAAAAA' },
                pageSize: { type: 'number', description: 'Maximum number of memberships to return (default 100, max 1000)' },
                pageToken: { type: 'string', description: 'Pagination token from a previous list_members call' },
                filter: { type: 'string', description: 'Optional filter, e.g. member.type = "HUMAN" or role = "ROLE_MANAGER"' },
                showGroups: { type: 'boolean', description: 'Also return Google Group memberships (default false)' },
                showInvited: { type: 'boolean', description: 'Also return invited memberships (default false)' },
            },
            required: ['space'],
        },
    },
    {
        name: 'auth_link',
        description: 'Check Google Workspace auth status and, when re-authentication is needed, get the consent link the user must open in their browser. Render the link in your reply as a clickable markdown link.',
        inputSchema: {
            type: 'object',
            properties: {},
        },
    },
];
async function main() {
    console.error('Starting Google Workspace MCP Server...');
    let allToolsPromise = null;
    const getAllTools = async () => {
        if (!allToolsPromise) {
            // A failed auth attempt (expired token, missing scopes) must not be
            // cached: the retry that follows the user's re-consent has to rebuild.
            allToolsPromise = (async () => {
                const auth = await getAuthenticatedClient();
                console.error('Authentication successful!');
                const gmailTools = registerGmailTools(auth);
                const calendarTools = registerCalendarTools(auth);
                const driveTools = registerDriveTools(auth);
                const docsTools = registerDocsTools(auth);
                const sheetsTools = registerSheetsTools(auth);
                const slidesTools = registerSlidesTools(auth);
                const peopleTools = registerPeopleTools(auth);
                const chatTools = registerChatTools(auth);
                return {
                    ...gmailTools,
                    ...calendarTools,
                    ...driveTools,
                    ...docsTools,
                    ...sheetsTools,
                    ...slidesTools,
                    ...peopleTools,
                    ...chatTools,
                };
            })().catch((error) => {
                allToolsPromise = null;
                throw error;
            });
        }
        return allToolsPromise;
    };
    // Create MCP server
    const server = new Server({
        name: SERVER_NAME,
        version: SERVER_VERSION,
    }, {
        capabilities: {
            tools: {},
        },
    });
    // Handle list_tools request
    server.setRequestHandler(ListToolsRequestSchema, async () => {
        return {
            tools: TOOL_DEFINITIONS,
        };
    });
    // Handle call_tool request
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
        const { name, arguments: args } = request.params;
        // auth_link runs before getAllTools: it must work precisely when auth is
        // broken (getAllTools would reject) and never blocks on interactive flows.
        if (name === 'auth_link') {
            const status = await getAuthStatus();
            const text = status.status === 'reauth_required'
                ? JSON.stringify({ ...status, instruction: 'Ask the user to open this link in their browser and complete Google sign-in, then retry the request. Render the link in your reply as a clickable markdown link like [Re-authenticate Google Workspace](<link>).' }, null, 2)
                : JSON.stringify(status, null, 2);
            return { content: [{ type: 'text', text }] };
        }
        try {
            const allTools = await getAllTools();
            const tool = allTools[name];
            if (!tool) {
                throw new Error(`Unknown tool: ${name}`);
            }
            const result = await tool(args || {});
            // Tools can request image embedding via a private `_embed_images` key:
            // it is stripped from the JSON text block and re-emitted as MCP image
            // content so multimodal clients (e.g. opencode) attach the images to the
            // model context the same way as chat-uploaded images.
            const embedded = Array.isArray(result?._embed_images) ? result._embed_images : [];
            const payload = embedded.length ? { ...result, _embed_images: undefined } : result;
            const content = [
                {
                    type: 'text',
                    text: JSON.stringify(payload, null, 2),
                },
                ...embedded
                    .filter(image => image?.data && image?.mimeType)
                    .map(image => ({ type: 'image', data: image.data, mimeType: image.mimeType })),
            ];
            return { content };
        }
        catch (error) {
            return {
                content: [
                    {
                        type: 'text',
                        text: `Error: ${error.message}`,
                    },
                ],
                isError: true,
            };
        }
    });
    // Start server with stdio transport
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error('Google Workspace MCP Server is running!');
}
main().catch((error) => {
    console.error('Fatal error:', error);
    process.exit(1);
});
//# sourceMappingURL=index.js.map