import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { inline, markdown } from "../src/markdown.js";

test("inline: bold, italic, code, links; HTML is escaped", () => {
  assert.equal(inline("a **b** *c* `d<e>`"), "a <strong>b</strong> <em>c</em> <code>d&lt;e&gt;</code>");
  assert.equal(inline("[x](https://e.org/a?b=1&c=2)"), '<a href="https://e.org/a?b=1&amp;c=2" target="_blank" rel="noopener">x</a>');
  assert.equal(inline("<https://e.org>"), '<a href="https://e.org" target="_blank" rel="noopener">https://e.org</a>');
  assert.equal(inline("<script>x</script>"), "&lt;script&gt;x&lt;/script&gt;");
  assert.equal(inline("[x](javascript:alert(1))"), '<a href="#">x</a>)');
  assert.equal(inline("[top](#top)"), '<a href="#top">top</a>');
});

test("blocks: headings, paragraphs, nested lists, tables", () => {
  const html = markdown("# T\n\ntext\nmore\n\n- a\n  1. one\n  2. two\n- b\n\n| A | B |\n|---|---|\n| 1 | **2** |\n\nend");
  assert.equal(html.replace(/\n/g, ""), '<h1 id="t">T</h1><p>text more</p><ul><li> a<ol><li> one</li><li> two</li></ol></li><li> b</li></ul><table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td><strong>2</strong></td></tr></tbody></table><p>end</p>');
});

test("the help page renders whole: every list and table is closed, and the repository is linked", () => {
  const html = markdown(readFileSync(new URL("../docs/help.md", import.meta.url), "utf8"));
  for (const tag of ["ul", "ol", "li", "table", "p"]) assert.equal(html.split(`<${tag}>`).length, html.split(`</${tag}>`).length, tag);
  assert.ok(html.includes('href="https://github.com/pieper/Slicerdome"'));
  assert.ok(!/\*\*|\]\(/.test(html.replace(/<code>.*?<\/code>/g, "")), "markup left over");
  for (const part of ["Models", "Benchmarks", "Data", "Modules", "Settings"]) assert.ok(html.includes(`<td><strong>${part}</strong></td>`), part);
});
