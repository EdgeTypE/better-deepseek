/**
 * Render overlay markdown without letting `marked` re-parse already-rendered
 * rich HTML subtrees (KaTeX formulas and Mermaid diagrams).
 *
 * `extractMessageTexts(node).rich` preserves `.katex`, `.katex-display`,
 * `.mermaid`, and `svg[id^="mermaid-svg-"]` verbatim inside the markdown string.
 * Running GFM `marked.parse()` straight through those subtrees turns paired
 * `~` glyphs (e.g., `\tilde{\theta}_1` in MathML `<mo>~</mo>` and `.katex-html`)
 * into stray `<del>`/`</del>` tags across foreign-content boundaries, converts
 * `*`/`_` into `<em>`, and collapses LaTeX `\\` row breaks inside `<annotation>`.
 */

const RICH_OPEN_RE = /<(span|div|svg)\b/gi;
const CLASS_ATTR_RE = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const ID_ATTR_RE = /\bid\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;

function findTagEnd(source, from) {
  let quote = null;
  for (let i = from; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ">") return i;
  }
  return -1;
}

function getAttr(attrs, re) {
  const match = re.exec(attrs);
  return match ? match[1] ?? match[2] ?? match[3] ?? "" : "";
}

function isRichOpeningTag(tagName, attrs) {
  if (tagName === "span") {
    const classes = getAttr(attrs, CLASS_ATTR_RE).split(/\s+/);
    return classes.includes("katex") || classes.includes("katex-display");
  }
  if (tagName === "div") {
    const classes = getAttr(attrs, CLASS_ATTR_RE).split(/\s+/);
    return classes.includes("mermaid");
  }
  if (tagName === "svg") {
    return getAttr(attrs, ID_ATTR_RE).startsWith("mermaid-svg-");
  }
  return false;
}

function findMatchingClose(source, tagName, contentStart) {
  const tagRe = new RegExp(`<(\\/?)${tagName}\\b`, "gi");
  tagRe.lastIndex = contentStart;
  let depth = 1;
  let match;
  while ((match = tagRe.exec(source)) !== null) {
    const end = findTagEnd(source, match.index + match[0].length);
    if (end === -1) return -1;
    const isClose = match[1] === "/";
    const selfClosing = !isClose && /\/\s*$/.test(source.slice(match.index, end));
    if (isClose) {
      depth -= 1;
      if (depth === 0) return end + 1;
    } else if (!selfClosing) {
      depth += 1;
    }
    tagRe.lastIndex = end + 1;
  }
  return -1;
}

function computeCodeRanges(text) {
  const ranges = [];
  const fenceRe = /(^|\n) {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n {0,3}\2[ \t]*(?=\n|$)|$)/g;
  let match;
  while ((match = fenceRe.exec(text)) !== null) {
    const start = match.index + match[1].length;
    ranges.push({ start, end: match.index + match[0].length });
  }
  const inlineRe = /(`+)([^`\n]*?)\1/g;
  while ((match = inlineRe.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (!ranges.some((r) => start >= r.start && start < r.end)) {
      ranges.push({ start, end });
    }
  }
  return ranges;
}

export function renderOverlayMarkdown(markdown, parseFn) {
  const source = String(markdown || "");
  if (!/<(?:span|div|svg)\b/i.test(source)) {
    return parseFn(source);
  }

  let prefix = "BDS_RICH_";
  while (source.includes(`<!--${prefix}`)) {
    prefix += "X";
  }

  const codeRanges = computeCodeRanges(source);
  const inCode = (idx) => codeRanges.some((r) => idx >= r.start && idx < r.end);

  const saved = [];
  let masked = "";
  let cursor = 0;
  RICH_OPEN_RE.lastIndex = 0;
  let match;

  while ((match = RICH_OPEN_RE.exec(source)) !== null) {
    if (match.index < cursor) continue;
    if (inCode(match.index)) continue;

    const end = findTagEnd(source, match.index + match[0].length);
    if (end === -1) break;

    const tagName = match[1].toLowerCase();
    const attrs = source.slice(match.index + match[0].length, end);
    if (!isRichOpeningTag(tagName, attrs)) {
      RICH_OPEN_RE.lastIndex = end + 1;
      continue;
    }

    const selfClosing = /\/\s*$/.test(attrs);
    const closeEnd = selfClosing
      ? end + 1
      : findMatchingClose(source, tagName, end + 1);
    if (closeEnd === -1) {
      RICH_OPEN_RE.lastIndex = end + 1;
      continue;
    }

    const idx = saved.length;
    saved.push(source.slice(match.index, closeEnd));
    masked += source.slice(cursor, match.index) + `<!--${prefix}${idx}-->`;
    cursor = closeEnd;
    RICH_OPEN_RE.lastIndex = closeEnd;
  }

  if (saved.length === 0) {
    return parseFn(source);
  }

  masked += source.slice(cursor);
  const html = parseFn(masked);
  const restoreRe = new RegExp(`<!--${prefix}(\\d+)-->`, "g");
  return html.replace(restoreRe, (_, idx) => saved[Number(idx)] ?? "");
}
