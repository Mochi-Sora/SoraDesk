// Model output is Markdown: headings, emphasis, lists, tables, code, links,
// and task lists. Render it with marked (GitHub-flavoured Markdown) and
// sanitize with DOMPurify before inserting HTML into the chat transcript.

import DOMPurify from "dompurify";
import { marked } from "marked";

marked.use({ gfm: true, breaks: true });

const ALLOWED_TAGS = [
  "a",
  "p",
  "br",
  "hr",
  "strong",
  "em",
  "del",
  "s",
  "code",
  "pre",
  "blockquote",
  "ul",
  "ol",
  "li",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
  "input",
  "img",
  "sub",
  "sup",
];

const ALLOWED_ATTR = [
  "href",
  "title",
  "alt",
  "src",
  "class",
  "target",
  "rel",
  "loading",
  "referrerpolicy",
  "type",
  "checked",
  "disabled",
  "align",
  "colspan",
  "rowspan",
  "start",
];

let hooksInstalled = false;

function installHooks(): void {
  if (hooksInstalled) return;
  hooksInstalled = true;
  DOMPurify.addHook("afterSanitizeAttributes", (node) => {
    if (node.tagName === "A") {
      const href = (node.getAttribute("href") ?? "").trim();
      if (/^(https?:|mailto:)/i.test(href)) {
        node.setAttribute("target", "_blank");
        node.setAttribute("rel", "noopener noreferrer");
      } else {
        node.removeAttribute("href");
      }
    } else if (node.tagName === "IMG") {
      const src = (node.getAttribute("src") ?? "").trim();
      if (!/^(https?:|data:image\/)/i.test(src)) {
        node.removeAttribute("src");
      }
      node.setAttribute("loading", "lazy");
      node.setAttribute("referrerpolicy", "no-referrer");
    }
  });
}

export function renderMarkdown(text: string): string {
  installHooks();
  const html = marked.parse(text, {
    async: false,
    gfm: true,
    breaks: true,
  }) as string;
  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS,
    ALLOWED_ATTR,
    ALLOW_DATA_ATTR: false,
  }) as string;
}
