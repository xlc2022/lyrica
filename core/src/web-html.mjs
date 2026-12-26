// A web page as Markdown, read in a child process of lyricad (core/src/web.ts,
// htmlMarkdown), which kills it past a time and memory limit: linkedom,
// Readability and turndown take time and memory far past a hostile page's own
// size (deep nesting, long runs of spaces). It gets { html, url, maxChars,
// pictures } as its one IPC message and answers an HtmlRead or { error }, then exits.
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import { parse as parsePage, serialize } from "parse5";
import TurndownService from "turndown";

const oneLine = (s) => (s ?? "").replace(/\s+/g, " ").trim();
const day = (s) => {
  const d = s ? new Date(s) : undefined;
  if (!d || Number.isNaN(d.getTime())) return "";
  return /^\s*(\d{4}-\d{2}-\d{2})/.exec(s)?.[1] ?? d.toISOString().slice(0, 10);
};

// What never reaches the agent from a page, in the whole-page fallback and in Markdown.
const SKIP = ["script", "style", "noscript", "template", "nav", "svg", "iframe", "form", "img", "picture", "video", "audio", "canvas", "button", "input", "select", "textarea"];

const markdown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-", emDelimiter: "_" });
// A link to itself, to a script or within the page is its text, or its URL alone.
markdown.addRule("plainLinks", {
  filter: (node) => node.nodeName === "A" && (!/^https?:/i.test(node.getAttribute("href") ?? "") || node.textContent?.trim() === node.getAttribute("href")),
  replacement: (content, node) => {
    const href = node.getAttribute("href") ?? "";
    return /^https?:/i.test(href) ? href : content;
  },
});
// List items with one space after the marker, not turndown's three.
markdown.addRule("listItems", {
  filter: "li",
  replacement: (content, node, options) => {
    const parent = node.parentNode;
    const index = parent?.children ? Array.prototype.indexOf.call(parent.children, node) : 0;
    const start = Number(parent?.getAttribute("start")) || 1;
    const prefix = parent?.nodeName === "OL" ? `${start + index}. ` : `${options.bulletListMarker} `;
    const body = content.replace(/^\n+/, "").replace(/\n+$/, "\n").replace(/\n/gm, "\n  ");
    return prefix + body + (node.nextSibling && !/\n$/.test(body) ? "\n" : "");
  },
});
// Rules added later win in turndown: layout tables first, then data tables, then what is skipped.
markdown.addRule("layoutTables", { filter: ["table", "thead", "tbody", "tfoot", "tr"], replacement: (content) => `\n\n${content}\n\n` });
markdown.addRule("layoutCells", { filter: ["th", "td"], replacement: (content) => ` ${content} ` });
// A data table as a Markdown table; a table holding tables is layout, so only its content.
markdown.addRule("tables", {
  filter: (node) => node.nodeName === "TABLE" && !node.querySelector("table"),
  replacement: (_content, node) => {
    const cell = (c) => oneLine(c.textContent).replace(/\|/g, "\\|");
    const rows = Array.from(node.querySelectorAll("tr"), (tr) => Array.from(tr.querySelectorAll("th, td"), cell)).filter((r) => r.some(Boolean));
    if (!rows.length) return "";
    // Only the heading row is as wide as the widest: padding every row would make rows times columns of a page's own choosing.
    const width = rows.reduce((w, r) => Math.max(w, r.length), 0);
    const line = (r) => `| ${r.join(" | ")} |`;
    const head = Array.from({ length: width }, (_, i) => rows[0][i] ?? "");
    return `\n\n${[head, Array(width).fill("---"), ...rows.slice(1)].map(line).join("\n")}\n\n`;
  },
});
markdown.addRule("skip", { filter: SKIP, replacement: () => "" });

/** The page's text and size as HtmlRead has them (web.ts). */
function read({ html, url, maxChars, pictures }) {
  // linkedom keeps the tags as written, and <html>, <head> and <body> are optional: parse5 puts them where a browser does.
  const { document } = parseHTML(serialize(parsePage(html)));
  const shown = pictures ? picturesOf(document, pictures) : [];
  const base = baseOf(document, url);
  for (const a of document.querySelectorAll("a[href]")) {
    try { a.setAttribute("href", new URL(a.getAttribute("href"), base).href); } catch { /* left as it is */ }
  }
  const whole = parseHTML(document.toString()).document;
  for (const el of whole.querySelectorAll(SKIP.join(","))) el.remove();
  const wholeText = oneLine(whole.body?.textContent);
  let article = null;
  try {
    article = new Readability(document, { charThreshold: 200 }).parse();
  } catch { /* the whole page instead */ }
  const articleText = oneLine(article?.textContent);
  const useArticle = !!article?.content && (articleText.length >= 500 || articleText.length >= wholeText.length / 2);
  const body = markdown.turndown(useArticle ? article.content : (whole.body?.innerHTML ?? "")).replace(/\n{3,}/g, "\n\n").trim();
  const title = oneLine(article?.title || whole.title);
  const date = day(article?.publishedTime ?? whole.querySelector('meta[property="article:published_time"]')?.getAttribute("content"));
  const byline = useArticle ? oneLine(article.byline) : "";
  const head = [title && `# ${title}`, [url, byline, date].filter(Boolean).join(" · ")].filter(Boolean).join("\n");
  return { text: (head ? `${head}\n\n${body}` : body).slice(0, maxChars), chars: body.replace(/\s+/g, " ").length, pictures: shown };
}

/** What the page's relative links start from: its first `<base href>` when that is a web address, else `url`. */
function baseOf(document, url) {
  try {
    const base = new URL(document.querySelector("base[href]")?.getAttribute("href") ?? "", url).href;
    return /^https?:/.test(base) ? base : url;
  } catch { return url; }
}

/** The first `max` pictures whose address, resolved against `here`, is below `under`, each once. */
function picturesOf(document, { here, under, max }) {
  const found = new Map();
  for (const img of document.querySelectorAll("img[src]")) {
    if (found.size === max) break;
    let src;
    try { src = new URL(img.getAttribute("src"), here).href; } catch { continue; }
    if (src.startsWith(under) && !found.has(src)) found.set(src, { src, alt: oneLine(img.getAttribute("alt")) });
  }
  return [...found.values()];
}

process.once("message", (page) => {
  let answer;
  try {
    answer = read(page);
  } catch (err) {
    answer = { error: err instanceof Error ? err.message : String(err) };
  }
  process.send(answer, () => process.exit(0));
});
