// A small Markdown renderer for the help page (docs/help.md): headings, paragraphs, lists (nested by
// indentation), tables, and bold, italic, code and links inside them. Everything else is shown as
// text. HTML in the source is escaped, not passed on.

const escapeHtml = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const slug = (s) => s.toLowerCase().replace(/[^\w\s-]/g, "").trim().replace(/\s+/g, "-");
const safeUrl = (url) => (/^(https?:|#|\.{0,2}\/|[\w-]+[./])/i.test(url) && !/^javascript:/i.test(url) ? url : "#");

/** Bold, italic, code and links of one piece of text. */
export function inline(text) {
  const kept = [];
  const keep = (html) => `\u0000${kept.push(html) - 1}\u0000`;
  let s = text.replace(/`([^`]+)`/g, (_, code) => keep(`<code>${escapeHtml(code)}</code>`));
  s = s.replace(/<(https?:\/\/[^>\s]+)>/g, (_, url) => keep(`<a href="${escapeHtml(url)}" target="_blank" rel="noopener">${escapeHtml(url)}</a>`));
  s = escapeHtml(s);
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, url) => {
    const href = safeUrl(url.replace(/&amp;/g, "&"));
    return `<a href="${escapeHtml(href)}"${href.startsWith("#") ? "" : ` target="_blank" rel="noopener"`}>${label}</a>`;
  });
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>").replace(/(^|[^*\w])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>");
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => kept[Number(i)]);
}

/** Markdown text as HTML. */
export function markdown(source) {
  const lines = source.replace(/\r/g, "").split("\n");
  const out = [];
  const lists = []; // open lists: {indent, tag}
  let paragraph = [];
  let inItem = false;
  const endParagraph = () => {
    if (paragraph.length) out.push(inItem ? ` ${inline(paragraph.join(" "))}` : `<p>${inline(paragraph.join(" "))}</p>`);
    paragraph = [];
  };
  const closeLists = (indent) => {
    while (lists.length && lists.at(-1).indent > indent) out.push(`</li></${lists.pop().tag}>`);
  };
  const endAll = () => {
    endParagraph();
    closeLists(-1);
    inItem = false;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    const item = /^(\s*)([-*]|\d+\.)\s+(.*)$/.exec(line);
    if (heading) {
      endAll();
      const n = heading[1].length;
      out.push(`<h${n} id="${slug(heading[2])}">${inline(heading[2])}</h${n}>`);
    } else if (/^\|.*\|\s*$/.test(line) && /^\|[\s:|-]+\|\s*$/.test(lines[i + 1] ?? "")) {
      endAll();
      const cells = (l) => l.trim().slice(1, -1).split("|").map((c) => inline(c.trim()));
      out.push(`<table><thead><tr>${cells(line).map((c) => `<th>${c}</th>`).join("")}</tr></thead><tbody>`);
      for (i += 2; i < lines.length && /^\|.*\|\s*$/.test(lines[i]); i++) out.push(`<tr>${cells(lines[i]).map((c) => `<td>${c}</td>`).join("")}</tr>`);
      i--;
      out.push("</tbody></table>");
    } else if (item) {
      endParagraph();
      const indent = item[1].length;
      const tag = /\d/.test(item[2]) ? "ol" : "ul";
      closeLists(indent);
      if (lists.length && lists.at(-1).indent === indent) out.push("</li><li>");
      else {
        lists.push({ indent, tag });
        out.push(`<${tag}><li>`);
      }
      inItem = true;
      paragraph = [item[3]];
    } else if (!line.trim()) {
      endParagraph();
    } else if (lists.length && /^\s/.test(line)) {
      // more of an item: the same paragraph, or a new one after an empty line
      if (!paragraph.length) out.push("<br>");
      paragraph.push(line.trim());
    } else {
      if (lists.length) endAll();
      paragraph.push(line.trim());
    }
  }
  endAll();
  return out.join("\n");
}
