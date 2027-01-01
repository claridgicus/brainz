import { describe, expect, it } from "vitest";
import { renderMarkdown } from "../src/markdown.js";
import { extractWikiLinks } from "../src/note.js";

describe("renderMarkdown sanitization", () => {
  it("renders plain markdown", () => {
    const html = renderMarkdown("# Hello\n\nSome **bold** text.");
    expect(html).toContain("<h1>");
    expect(html).toContain("<strong>bold</strong>");
  });

  it("escapes raw HTML instead of executing it", () => {
    const html = renderMarkdown('before\n\n<script>alert("xss")</script>\n\nafter');
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("escapes inline HTML like event handlers", () => {
    const html = renderMarkdown('click <img src=x onerror="alert(1)"> here');
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img");
  });

  it("neutralizes javascript: links but keeps safe ones", () => {
    const bad = renderMarkdown("[boom](javascript:alert(1))");
    expect(bad).not.toContain("javascript:");
    expect(bad).toContain('href="#"');

    const good = renderMarkdown("[docs](https://example.com/x)");
    expect(good).toContain('href="https://example.com/x"');

    const mail = renderMarkdown("[hi](mailto:a@b.c)");
    expect(mail).toContain('href="mailto:a@b.c"');
  });

  it("neutralizes image URLs too", () => {
    expect(renderMarkdown("![img](vbscript:evil)")).not.toContain("vbscript:");
  });
});

describe("wiki-links", () => {
  const targets = (html: string) => [...html.matchAll(/href="#concept:([^"]+)"/g)].map((m) => m[1]);

  // One table for both readers of the grammar: a link on screen is an edge in
  // the graph, and text in code is neither.
  const cases: [name: string, body: string, ids: string[]][] = [
    ["plain", "see [[jwt-tokens]]", ["jwt-tokens"]],
    ["labelled", "see [[lead|the Leads]] and [[a-b]]", ["lead", "a-b"]],
    ["empty label", "see [[lead|]]", ["lead"]],
    ["padded", "see [[ lead | Leads ]]", ["lead"]],
    ["inline code", "write `[[not-a-link]]`, then [[real]]", ["real"]],
    ["fenced code", "```md\n[[not-a-link]]\n```\n\n[[real]]", ["real"]],
    ["in a list and a heading", "# On [[h]]\n\n- item [[l]]", ["h", "l"]],
    ["no id", "[[ ]] and [[]]", []],
  ];
  for (const [name, body, ids] of cases) {
    it(`${name}: renders the links extractWikiLinks finds`, () => {
      expect(extractWikiLinks(body)).toEqual(ids);
      expect(targets(renderMarkdown(body))).toEqual(ids);
    });
  }

  it("shows the label, or the id without one", () => {
    expect(renderMarkdown("[[lead|the **Leads**]]")).toContain("the <strong>Leads</strong></a>");
    expect(renderMarkdown("[[lead|]] [[auth]]")).toMatch(/>lead<\/a>.*>auth<\/a>/);
  });

  it("shows code as written", () => {
    expect(renderMarkdown("`[[x|y]]`")).toContain("<code>[[x|y]]</code>");
  });

  it("keeps a URL in a label inside the one link", () => {
    const html = renderMarkdown("[[billing|https://example.org]]");
    expect(html.match(/<a /g)).toHaveLength(1);
    expect(html).toContain(">https://example.org</a>");
    expect(renderMarkdown("[[a]] https://example.org")).toContain('href="https://example.org"');
  });

  it("escapes HTML in a label", () => {
    expect(renderMarkdown("[[x|<img src=q>]]")).not.toContain("<img");
  });
});
