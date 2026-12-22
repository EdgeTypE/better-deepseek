/**
 * Main BDS message parser.
 *
 * Parses raw message text and extracts:
 * - Control tags (LONG_WORK open/close)
 * - Renderable tool blocks (HTML, LaTeX, Python)
 * - create_file entries
 * - memory_write entries
 * - Sanitized visible text
 */

import {
  parseTagAttributes,
  normalizeTaggedCodeContent,
  scanBdsTagOpenings,
  scanBdsTagPairs,
} from "./tag-parser.js";
import { parseLooseJson } from "./json-repair.js";
import { parseMemoryWrite } from "./memory-parser.js";
import { sanitizeVisibleText } from "./text-sanitizer.js";
import { extractHttpUrl } from "../../lib/utils/url-normalizer.js";
import { normalizeQuestions } from "../../lib/utils/question-text.js";
import { stripAutoLinkArtifacts } from "./link-artifacts.js";
import { resolveMcpArgs, scanMcpTags } from "./mcp-args.js";

// Tool renderers that have visual cards
const RENDERABLE_TOOLS = new Set([
  "html",
  "visualizer",
  "visualizer_feedback",
  "pptx",
  "excel",
  "docx",
  "chart",
  "midi",
  "ask_question",
  "character_create",
  "skill_create",
  "auto:code_runner",
  "auto_code_result",
  "auto:request_web_fetch",
  "auto:request_github_fetch",
  "auto:search",
  "auto_search_result",
  "auto:mcp",
  "auto:mcp_result",
  "auto:mcp_error",
  "auto:file_read",
  "auto_file_read_result",
  "auto:search_in_directory",
  "auto_directory_search_result",
  "auto:list_dir",
  "auto_dir_list_result",
  "deep_research_plan",
  "deep_research_status",
  "deep_research_report",
  "deep_research_step_done",
  "image",
  "todo",
  "harness_task",
  "auto:harness_task",
  "long_work",
  "follow_up",
]);

function normalizeAutoHttpTarget(value) {
  return extractHttpUrl(value);
}

function normalizeAutoTextTarget(value) {
  const input = String(value || "").trim();
  const linkedUrl = extractHttpUrl(input);
  return linkedUrl || stripAutoLinkArtifacts(input);
}

const MARKDOWN_LINK_RE = /\[([^\]]*)\]\(\s*https?:\/\/[^)\s]+\s*\)/gi;

function stripMarkdownLinks(text) {
  return String(text || "").replace(MARKDOWN_LINK_RE, (_, linkText) => linkText);
}

/**
 * Compute ranges of fenced code blocks and inline code in text.
 * Used to exclude BDS tags inside code blocks from tool processing.
 *
 * Returned in document order. Fences are collected first and inline spans
 * second, so the concatenation is not ordered by position on its own — and the
 * callers that splice the text assume ascending, non-overlapping ranges. An
 * out-of-order range makes `substring(lastPos, start)` swap its arguments and
 * re-emit everything between them, duplicating the message body (issue #188).
 */
function computeCodeBlockRanges(text) {
  const ranges = [];
  let match;

  // Fenced code blocks: ```lang ... ```
  const fenceRe = /```(?:[a-zA-Z0-9_+.-]*)[ \t]*\r?\n?([\s\S]*?)```/g;
  while ((match = fenceRe.exec(text)) !== null) {
    ranges.push({ start: match.index, end: match.index + match[0].length });
  }

  // Inline code: `...` (skip if already inside a fenced block — inline
  // can't span fence boundaries because `[^`\n]+` excludes newlines)
  const inlineRe = /`([^`\n]+)`/g;
  while ((match = inlineRe.exec(text)) !== null) {
    const { index } = match;
    if (!ranges.some(r => index >= r.start && index < r.end)) {
      const end = index + match[0].length;
      ranges.push({ start: index, end });
    }
  }

  return ranges.sort((a, b) => a.start - b.start);
}

/**
 * Parse a raw message text for all BDS tags.
 */
export function parseBdsMessage(rawText, isSettled = false) {
  let text = String(rawText || "");
  const renderableTagMatches = [];

  // Compute code block ranges once — BDS tags inside these ranges are
  // documentation examples, not actual tool invocations.
  const codeBlockRanges = computeCodeBlockRanges(text);
  const isInsideCodeBlock = (idx) =>
    codeBlockRanges.some(r => idx >= r.start && idx < r.end);

  // Intercept unclosed tags if the message is fully settled (AI stopped generating).
  // This prevents infinite "Working..." animations and lost tool output.
  if (isSettled) {
    const unclosedTags = [];

    // Openings come from the scanner so a `>` inside an attribute value does
    // not end the tag early. Close tags carry no attributes, so a plain
    // pattern is unambiguous there. This is a balance check, so both kinds are
    // merged back into document order.
    //
    // Names are lowercased here; the generated close tags are matched
    // case-insensitively downstream, so the original casing does not matter.
    const scannedTags = [
      ...scanBdsTagOpenings(text, "*").map(tag => ({
        index: tag.index,
        name: tag.name,
        selfClosing: tag.selfClosing,
        isClose: false,
      })),
      ...Array.from(text.matchAll(/<\/BDS:([A-Za-z0-9_:]+)>/gi)).map(m => ({
        index: m.index,
        name: m[1].toLowerCase(),
        selfClosing: false,
        isClose: true,
      })),
    ]
      .filter(tag => !isInsideCodeBlock(tag.index))
      .sort((a, b) => a.index - b.index);

    for (const tag of scannedTags) {
      if (tag.selfClosing) continue;

      // AUTO tags are background requests lacking standard rendering lifecycle
      if (tag.name.startsWith("auto") && tag.name !== "auto:code_runner") continue;

      if (!tag.isClose) {
        unclosedTags.push(tag.name);
      } else {
        const idx = unclosedTags.lastIndexOf(tag.name);
        if (idx !== -1) {
          unclosedTags.splice(idx, 1);
        }
      }
    }
    
    // Auto-close anything left gracefully
    for (let i = unclosedTags.length - 1; i >= 0; i--) {
      text += `\n</BDS:${unclosedTags[i]}>\n`;
    }
  }

  const result = {
    containsControlTags: false,
    hasNonFollowUpControlTags: false,
    longWorkOpen: false,
    longWorkClose: false,
    renderableBlocks: [],
    createFiles: [],
    memoryWrites: [],
    characterCreates: [],
    skillCreates: [],
    askQuestions: [],
    deepResearch: {
      plans: [],
      statuses: [],
      reports: [],
      stepDone: [],
    },
    autoRequests: {
      webFetch: [],
      githubFetch: [],
      twitterFetch: [],
      youtubeFetch: [],
      searchQueries: [],
      mcpCalls: [],
      fileRead: [],
      searchInDirectory: [],
      dirList: [],
      promptModules: [],
    },
    visibleText: stripAutoLinkArtifacts(text),
  };

  if (!/(<BDS:|<BetterDeepSeek>|Bds create file>|\[BDS:)/i.test(text)) {
    return result;
  }

  // We have BDS tags, but do we have tags that should HIDE the original message?
  // AUTO tags should NOT hide the message, EXCEPT for AUTO:CODE_RUNNER, AUTO:REQUEST_WEB_FETCH, AUTO:REQUEST_GITHUB_FETCH, AUTO:SEARCH, AUTO:MCP, AUTO:FILE_READ, AUTO:SEARCH_IN_DIRECTORY, and AUTO:LIST_DIR which have UI cards.
  // BDS tags inside code blocks are ignored — they are documentation examples.
  const hidingRegex = /(<BDS:(?!AUTO:(?!CODE_RUNNER|REQUEST_WEB_FETCH|REQUEST_GITHUB_FETCH|SEARCH|MCP|FILE_READ|SEARCH_IN_DIRECTORY|LIST_DIR))[a-zA-Z0-9_:]+|<BetterDeepSeek>|Bds create file>|\[BDS:(?!AUTO_FILE_READ_RESULT|AUTO_DIR_SEARCH_RESULT|AUTO_DIR_LIST_RESULT)[a-zA-Z0-9_:]+\])/gi;
  const hidingMatches = Array.from(text.matchAll(hidingRegex))
    .filter(m => !isInsideCodeBlock(m.index));
  result.containsControlTags = hidingMatches.length > 0;
  // A follow_up tag is presentational: it only adds a suggestion card under the
  // message, so callers can keep the native markdown for such replies.
  result.hasNonFollowUpControlTags = hidingMatches.some(
    (m) => !/^<BDS:follow_?up$/i.test(String(m[1] || ""))
  );
  result.longWorkOpen = Array.from(text.matchAll(/<BDS:LONG_WORK>/gi))
    .some(m => !isInsideCodeBlock(m.index));
  result.longWorkClose = Array.from(text.matchAll(/<\/BDS:LONG_WORK>/gi))
    .some(m => !isInsideCodeBlock(m.index));

  // Parse create_file pair tags using position-based matching.
  // This correctly handles content that literally contains </BDS:create_file>
  // by pairing each opening with the last closing before the next opening.
  const closeCreateRegex = /<\/BDS:create_file>/gi;

  const openEnds = [];
  const openAttrsList = [];
  for (const tag of scanBdsTagOpenings(text, "create_file")) {
    if (isInsideCodeBlock(tag.index)) continue;
    openEnds.push(tag.openEnd);
    openAttrsList.push(tag.attrsRaw);
  }

  const closeStarts = [];
  let closeMatch;
  while ((closeMatch = closeCreateRegex.exec(text)) !== null) {
    if (isInsideCodeBlock(closeMatch.index)) continue;
    closeStarts.push(closeMatch.index);
  }

  for (let i = 0; i < openEnds.length; i++) {
    const endSearch = i < openEnds.length - 1 ? openEnds[i + 1] : text.length;
    let realClose = -1;
    for (let j = closeStarts.length - 1; j >= 0; j--) {
      if (closeStarts[j] >= openEnds[i] && closeStarts[j] < endSearch) {
        realClose = closeStarts[j];
        break;
      }
    }
    if (realClose === -1) continue;

    const attrs = parseTagAttributes(openAttrsList[i]);
    const fileName = attrs.fileName || attrs.filename || attrs.path;
    if (!fileName) continue;

    const content = normalizeTaggedCodeContent(
      text.substring(openEnds[i], realClose),
      "create_file"
    );
    result.createFiles.push({ fileName, content });
  }

  // Scanned rather than regex-matched: an attribute value may legitimately
  // contain `>` — a caption like "a > b", a chart title — and a `[^>]*` capture
  // truncates at the first one, corrupting the attributes. Each tag is
  // presented in the shape the previous regex produced, so the body of this
  // loop is unchanged: [0] whole tag, [1] name, [2] raw attributes, [3] body,
  // plus `.index`.
  let match;
  for (const tag of scanBdsTagPairs(text, "*")) {
    if (!tag.paired) continue;

    match = [tag.raw, tag.name, tag.attrsRaw, tag.body];
    match.index = tag.index;
    if (isInsideCodeBlock(match.index)) continue;
    const name = String(match[1] || "").toLowerCase();
    const attrs = parseTagAttributes(match[2] || "");
    const content = normalizeTaggedCodeContent(
      String(match[3] || ""),
      name
    );

    if (RENDERABLE_TOOLS.has(name) && name !== "follow_up" && name !== "followup") {
      const blockIdx = result.renderableBlocks.length;
      result.renderableBlocks.push({
        name,
        attrs,
        // The LONG_WORK card lists the packaged files, and the parser already
        // reports those in `createFiles`. Carrying the raw body here as well
        // would duplicate every file's content on every parse.
        content: name === "long_work" ? "" : content,
      });
      renderableTagMatches.push({ original: match[0], index: match.index, blockIdx });
    }

    if (name === "memory_write") {
      const parsedMemory = parseMemoryWrite(content, attrs);
      if (parsedMemory) {
        result.memoryWrites.push(parsedMemory);
      }
    }

    if (name === "character_create") {
      result.characterCreates.push({
        name: attrs.name || "New Character",
        usage: attrs.usage || attrs.kullanim_alani || "",
        content: content
      });
    }

      if (name === "skill_create") {
      result.skillCreates.push({
        name: attrs.name || "New Skill",
        usage: attrs.usage || "",
        content: content
      });
    }

    if (name === "ask_question") {
      const parsed = parseLooseJson(content);
      if (Array.isArray(parsed.value)) {
        // Question text is model output and can carry HTML (a KaTeX dump, most
        // often) — the panel shows it as text, so reduce it here. Issue #209.
        result.askQuestions = normalizeQuestions(parsed.value);
      }
      if (parsed.error) {
        console.error("Failed to parse ask_question JSON:", parsed.error);
      }
    }

    if (name === "deep_research_plan") {
      const runId = attrs.runId || attrs.runid || "";
      const parsedPlan = parseLooseJson(content);
      result.deepResearch.plans.push({
        runId,
        plan: parsedPlan.value,
        raw: parsedPlan.value ? "" : content,
        error: parsedPlan.error,
      });
    }

    if (name === "deep_research_status") {
      const runId = attrs.runId || attrs.runid || "";
      const parsedStatus = parseLooseJson(content);
      result.deepResearch.statuses.push({
        runId,
        status: parsedStatus.value,
        raw: parsedStatus.value ? "" : content,
        error: parsedStatus.error,
      });
    }

    if (name === "deep_research_report") {
      const runId = attrs.runId || attrs.runid || "";
      // Report is markdown, preserve as-is
      result.deepResearch.reports.push({ runId, markdown: content });
    }

    if (name === "deep_research_step_done") {
      const runId = attrs.runId || attrs.runid || "";
      const stepId = attrs.stepId || attrs.stepid || "";
      const parsedJson = parseLooseJson(content);
      result.deepResearch.stepDone.push({
        runId,
        stepId,
        analysis: parsedJson.value,
        raw: parsedJson.value ? "" : content,
        error: parsedJson.error,
      });
    }
  }

  const legacyFeedbackRegex = /\[BDS:VISUALIZER_FEEDBACK\]\s*([\s\S]*?)(?=(?:\[BDS:|<BDS:|$))/gi;
  let legacyMatch;
  while ((legacyMatch = legacyFeedbackRegex.exec(text)) !== null) {
    if (isInsideCodeBlock(legacyMatch.index)) continue;
    const body = String(legacyMatch[1] || "").trim();
    if (!body) continue;
    const isError = body.toLowerCase().includes("runtime error");
    const blockIdx = result.renderableBlocks.length;
    result.renderableBlocks.push({
      name: "visualizer_feedback",
      attrs: {
        type: isError ? "runtime_error" : "user_report",
        reason: isError ? "Runtime Error" : "Feedback"
      },
      content: body
    });
    renderableTagMatches.push({ original: legacyMatch[0], index: legacyMatch.index, blockIdx });
  }

  const autoWebFetchRegex = /<BDS:AUTO:REQUEST_WEB_FETCH>([\s\S]*?)<\/BDS:AUTO:REQUEST_WEB_FETCH>/gi;
  while ((match = autoWebFetchRegex.exec(text)) !== null) {
    if (isInsideCodeBlock(match.index)) continue;
    const cleanUrl = normalizeAutoHttpTarget(match[1]);
    if (cleanUrl) {
      result.autoRequests.webFetch.push(cleanUrl);
    }
  }

  const autoGitHubFetchRegex = /<BDS:AUTO:REQUEST_GITHUB_FETCH>([\s\S]*?)<\/BDS:AUTO:REQUEST_GITHUB_FETCH>/gi;
  while ((match = autoGitHubFetchRegex.exec(text)) !== null) {
    if (isInsideCodeBlock(match.index)) continue;
    const cleanUrl = normalizeAutoTextTarget(match[1]);
    if (cleanUrl) {
      result.autoRequests.githubFetch.push(cleanUrl);
    }
  }

  const autoTwitterFetchRegex = /<BDS:AUTO:REQUEST_TWITTER_FETCH>([\s\S]*?)<\/BDS:AUTO:REQUEST_TWITTER_FETCH>/gi;
  while ((match = autoTwitterFetchRegex.exec(text)) !== null) {
    if (isInsideCodeBlock(match.index)) continue;
    const cleanUrl = normalizeAutoHttpTarget(match[1]);
    if (cleanUrl) {
      result.autoRequests.twitterFetch.push(cleanUrl);
    }
  }

  const autoYouTubeFetchRegex = /<BDS:AUTO:REQUEST_YOUTUBE_FETCH>([\s\S]*?)<\/BDS:AUTO:REQUEST_YOUTUBE_FETCH>/gi;
  while ((match = autoYouTubeFetchRegex.exec(text)) !== null) {
    if (isInsideCodeBlock(match.index)) continue;
    const cleanUrl = normalizeAutoHttpTarget(match[1]);
    if (cleanUrl) {
      result.autoRequests.youtubeFetch.push(cleanUrl);
    }
  }

  for (const tag of scanBdsTagPairs(text, ["search", "auto:search"])) {
    if (!tag.paired) continue;
    if (isInsideCodeBlock(tag.index)) continue;
    const rawQuery = tag.body.trim();
    const query = stripMarkdownLinks(rawQuery);
    if (!query) continue;
    const attrs = parseTagAttributes(tag.attrsRaw);
    const deepFetch = Math.max(0, parseInt(attrs.deepFetch, 10) || 0);
    const runId = attrs.runId || attrs.runid || "";
    const purpose = String(attrs.purpose || "").trim();
    const sourceType = String(attrs.sourceType || attrs.sourcetype || "").trim();
    result.autoRequests.searchQueries.push({ query, deepFetch, runId, purpose, sourceType });
  }

  // Scanned rather than regex-matched: the args payload may contain the quote
  // characters and `>` that a delimiter-based pattern relies on (issue #149).
  for (const mcpTag of scanMcpTags(text)) {
    if (isInsideCodeBlock(mcpTag.index)) continue;
    const attrs = parseTagAttributes(mcpTag.attrsRaw);
    const serverUrl = attrs.url || attrs.serverUrl || "";
    const toolName = attrs.tool || attrs.toolName || "";
    if (!serverUrl || !toolName) continue;
    result.autoRequests.mcpCalls.push({
      serverUrl,
      toolName,
      args: resolveMcpArgs(attrs, mcpTag.body),
    });
  }

  for (const tag of scanBdsTagPairs(text, ["file_read", "auto:file_read"], { includeSelfClosing: true })) {
    if (isInsideCodeBlock(tag.index)) continue;
    const attrs = parseTagAttributes(tag.attrsRaw);
    const filePath = String(attrs.path || attrs.filePath || tag.body || "").trim();
    if (filePath) {
      result.autoRequests.fileRead.push(filePath);
      const blockIdx = result.renderableBlocks.length;
      result.renderableBlocks.push({
        name: "auto:file_read",
        attrs: { path: filePath, ...attrs },
        content: filePath,
      });
      renderableTagMatches.push({ original: tag.raw, index: tag.index, blockIdx });
    }
  }

  for (const tag of scanBdsTagPairs(text, ["search_in_directory", "auto:search_in_directory"], { includeSelfClosing: true })) {
    if (isInsideCodeBlock(tag.index)) continue;
    const attrs = parseTagAttributes(tag.attrsRaw);
    const queries = String(attrs.queries || attrs.query || tag.body || "").trim();
    if (queries) {
      result.autoRequests.searchInDirectory.push(queries);
      const blockIdx = result.renderableBlocks.length;
      result.renderableBlocks.push({
        name: "auto:search_in_directory",
        attrs: { queries, ...attrs },
        content: queries,
      });
      renderableTagMatches.push({ original: tag.raw, index: tag.index, blockIdx });
    }
  }

  for (const tag of scanBdsTagPairs(text, ["list_dir", "auto:list_dir"], { includeSelfClosing: true })) {
    if (isInsideCodeBlock(tag.index)) continue;
    const attrs = parseTagAttributes(tag.attrsRaw);
    const dirPath = String(attrs.path || attrs.dir || attrs.directory || tag.body || "").trim();
    if (dirPath) {
      result.autoRequests.dirList.push(dirPath);
      const blockIdx = result.renderableBlocks.length;
      result.renderableBlocks.push({
        name: "auto:list_dir",
        attrs: { path: dirPath, ...attrs },
        content: dirPath,
      });
      renderableTagMatches.push({ original: tag.raw, index: tag.index, blockIdx });
    }
  }

  // On-demand prompt modules. Both `<BDS:GET>midi</BDS:GET>` and the
  // self-closing `<BDS:GET name="midi"/>` form are accepted: models reach for
  // the second one on their own even when the prompt shows the first.
  for (const tag of scanBdsTagPairs(text, "get", { includeSelfClosing: true })) {
    if (isInsideCodeBlock(tag.index)) continue;
    const attrs = parseTagAttributes(tag.attrsRaw);
    const moduleName = String(tag.body || attrs.name || attrs.module || "").trim();
    if (!moduleName) continue;

    result.autoRequests.promptModules.push(moduleName);
    const blockIdx = result.renderableBlocks.length;
    result.renderableBlocks.push({
      name: "get",
      attrs: { module: moduleName },
      content: moduleName,
    });
    renderableTagMatches.push({ original: tag.raw, index: tag.index, blockIdx });
  }

  const fileReadResultRegex = /\[BDS:AUTO_FILE_READ_RESULT\]\s*([\s\S]*?)\s*\[\/BDS:AUTO_FILE_READ_RESULT\]/gi;
  while ((match = fileReadResultRegex.exec(text)) !== null) {
    if (isInsideCodeBlock(match.index)) continue;
    let data = {};
    try { data = JSON.parse(match[1].trim()); } catch { data = { content: match[1].trim() }; }
    const blockIdx = result.renderableBlocks.length;
    result.renderableBlocks.push({
      name: "auto_file_read_result",
      attrs: {
        path: data.path || "",
        fileName: data.fileName || data.path || "",
        linesCount: data.linesCount || 0,
        success: data.success !== false,
        error: data.error || "",
      },
      content: data.content || "",
    });
    renderableTagMatches.push({ original: match[0], index: match.index, blockIdx });
  }

  const dirSearchResultRegex = /\[BDS:AUTO_DIR_SEARCH_RESULT\]\s*([\s\S]*?)\s*\[\/BDS:AUTO_DIR_SEARCH_RESULT\]/gi;
  while ((match = dirSearchResultRegex.exec(text)) !== null) {
    if (isInsideCodeBlock(match.index)) continue;
    let data = {};
    try { data = JSON.parse(match[1].trim()); } catch { data = { results: [], query: "" }; }
    const blockIdx = result.renderableBlocks.length;
    result.renderableBlocks.push({
      name: "auto_directory_search_result",
      attrs: {
        query: data.query || "",
        count: String(data.count ?? data.results?.length ?? 0),
        error: data.error || "",
      },
      content: typeof data.results === "string" ? data.results : JSON.stringify(data.results || []),
    });
    renderableTagMatches.push({ original: match[0], index: match.index, blockIdx });
  }

  const dirListResultRegex = /\[BDS:AUTO_DIR_LIST_RESULT\]\s*([\s\S]*?)\s*\[\/BDS:AUTO_DIR_LIST_RESULT\]/gi;
  while ((match = dirListResultRegex.exec(text)) !== null) {
    if (isInsideCodeBlock(match.index)) continue;
    let data = {};
    try { data = JSON.parse(match[1].trim()); } catch { data = { entries: [], path: "" }; }
    const blockIdx = result.renderableBlocks.length;
    result.renderableBlocks.push({
      name: "auto_dir_list_result",
      attrs: {
        path: data.path || "",
        childCount: String(data.childCount ?? data.entries?.length ?? 0),
        error: data.error || "",
      },
      content: JSON.stringify(data.entries || []),
    });
    renderableTagMatches.push({ original: match[0], index: match.index, blockIdx });
  }

  for (const tag of scanBdsTagOpenings(text, "create_file")) {
    if (!tag.selfClosing) continue;
    if (isInsideCodeBlock(tag.index)) continue;
    const attrs = parseTagAttributes(tag.attrsRaw);
    const fileName = attrs.fileName || attrs.filename || attrs.path;
    if (!fileName) {
      continue;
    }
    const content = normalizeTaggedCodeContent(
      String(attrs.content || ""),
      "create_file"
    );
    result.createFiles.push({ fileName, content });
  }

  for (const tag of scanBdsTagOpenings(text, "image")) {
    if (!tag.selfClosing) continue;
    if (isInsideCodeBlock(tag.index)) continue;
    const attrs = parseTagAttributes(tag.attrsRaw);
    if (!attrs.src && !attrs.query && !attrs.q && !attrs.search) continue;
    const query = attrs.src ? "" : (attrs.query || attrs.q || attrs.search || "");
    const blockIdx = result.renderableBlocks.length;
    result.renderableBlocks.push({ name: "image", attrs, content: query });
    renderableTagMatches.push({ original: tag.raw, index: tag.index, blockIdx });
  }

  for (const tag of scanBdsTagOpenings(text, "memory_write")) {
    if (!tag.selfClosing) continue;
    if (isInsideCodeBlock(tag.index)) continue;
    const attrs = parseTagAttributes(tag.attrsRaw);
    const parsedMemory = parseMemoryWrite("", attrs);
    if (parsedMemory) {
      result.memoryWrites.push(parsedMemory);
    }
  }

  for (const tag of scanBdsTagPairs(text, ["follow_up", "followup"], { includeSelfClosing: true })) {
    if (isInsideCodeBlock(tag.index)) continue;
    const attrs = parseTagAttributes(tag.attrsRaw);
    const label = String(attrs.label || attrs.title || attrs.text || "").trim();
    const query = String(attrs.query || attrs.prompt || tag.body || label).trim();
    if (!label && !query) continue;

    const blockIdx = result.renderableBlocks.length;
    result.renderableBlocks.push({
      name: "follow_up",
      attrs: {
        label: label || query,
        query,
        button: String(attrs.button || attrs.cta || "").trim(),
      },
      content: query,
    });
    renderableTagMatches.push({ original: tag.raw, index: tag.index, blockIdx });
  }

  const plainCreateRegex =
    /Bds create file>\s*fileName\s*=\s*"([^"]+)"\s*content\s*=\s*"([\s\S]*?)"/gi;
  while ((match = plainCreateRegex.exec(text)) !== null) {
    if (isInsideCodeBlock(match.index)) continue;
    result.createFiles.push({
      fileName: String(match[1] || "file.txt"),
      content: normalizeTaggedCodeContent(
        String(match[2] || ""),
        "create_file"
      ),
    });
  }

  // UNIVERSAL INTERFACE LOCK: Detect if ANY BDS tag is currently open (not closed)
  // This handles streaming for all tools (Visualizer, LongWork, etc.)
  // BDS tags inside code blocks are excluded — they are documentation examples.
  // Openings come from the scanner so a `>` inside an attribute value does not
  // end the tag early, which would make a self-closing tag look unclosed and
  // hold the Working... lock open.
  const allBdsTags = scanBdsTagOpenings(text, "*")
    .filter(tag => !isInsideCodeBlock(tag.index));
  const allBdsCloseTags = Array.from(text.matchAll(/<\/BDS:([A-Za-z0-9_:]+)>/gi))
    .filter(m => !isInsideCodeBlock(m.index))
    .map(m => ({ name: m[1].toLowerCase(), index: m.index }));

  let streamingTagName = null;
  let streamingTagStartIdx = -1;

  for (let i = allBdsTags.length - 1; i >= 0; i--) {
    const openTag = allBdsTags[i];
    const tagName = openTag.name;

    // Self-closing tags are already closed
    if (openTag.selfClosing) continue;

    // AUTO tags and image inline card do not trigger global Working... lock
    if (tagName.startsWith("auto") && tagName !== "auto:code_runner") continue;
    if (tagName === "image") continue;

    const hasClose = allBdsCloseTags.some(ct =>
      ct.name === tagName && ct.index > openTag.index
    );

    if (!hasClose) {
      streamingTagName = tagName;
      streamingTagStartIdx = openTag.index;
      break; 
    }
  }

  result.isStreamingTool = streamingTagStartIdx !== -1;
  result.streamingTagName = streamingTagName;

  // Build visible text: truncate at streaming point if streaming
  let visibleText;
  if (result.isStreamingTool) {
    visibleText = text.substring(0, streamingTagStartIdx);
  } else {
    visibleText = text;
  }

  // Replace renderable block tags with inline position markers
  // Process in reverse index order so earlier replacements don't shift later ones
  const inRange = renderableTagMatches
    .filter(m => m.index + m.original.length <= visibleText.length);

  // A renderable tag nested inside another — a chart inside LONG_WORK, say —
  // must not get a marker of its own. The reverse-order splice below assumes the
  // spans are disjoint; a nested match shrinks the text inside the outer span,
  // so the outer splice's stale end index runs past it and eats whatever
  // follows. Replacing the outer span whole takes the inner tag with it, which
  // is right: its body belongs to the block being replaced.
  const outermost = [];
  for (const match of [...inRange].sort((a, b) => a.index - b.index)) {
    const previous = outermost[outermost.length - 1];
    const contained =
      previous &&
      match.index + match.original.length <= previous.index + previous.original.length;
    if (contained) continue;
    outermost.push(match);
  }

  const sortedMatches = outermost.sort((a, b) => b.index - a.index);

  for (const { original, index, blockIdx } of sortedMatches) {
    const marker = `\x00BLOCK:${blockIdx}\x00`;
    visibleText = visibleText.substring(0, index) + marker + visibleText.substring(index + original.length);
  }

  // Protect BDS tags inside code blocks from sanitization by HTML-escaping
  // the opening `<` so they survive as literal text (rendered correctly by marked).
  const vtRanges = computeCodeBlockRanges(visibleText);
  if (vtRanges.length > 0) {
    let protectedVT = '';
    let lastPos = 0;
    for (const { start, end } of vtRanges) {
      // Ranges arrive in document order, so `start` is normally at or past
      // `lastPos`. `substring` swaps its arguments when it is not, re-emitting
      // the span between them — trimming the overlap keeps a stale range from
      // duplicating the message body (issue #188).
      const from = Math.max(start, lastPos);
      if (end <= from) continue;
      protectedVT += visibleText.substring(lastPos, from);
      const codeContent = visibleText.substring(from, end);
      protectedVT += codeContent.replace(/<(\/?(?:BDS:|BetterDeepSeek))/gi, '&lt;$1');
      lastPos = end;
    }
    protectedVT += visibleText.substring(lastPos);
    visibleText = protectedVT;
  }

  // Remove skill_create tags not captured by pairTagRegex (fallback cleanup)
  // Tags inside code blocks are already escaped and won't match.
  // `[^>]*` is safe here because the removal region is anchored by the matching
  // `</BDS:skill_create>` close tag, so a capture truncated at a quoted `>` still
  // removes the same span. Self-contained strips need the quote-aware scanner.
  visibleText = visibleText.replace(/<BDS:skill_create[^>]*>[\s\S]*?<\/BDS:skill_create>/gi, '');

  // Strip all remaining BDS tags; markers survive (no <BDS: prefix)
  result.visibleText = stripAutoLinkArtifacts(sanitizeVisibleText(visibleText));

  // Summary card for memory_write if more than 3 in one message
  if (result.memoryWrites.length > 3) {
    result.renderableBlocks.push({
      name: "memory_write",
      attrs: { count: result.memoryWrites.length }
    });
  }

  return result;
}
