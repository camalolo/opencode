import { google } from 'googleapis';

// Google Docs has no per-field edit endpoints: every mutation goes through
// documents.batchUpdate with UTF-16 indices into a segment (the body, or a
// header/footer/footnote). Those indices shift on every mutation, so text
// anchors are resolved against one pre-edit snapshot and the generated
// requests are emitted highest-index-first. Two API details drive the code:
//   - proto3 JSON omits an index of 0, so a missing startIndex means 0.
//     Body content starts at 1 (an implicit leading section break covers
//     [0,1)); headers, footers and footnotes start at 0.
//   - insertText inherits the style of the character *preceding* the
//     insertion index. A replacement is therefore "insert at the match end,
//     then delete the original range": the new text inherits the replaced
//     text's last-character style and shifts into the match's place.
//   - anchors match the live document text: soft line breaks are U+000B,
//     quotes are plain characters. Exports render soft breaks as \n and
//     entity-encode quotes, so strings rebuilt from an export may not match.
//     normalizeWhitespace maps U+000B to \n length-preserving, so every
//     index stays exact.

const MAX_ELEMENTS = 1000;
const MAX_PARA_TEXT = 400;
const MAX_CELL_TEXT = 200;
const MAX_MATCH_TEXT = 200;
const MAX_CONTEXT = 240;
const MAX_MATCHES = 200;
const MAX_OPS = 100;
const MAX_BATCH_REQUESTS = 500;

function clamp(text, max) {
    const value = text || '';
    return value.length <= max ? value : value.slice(0, max - 1) + '…';
}

function flattenTabs(tabs, level = 0, out = []) {
    for (const tab of tabs || []) {
        out.push({ tabId: tab.tabId, title: tab.title, level, documentTab: tab.documentTab });
        flattenTabs(tab.childTabs, level + 1, out);
    }
    return out;
}

async function loadDocument(docs, documentId, tabId) {
    const response = await docs.documents.get({ documentId, includeTabsContent: true });
    const doc = response.data;
    let tabs = flattenTabs(doc.tabs);
    if (!tabs.length) {
        // Fallback for a response without the tab structure: the legacy
        // top-level fields hold the first tab's content.
        tabs = [{
                tabId: undefined,
                title: doc.title,
                level: 0,
                documentTab: {
                    body: doc.body,
                    headers: doc.headers,
                    footers: doc.footers,
                    footnotes: doc.footnotes,
                    inlineObjects: doc.inlineObjects,
                    namedRanges: doc.namedRanges,
                },
            }];
    }
    const tab = tabId
        ? tabs.find((candidate) => candidate.tabId === tabId)
        : tabs.find((candidate) => candidate.documentTab) || tabs[0];
    if (!tab) {
        const available = tabs.map((candidate) => `${candidate.title} (${candidate.tabId})`).join(', ');
        throw new Error(`Tab "${tabId}" not found. Available tabs: ${available || 'none'}`);
    }
    if (!tab.documentTab) throw new Error(`Tab "${tab.title}" (${tab.tabId}) has no document content`);
    return { doc, tabs, tab };
}

function documentSegments(tab) {
    const documentTab = tab.documentTab;
    const segments = [];
    if (documentTab.body) segments.push({ segmentId: null, type: 'body', elements: documentTab.body.content || [] });
    for (const [id, header] of Object.entries(documentTab.headers || {})) {
        segments.push({ segmentId: id, type: 'header', elements: header.content || [] });
    }
    for (const [id, footer] of Object.entries(documentTab.footers || {})) {
        segments.push({ segmentId: id, type: 'footer', elements: footer.content || [] });
    }
    for (const [id, footnote] of Object.entries(documentTab.footnotes || {})) {
        segments.push({ segmentId: id, type: 'footnote', elements: footnote.content || [] });
    }
    return segments;
}

function segmentEndIndex(segment) {
    return segment.elements.at(-1)?.endIndex ?? 1;
}

function segmentMinIndex(segment) {
    return segment.type === 'body' ? 1 : 0;
}

// Flattens the text-bearing runs of a structural element list, recursing into
// tables and table-of-contents entries. Inline objects and footnote references
// become marker runs so the concatenated text stays index-aligned with the
// document; markers are not intended as search anchors.
function collectRuns(elements) {
    const runs = [];
    const walk = (items) => {
        for (const element of items) {
            if (element.paragraph) {
                for (const child of element.paragraph.elements || []) {
                    const start = child.startIndex ?? 0;
                    if (child.textRun) {
                        runs.push({ text: child.textRun.content || '', start, end: child.endIndex, style: child.textRun.textStyle });
                    } else if (child.inlineObjectElement) {
                        runs.push({ text: `[image:${child.inlineObjectElement.inlineObjectId}]`, start, end: child.endIndex });
                    } else if (child.footnoteReference) {
                        runs.push({ text: `[^${child.footnoteReference.footnoteId}]`, start, end: child.endIndex });
                    }
                }
            } else if (element.table) {
                for (const row of element.table.tableRows || []) {
                    for (const cell of row.tableCells || []) walk(cell.content || []);
                }
            } else if (element.tableOfContents) {
                walk(element.tableOfContents.content || []);
            }
        }
    };
    walk(elements);
    return runs;
}

function collectParagraphs(elements) {
    const paragraphs = [];
    const walk = (items) => {
        for (const element of items) {
            if (element.paragraph) {
                paragraphs.push({ start: element.startIndex ?? 0, end: element.endIndex });
            } else if (element.table) {
                for (const row of element.table.tableRows || []) {
                    for (const cell of row.tableCells || []) walk(cell.content || []);
                }
            } else if (element.tableOfContents) {
                walk(element.tableOfContents.content || []);
            }
        }
    };
    walk(elements);
    return paragraphs;
}

function buildSearchable(segment, normalizeWhitespace = false) {
    const runs = collectRuns(segment.elements);
    const offsets = [];
    let text = '';
    for (const run of runs) {
        // U+000B -> \n is 1:1 in UTF-16, so offset/index math stays exact.
        const content = normalizeWhitespace ? run.text.replace(/\u000b/g, '\n') : run.text;
        offsets.push(text.length);
        text += content;
    }
    return { runs, offsets, text };
}

function docIndexForOffset(searchable, offset) {
    let low = 0;
    let high = searchable.runs.length - 1;
    let found = -1;
    while (low <= high) {
        const mid = (low + high) >> 1;
        if (searchable.offsets[mid] <= offset) {
            found = mid;
            low = mid + 1;
        } else {
            high = mid - 1;
        }
    }
    if (found < 0) return null;
    const run = searchable.runs[found];
    const delta = offset - searchable.offsets[found];
    if (delta > run.text.length) return null;
    return run.start + delta;
}

function escapeLiteral(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compileMatcher(query, regex, matchCase) {
    const source = regex ? query : escapeLiteral(query);
    let pattern;
    try {
        pattern = new RegExp(source, matchCase ? 'g' : 'gi');
    } catch (error) {
        throw new Error(`Invalid regex "${query}": ${error.message}`);
    }
    return (text, from) => {
        pattern.lastIndex = from;
        const match = pattern.exec(text);
        if (!match || match[0].length === 0) return null;
        return { offset: match.index, length: match[0].length };
    };
}

// Non-overlapping matches, left to right. A zero-length regex match ends the
// scan instead of looping forever.
function findMatches(searchable, matcher) {
    const matches = [];
    let from = 0;
    while (from <= searchable.text.length) {
        const hit = matcher(searchable.text, from);
        if (!hit) break;
        matches.push(hit);
        from = hit.offset + hit.length;
    }
    return matches;
}

function contextWindow(text, offset, length, max = MAX_CONTEXT) {
    if (text.length <= max) return text;
    const lead = Math.max(0, Math.floor((max - length) / 2));
    let start = Math.max(0, offset - lead);
    let end = start + max;
    if (end > text.length) {
        end = text.length;
        start = Math.max(0, end - max);
    }
    return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

function offsetForDocIndex(searchable, index) {
    for (let i = searchable.runs.length - 1; i >= 0; i--) {
        const run = searchable.runs[i];
        if (index >= run.start && index <= run.end) return searchable.offsets[i] + (index - run.start);
    }
    return searchable.text.length;
}

function rgbToHex(rgb) {
    const channel = (value) => Math.round((value ?? 0) * 255).toString(16).padStart(2, '0');
    return `#${channel(rgb.red)}${channel(rgb.green)}${channel(rgb.blue)}`;
}

function describeTextStyle(style) {
    if (!style) return undefined;
    const described = {};
    for (const key of ['bold', 'italic', 'underline', 'strikethrough', 'baselineOffset']) {
        if (style[key] != null) described[key] = style[key];
    }
    if (style.fontSize?.magnitude != null) described.fontSize = style.fontSize.magnitude;
    if (style.weightedFontFamily?.fontFamily) described.fontFamily = style.weightedFontFamily.fontFamily;
    if (style.foregroundColor?.color?.rgbColor) described.foreground = rgbToHex(style.foregroundColor.color.rgbColor);
    if (style.backgroundColor?.color?.rgbColor) described.background = rgbToHex(style.backgroundColor.color.rgbColor);
    if (style.link?.url) described.link = style.link.url;
    return Object.keys(described).length ? described : undefined;
}

function hexToOptionalColor(value, field) {
    const match = typeof value === 'string' && value.match(/^#?([0-9a-f]{3}|[0-9a-f]{6})$/i);
    if (!match) throw new Error(`style.${field} must be a hex color like "#FF6600" (got ${JSON.stringify(value)})`);
    const hex = match[1].length === 3 ? match[1].split('').map((char) => char + char).join('') : match[1];
    return {
        color: {
            rgbColor: {
                red: parseInt(hex.slice(0, 2), 16) / 255,
                green: parseInt(hex.slice(2, 4), 16) / 255,
                blue: parseInt(hex.slice(4, 6), 16) / 255,
            },
        },
    };
}

function buildTextStyle(style, label) {
    if (!style || typeof style !== 'object') throw new Error(`${label}: style requires an object with at least one text style property`);
    const textStyle = {};
    const fields = [];
    for (const key of ['bold', 'italic', 'underline', 'strikethrough']) {
        if (style[key] !== undefined) {
            textStyle[key] = Boolean(style[key]);
            fields.push(key);
        }
    }
    if (style.baselineOffset !== undefined) {
        if (!['NONE', 'SUPERSCRIPT', 'SUBSCRIPT'].includes(style.baselineOffset)) {
            throw new Error(`${label}: style.baselineOffset must be NONE, SUPERSCRIPT or SUBSCRIPT`);
        }
        textStyle.baselineOffset = style.baselineOffset;
        fields.push('baselineOffset');
    }
    if (style.fontSize !== undefined) {
        const magnitude = Number(style.fontSize);
        if (!Number.isFinite(magnitude) || magnitude <= 0) throw new Error(`${label}: style.fontSize must be a positive number of points`);
        textStyle.fontSize = { magnitude, unit: 'PT' };
        fields.push('fontSize');
    }
    if (style.fontFamily !== undefined) {
        if (typeof style.fontFamily !== 'string' || !style.fontFamily) throw new Error(`${label}: style.fontFamily must be a non-empty string`);
        textStyle.weightedFontFamily = { fontFamily: style.fontFamily };
        fields.push('weightedFontFamily');
    }
    if (style.foreground !== undefined) {
        textStyle.foregroundColor = hexToOptionalColor(style.foreground, 'foreground');
        fields.push('foregroundColor');
    }
    if (style.background !== undefined) {
        textStyle.backgroundColor = hexToOptionalColor(style.background, 'background');
        fields.push('backgroundColor');
    }
    if (style.link !== undefined) {
        if (typeof style.link !== 'string' || !/^https?:\/\//i.test(style.link)) throw new Error(`${label}: style.link must be an http(s) URL`);
        textStyle.link = { url: style.link };
        fields.push('link');
    }
    if (!fields.length) {
        throw new Error(`${label}: style needs at least one of bold, italic, underline, strikethrough, fontSize, fontFamily, foreground, background, link, baselineOffset`);
    }
    return { textStyle, fields: fields.join(',') };
}

function renderElements(elements) {
    const out = [];
    const walk = (items) => {
        for (const element of items) {
            if (element.paragraph) {
                let text = collectRuns([element]).map((run) => run.text).join('');
                if (text && !text.endsWith('\n')) text += '\n';
                out.push(text);
            } else if (element.table) {
                const rows = (element.table.tableRows || []).map((row) =>
                    (row.tableCells || []).map((cell) =>
                        collectRuns(cell.content || []).map((run) => run.text).join('').trim().replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ')));
                if (rows.length) {
                    const lines = rows.map((cells) => `| ${cells.join(' | ')} |`);
                    lines.splice(1, 0, `| ${Array(rows[0].length).fill('---').join(' | ')} |`);
                    out.push(lines.join('\n') + '\n');
                }
            } else if (element.tableOfContents) {
                out.push('[table of contents]\n');
            } else if (element.sectionBreak) {
                out.push('\n');
            }
        }
    };
    walk(elements);
    return out.join('');
}

function locationFields(index, segment, tabId) {
    return { index, segmentId: segment.segmentId || undefined, tabId: tabId || undefined };
}

function rangeFields(startIndex, endIndex, segment, tabId) {
    return { startIndex, endIndex, segmentId: segment.segmentId || undefined, tabId: tabId || undefined };
}

function endOfSegmentFields(segment, tabId) {
    return { segmentId: segment.segmentId || undefined, tabId: tabId || undefined };
}

export function registerDocsTools(auth) {
    const docs = google.docs({ version: 'v1', auth });
    return {
        get_doc: async (args) => {
            const { documentId, tabId, includeStyles = false, includeRuns = false } = args;
            const textLimit = args.maxTextLength == null
                ? MAX_PARA_TEXT
                : (args.maxTextLength === -1 ? Number.POSITIVE_INFINITY : Number(args.maxTextLength));
            if (textLimit !== Number.POSITIVE_INFINITY && (!Number.isFinite(textLimit) || textLimit <= 0)) {
                throw new Error('maxTextLength must be a positive number of characters, or -1 for unlimited');
            }
            const cellTextLimit = args.maxTextLength == null ? MAX_CELL_TEXT : textLimit;
            const { doc, tabs, tab } = await loadDocument(docs, documentId, tabId);
            const documentTab = tab.documentTab;
            const elements = [];
            let truncated = false;
            for (const element of documentTab.body?.content || []) {
                if (elements.length >= MAX_ELEMENTS) {
                    truncated = true;
                    break;
                }
                if (element.paragraph) {
                    const runs = collectRuns([element]);
                    const text = runs.map((run) => run.text).join('');
                    const paragraph = {
                        kind: 'paragraph',
                        startIndex: element.startIndex ?? 0,
                        endIndex: element.endIndex,
                        style: element.paragraph.paragraphStyle?.namedStyleType,
                        text: clamp(text, textLimit),
                    };
                    if (text.length > textLimit) {
                        paragraph.truncated = true;
                        paragraph.textLength = text.length;
                    }
                    if (includeRuns) {
                        paragraph.runs = runs.map((run) => ({
                            startIndex: run.start,
                            endIndex: run.end,
                            text: clamp(run.text, textLimit),
                            ...(run.style ? { style: describeTextStyle(run.style) } : {}),
                        }));
                    }
                    if (element.paragraph.bullet) {
                        paragraph.list = {
                            listId: element.paragraph.bullet.listId,
                            nestingLevel: element.paragraph.bullet.nestingLevel || 0,
                        };
                    }
                    elements.push(paragraph);
                } else if (element.table) {
                    const cells = [];
                    for (const [rowIndex, row] of (element.table.tableRows || []).entries()) {
                        for (const [columnIndex, cell] of (row.tableCells || []).entries()) {
                            const text = collectRuns(cell.content || []).map((run) => run.text).join('').trim();
                            const cellReport = {
                                row: rowIndex,
                                column: columnIndex,
                                startIndex: cell.startIndex ?? 0,
                                endIndex: cell.endIndex,
                                text: clamp(text, cellTextLimit),
                            };
                            if (text.length > cellTextLimit) {
                                cellReport.truncated = true;
                                cellReport.textLength = text.length;
                            }
                            cells.push(cellReport);
                        }
                    }
                    elements.push({
                        kind: 'table',
                        startIndex: element.startIndex ?? 0,
                        endIndex: element.endIndex,
                        rows: element.table.rows,
                        columns: element.table.columns,
                        cells,
                    });
                } else if (element.tableOfContents) {
                    elements.push({ kind: 'tableOfContents', startIndex: element.startIndex ?? 0, endIndex: element.endIndex });
                } else if (element.sectionBreak) {
                    elements.push({ kind: 'sectionBreak', startIndex: element.startIndex ?? 0, endIndex: element.endIndex });
                }
            }
            const result = {
                documentId: doc.documentId,
                title: doc.title,
                revisionId: doc.revisionId,
                tabs: tabs.map((entry) => ({ tabId: entry.tabId, title: entry.title, level: entry.level })),
                currentTabId: tab.tabId,
                bodyEndIndex: segmentEndIndex({ elements: documentTab.body?.content || [] }),
                elements,
            };
            if (truncated) result.truncated = `elements capped at ${MAX_ELEMENTS}`;
            const otherSegments = documentSegments(tab).filter((segment) => segment.type !== 'body');
            if (otherSegments.length) {
                result.segments = otherSegments.map((segment) => ({
                    segmentId: segment.segmentId,
                    type: segment.type,
                    startIndex: segmentMinIndex(segment),
                    endIndex: segmentEndIndex(segment),
                    text: clamp(collectRuns(segment.elements).map((run) => run.text).join('').trim(), MAX_PARA_TEXT),
                }));
            }
            const namedRanges = documentTab.namedRanges || {};
            if (Object.keys(namedRanges).length) {
                result.namedRanges = Object.entries(namedRanges).map(([name, namedRange]) => ({
                    name,
                    ranges: (namedRange.ranges || []).map((range) => ({
                        segmentId: range.segmentId || undefined,
                        startIndex: range.startIndex,
                        endIndex: range.endIndex,
                    })),
                }));
            }
            const inlineObjects = documentTab.inlineObjects || {};
            if (Object.keys(inlineObjects).length) {
                result.inlineObjects = Object.entries(inlineObjects).map(([id, inlineObject]) => {
                    const embedded = inlineObject.inlineObjectProperties?.embeddedObject;
                    return { inlineObjectId: id, title: embedded?.title, description: embedded?.description };
                });
            }
            if (includeStyles) {
                result.documentStyle = doc.documentStyle;
                result.sectionStyle = documentTab.sectionStyle;
            }
            return result;
        },
        find_doc_text: async (args) => {
            const { documentId, query, regex = false, matchCase = false, tabId, normalizeWhitespace = false } = args;
            if (typeof query !== 'string' || !query.length) throw new Error('query: non-empty string required');
            const maxResults = Math.max(1, Math.min(MAX_MATCHES, Number(args.maxResults) || 20));
            const matcher = compileMatcher(query, Boolean(regex), Boolean(matchCase));
            const { doc, tab } = await loadDocument(docs, documentId, tabId);
            const matches = [];
            let total = 0;
            for (const segment of documentSegments(tab)) {
                const searchable = buildSearchable(segment, Boolean(normalizeWhitespace));
                const paragraphs = collectParagraphs(segment.elements);
                let occurrence = 0;
                for (const hit of findMatches(searchable, matcher)) {
                    occurrence += 1;
                    total += 1;
                    if (matches.length >= maxResults) continue;
                    const startIndex = docIndexForOffset(searchable, hit.offset);
                    const endIndex = docIndexForOffset(searchable, hit.offset + hit.length);
                    if (startIndex == null || endIndex == null) continue;
                    const paragraph = paragraphs.find((candidate) => candidate.start <= startIndex && endIndex <= candidate.end)
                        || paragraphs.find((candidate) => candidate.start <= startIndex && startIndex < candidate.end);
                    matches.push({
                        segmentId: segment.segmentId || undefined,
                        segmentType: segment.type,
                        occurrence,
                        startIndex,
                        endIndex,
                        text: clamp(searchable.text.slice(hit.offset, hit.offset + hit.length), MAX_MATCH_TEXT),
                        paragraphStartIndex: paragraph?.start,
                        paragraphEndIndex: paragraph?.end,
                        context: contextWindow(searchable.text, hit.offset, hit.length),
                    });
                }
            }
            return {
                documentId: doc.documentId,
                title: doc.title,
                tabId: tab.tabId,
                tabTitle: tab.title,
                query,
                regex: Boolean(regex),
                matchCase: Boolean(matchCase),
                normalizeWhitespace: Boolean(normalizeWhitespace),
                totalMatches: total,
                returned: matches.length,
                truncated: total > matches.length,
                matches,
            };
        },
        edit_doc: async (args) => {
            const { documentId, tabId, requiredRevisionId, operations, dryRun = false, normalizeWhitespace = false } = args;
            const onMissing = args.onMissing == null ? 'error' : args.onMissing;
            if (!['error', 'warn', 'skip'].includes(onMissing)) {
                throw new Error(`onMissing must be "error", "warn" or "skip" (got ${JSON.stringify(args.onMissing)})`);
            }
            if (!Array.isArray(operations) || operations.length === 0) throw new Error('operations: non-empty array required');
            if (operations.length > MAX_OPS) throw new Error(`operations: at most ${MAX_OPS} per call`);
            const { tab } = await loadDocument(docs, documentId, tabId);
            const segments = documentSegments(tab);
            const searchables = new Map();
            const units = [];
            const applied = [];
            const missing = [];
            const resolved = [];

            const segmentLabel = (segment) => (segment.segmentId ? `${segment.type} (${segment.segmentId})` : segment.type);
            const pickSegment = (segmentId) => {
                if (!segmentId) return segments[0];
                const segment = segments.find((candidate) => candidate.segmentId === segmentId);
                if (!segment) {
                    throw new Error(`segmentId "${segmentId}" not found in tab "${tab.title}". get_doc lists segments and find_doc_text tags matches with their segmentId.`);
                }
                return segment;
            };
            const searchableFor = (segment) => {
                const key = segment.segmentId || 'body';
                if (!searchables.has(key)) searchables.set(key, buildSearchable(segment, Boolean(normalizeWhitespace)));
                return searchables.get(key);
            };
            const anchoredRanges = (segment, find, occurrence, matchCase, label) => {
                if (typeof find !== 'string' || !find.length) throw new Error('anchor requires a non-empty "find" string');
                const searchable = searchableFor(segment);
                const hits = findMatches(searchable, compileMatcher(find, false, Boolean(matchCase)));
                if (!hits.length) {
                    if (onMissing === 'error') throw new Error(`No match for "${find}" in ${segmentLabel(segment)}${label ? ` (${label})` : ''}`);
                    if (onMissing === 'warn') missing.push({ operation: label, find, segment: segmentLabel(segment) });
                    return [];
                }
                const wanted = occurrence == null ? 1 : occurrence;
                let picked = hits;
                if (wanted !== 'all') {
                    if (!Number.isInteger(wanted) || wanted < 1) throw new Error(`occurrence must be a positive integer or "all" (got ${JSON.stringify(wanted)})`);
                    if (wanted > hits.length) throw new Error(`Only ${hits.length} match(es) for "${find}" in ${segmentLabel(segment)}; occurrence ${wanted} requested`);
                    picked = [hits[wanted - 1]];
                }
                return picked.map((hit) => {
                    const start = docIndexForOffset(searchable, hit.offset);
                    const end = docIndexForOffset(searchable, hit.offset + hit.length);
                    if (start == null || end == null) throw new Error(`Cannot map match for "${find}" to document indices`);
                    return {
                        start,
                        end,
                        startOffset: offsetForDocIndex(searchable, start),
                        endOffset: offsetForDocIndex(searchable, end),
                        text: searchable.text.slice(hit.offset, hit.offset + hit.length),
                    };
                });
            };
            const assertIndexFree = (index) => {
                for (const unit of units) {
                    if (unit.deleteRange && unit.deleteRange.start <= index && index < unit.deleteRange.end) {
                        throw new Error(`insert at ${index} falls inside delete range ${unit.deleteRange.start}-${unit.deleteRange.end} of an earlier operation; split these edits into separate calls`);
                    }
                }
            };
            const assertRangeFree = (range) => {
                for (const unit of units) {
                    if (!unit.deleteRange) continue;
                    const other = unit.deleteRange;
                    if (range.start < other.end && other.start < range.end) {
                        throw new Error(`range ${range.start}-${range.end} overlaps range ${other.start}-${other.end} of an earlier operation; merge them or split these edits into separate calls`);
                    }
                }
            };
            const targetRanges = (segment, target, defaultOccurrence, label) => {
                if (!target || typeof target !== 'object') throw new Error(`${label}: target required ({startIndex,endIndex} or {find, ...})`);
                if (typeof target.find === 'string') {
                    return anchoredRanges(segment, target.find, target.occurrence == null ? defaultOccurrence : target.occurrence, target.matchCase, label);
                }
                if (!Number.isInteger(target.startIndex) || !Number.isInteger(target.endIndex)) {
                    throw new Error(`${label}: target needs integer startIndex and endIndex, or a {find} anchor`);
                }
                const searchable = searchableFor(segment);
                const startOffset = offsetForDocIndex(searchable, target.startIndex);
                const endOffset = offsetForDocIndex(searchable, target.endIndex);
                return [{
                    start: target.startIndex,
                    end: target.endIndex,
                    startOffset,
                    endOffset,
                    text: searchable.text.slice(startOffset, endOffset),
                }];
            };
            const matchList = (ranges) => ranges.map((range) => ({ startIndex: range.start, endIndex: range.end, text: clamp(range.text, 60) }));
            const diffFor = (original, sim) => {
                const lead = 60;
                const tail = 60;
                const before = original.slice(Math.max(0, sim.atOffset - lead), sim.atOffset);
                const removed = original.slice(sim.atOffset, sim.endOffset);
                const after = original.slice(sim.endOffset, sim.endOffset + tail);
                return `${before.length === lead ? '…' : ''}${before}${removed ? `[-${clamp(removed, 80)}+]` : ''}${sim.insertText ? `[+${clamp(sim.insertText, 120)}]` : ''}${after}${after.length === tail ? '…' : ''}`;
            };

            operations.forEach((op, opIndex) => {
                const label = `operation ${opIndex + 1} (${op && op.op})`;
                if (!op || typeof op !== 'object') throw new Error(`${label}: operation must be an object`);
                const segment = pickSegment(op.segmentId);
                const segmentEnd = segmentEndIndex(segment);
                const min = segmentMinIndex(segment);
                const segKey = segment.segmentId || 'body';
                const record = (entry, sims) => resolved.push({ index: opIndex + 1, segKey, sims, entry });

                if (op.op === 'insert') {
                    if (typeof op.text !== 'string' || !op.text.length) throw new Error(`${label}: insert requires non-empty "text"`);
                    const at = op.at !== undefined ? op.at : (op.index != null ? { index: op.index } : 'end');
                    const searchable = searchableFor(segment);
                    if (at === 'end') {
                        const sim = { segKey, atOffset: searchable.text.length, endOffset: searchable.text.length, insertText: op.text };
                        units.push({ sortIndex: Infinity, requests: [{ insertText: { text: op.text, endOfSegmentLocation: endOfSegmentFields(segment, tabId) } }], sim });
                        record({ op: 'insert', at: 'end', addedCharacters: op.text.length }, [sim]);
                        applied.push({ op: 'insert', at: 'end', characters: op.text.length });
                        return;
                    }
                    let index;
                    if (at === 'start') index = min;
                    else if (typeof at === 'number') index = at;
                    else if (at && typeof at === 'object' && typeof at.index === 'number') index = at.index;
                    else if (at && typeof at === 'object' && typeof at.find === 'string') {
                        const [range] = anchoredRanges(segment, at.find, at.occurrence, at.matchCase, label);
                        if (!range) return;
                        index = at.position === 'after' ? range.end : range.start;
                    } else {
                        throw new Error(`${label}: invalid "at"; use "start", "end", {index} or {find, position}`);
                    }
                    if (!Number.isInteger(index) || index < min || index > segmentEnd - 1) {
                        throw new Error(`${label}: insert index ${index} out of range (valid: ${min}..${segmentEnd - 1} for the ${segment.type})`);
                    }
                    assertIndexFree(index);
                    const atOffset = offsetForDocIndex(searchable, index);
                    const sim = { segKey, atOffset, endOffset: atOffset, insertText: op.text };
                    units.push({ sortIndex: index, requests: [{ insertText: { text: op.text, location: locationFields(index, segment, tabId) } }], sim });
                    record({ op: 'insert', at: index, addedCharacters: op.text.length }, [sim]);
                    applied.push({ op: 'insert', index, characters: op.text.length });
                    return;
                }
                if (op.op === 'delete') {
                    const ranges = targetRanges(segment, op.target, 1, label);
                    if (!ranges.length) return;
                    for (const range of ranges) {
                        if (range.start < min || range.end <= range.start || range.end > segmentEnd - 1) {
                            throw new Error(`${label}: range ${range.start}-${range.end} out of bounds (deletable indices: ${min}..${segmentEnd - 1} for the ${segment.type})`);
                        }
                        assertRangeFree(range);
                        const sim = { segKey, atOffset: range.startOffset, endOffset: range.endOffset, insertText: '' };
                        units.push({ sortIndex: range.start, deleteRange: range, requests: [{ deleteContentRange: { range: rangeFields(range.start, range.end, segment, tabId) } }], sim });
                    }
                    record({ op: 'delete', matches: matchList(ranges), removedCharacters: ranges.reduce((sum, range) => sum + (range.end - range.start), 0) }, ranges.map((range) => ({ segKey, atOffset: range.startOffset, endOffset: range.endOffset, insertText: '' })));
                    applied.push({ op: 'delete', ranges: ranges.map((range) => `${range.start}-${range.end}`), count: ranges.length });
                    return;
                }
                if (op.op === 'replace') {
                    if (typeof op.find !== 'string' || !op.find.length) throw new Error(`${label}: replace requires a non-empty "find" string`);
                    if (typeof op.text !== 'string') throw new Error(`${label}: replace requires "text" (use "" to delete the matches)`);
                    const ranges = anchoredRanges(segment, op.find, op.occurrence == null ? 'all' : op.occurrence, op.matchCase, label);
                    if (!ranges.length) return;
                    for (const range of ranges) {
                        if (range.start < min || range.end > segmentEnd - 1) throw new Error(`${label}: match ${range.start}-${range.end} is out of editable bounds`);
                        assertRangeFree(range);
                        const requests = op.text.length
                            ? [
                                { insertText: { text: op.text, location: locationFields(range.end, segment, tabId) } },
                                { deleteContentRange: { range: rangeFields(range.start, range.end, segment, tabId) } },
                            ]
                            : [{ deleteContentRange: { range: rangeFields(range.start, range.end, segment, tabId) } }];
                        const sim = { segKey, atOffset: range.startOffset, endOffset: range.endOffset, insertText: op.text };
                        units.push({ sortIndex: range.start, deleteRange: range, requests, sim });
                    }
                    record({ op: 'replace', find: op.find, matches: matchList(ranges), addedCharacters: op.text.length * ranges.length }, ranges.map((range) => ({ segKey, atOffset: range.startOffset, endOffset: range.endOffset, insertText: op.text })));
                    applied.push({ op: 'replace', find: op.find, replaced: ranges.length });
                    return;
                }
                if (op.op === 'style') {
                    const built = buildTextStyle(op.style, label);
                    const ranges = targetRanges(segment, op.target, 'all', label);
                    if (!ranges.length) return;
                    for (const range of ranges) {
                        if (range.start < min || range.end <= range.start || range.end > segmentEnd - 1) {
                            throw new Error(`${label}: range ${range.start}-${range.end} out of bounds (styleable indices: ${min}..${segmentEnd - 1} for the ${segment.type})`);
                        }
                        assertRangeFree(range);
                        units.push({ sortIndex: range.start, requests: [{ updateTextStyle: { range: rangeFields(range.start, range.end, segment, tabId), textStyle: built.textStyle, fields: built.fields } }] });
                    }
                    record({ op: 'style', matches: matchList(ranges), style: built.textStyle, fields: built.fields });
                    applied.push({ op: 'style', styled: ranges.length, fields: built.fields });
                    return;
                }
                throw new Error(`${label}: unknown op; allowed: insert, delete, replace, style (use docs_batch_update for other request types)`);
            });

            if (dryRun) {
                const finalTextLengths = {};
                for (const [key, searchable] of searchables) {
                    let text = searchable.text;
                    const edits = units.filter((unit) => unit.sim && unit.sim.segKey === key).map((unit) => unit.sim);
                    edits.sort((left, right) => right.atOffset - left.atOffset);
                    for (const edit of edits) text = text.slice(0, edit.atOffset) + edit.insertText + text.slice(edit.endOffset);
                    finalTextLengths[key] = text.length;
                }
                const operationsReport = resolved.map((item) => {
                    const report = { index: item.index, ...item.entry };
                    if (item.sims.length) {
                        const original = searchables.get(item.segKey).text;
                        report.diffs = item.sims.slice(0, 3).map((sim) => diffFor(original, sim));
                        if (item.sims.length > 3) report.diffsTruncated = `${item.sims.length - 3} more diff(s) not shown`;
                    }
                    return report;
                });
                return {
                    dryRun: true,
                    documentId,
                    tabId: tab.tabId,
                    tabTitle: tab.title,
                    valid: true,
                    note: 'nothing was written; run again without dryRun to apply',
                    operations: operationsReport,
                    missing: missing.length ? missing : undefined,
                    finalTextLengths,
                };
            }

            if (!units.length) {
                return { documentId, tabId: tab.tabId, applied, missing: missing.length ? missing : undefined, requestCount: 0 };
            }
            units.sort((left, right) => right.sortIndex - left.sortIndex);
            const requests = units.flatMap((unit) => unit.requests);
            const requestBody = { requests };
            if (requiredRevisionId) requestBody.writeControl = { requiredRevisionId };
            await docs.documents.batchUpdate({ documentId, requestBody });
            return { documentId, tabId: tab.tabId, applied, missing: missing.length ? missing : undefined, requestCount: requests.length };
        },
        docs_batch_update: async (args) => {
            const { documentId, requests, requiredRevisionId } = args;
            if (!Array.isArray(requests) || requests.length === 0) throw new Error('requests: non-empty array required');
            if (requests.length > MAX_BATCH_REQUESTS) throw new Error(`requests: at most ${MAX_BATCH_REQUESTS} per call`);
            for (const request of requests) {
                if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('requests: every entry must be a Docs API request object');
            }
            const requestBody = { requests };
            if (requiredRevisionId) requestBody.writeControl = { requiredRevisionId };
            const response = await docs.documents.batchUpdate({ documentId, requestBody });
            return { documentId, requestCount: requests.length, replies: response.data.replies || [] };
        },
        read_doc_text: async (args) => {
            const { documentId, tabId, includeHeaders = false, includeFootnotes = false } = args;
            const { doc, tabs, tab } = await loadDocument(docs, documentId, tabId);
            const selected = tabId ? [tab] : tabs.filter((candidate) => candidate.documentTab);
            const sections = selected.map((entry) => {
                const documentTab = entry.documentTab;
                const body = renderElements(documentTab.body?.content || []);
                const extras = [];
                if (includeHeaders) {
                    for (const header of Object.values(documentTab.headers || {})) extras.push(`[header]\n${renderElements(header.content || []).trim()}`);
                    for (const footer of Object.values(documentTab.footers || {})) extras.push(`[footer]\n${renderElements(footer.content || []).trim()}`);
                }
                if (includeFootnotes) {
                    const footnotes = Object.entries(documentTab.footnotes || {});
                    if (footnotes.length) {
                        extras.push(`[footnotes]\n${footnotes.map(([id, footnote]) => `${id}: ${renderElements(footnote.content || []).trim()}`).join('\n')}`);
                    }
                }
                const text = [body.trim(), ...extras].filter(Boolean).join('\n\n');
                return selected.length > 1 ? `# ${entry.title}\n\n${text}` : text;
            });
            return { documentId: doc.documentId, title: doc.title, text: sections.join('\n\n').trim() };
        },
        create_doc: async (args) => {
            const { title, content } = args;
            const created = await docs.documents.create({
                requestBody: { title },
            });
            const documentId = created.data.documentId;
            if (content) {
                await docs.documents.batchUpdate({
                    documentId,
                    requestBody: {
                        requests: [
                            {
                                insertText: {
                                    location: { index: 1 },
                                    text: content,
                                },
                            },
                        ],
                    },
                });
            }
            return {
                documentId,
                title: created.data.title,
                url: `https://docs.google.com/document/d/${documentId}/edit`,
                status: 'created',
            };
        },
        append_doc_text: async (args) => {
            const { documentId, text, tabId } = args;
            await docs.documents.batchUpdate({
                documentId,
                requestBody: {
                    requests: [
                        {
                            insertText: {
                                text,
                                endOfSegmentLocation: tabId ? { tabId } : {},
                            },
                        },
                    ],
                },
            });
            return { documentId, status: 'appended' };
        },
    };
}
