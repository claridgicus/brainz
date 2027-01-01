import { describe, expect, it } from "vitest";
import { renderMarkdown } from "../frontend/markdown.js";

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

  it("turns wiki-links into internal concept anchors", () => {
    const html = renderMarkdown("see [[jwt-tokens]] and [[lead|Leads]]");
    expect(html).toContain('<a href="#concept:lead">Leads</a>');
    expect(html).toContain('href="#concept:jwt-tokens"');
    expect(html).toContain(">jwt-tokens</a>");
  });

  it("neutralizes entity-encoded schemes, which the browser would decode", () => {
    for (const colon of ["&#58;", "&#x3a;", "&colon;"]) {
      const html = renderMarkdown(`[click](javascript${colon}alert(1))`);
      expect(html).toContain(`href="javascript&amp;${colon.slice(1)}alert(1)"`);
    }
    expect(renderMarkdown("[q](https://a.b/?x=1&y=2) https://c.d/?x=1&y=2")).toContain('href="https://c.d/?x=1&amp;y=2"');
  });

  it("leaves wiki-links inside code alone", () => {
    const html = renderMarkdown("`[[a-b]]`\n\n```\n[[c-d]]\n```");
    expect(html).toContain("<code>[[a-b]]</code>");
    expect(html).toContain("[[c-d]]");
    expect(html).not.toContain("#concept:");
  });
});
