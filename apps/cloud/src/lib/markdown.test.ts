// Sanitization contract for concept bodies — mirrors packages/web's rules.
import { describe, expect, it } from "vitest";
import { renderMarkdown } from "./markdown";

describe("renderMarkdown", () => {
  it("escapes raw HTML instead of executing it", () => {
    const html = renderMarkdown('hello <script>alert("x")</script> <b onclick="p()">bold</b>');
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<b onclick");
    expect(html).toContain("&lt;script&gt;");
  });

  it("neutralizes javascript: URLs in links and images", () => {
    const html = renderMarkdown("[click](javascript:alert(1)) ![img](vbscript:evil)");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("vbscript:");
    expect(html).toContain('href="#"');
  });

  it("keeps http(s)/mailto links", () => {
    const html = renderMarkdown("[ok](https://example.com) [mail](mailto:a@b.c)");
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('href="mailto:a@b.c"');
  });

  it("turns wiki-links into in-app #concept: anchors", () => {
    const html = renderMarkdown("See [[lead-scoring]] and [[auth-system|the auth note]].");
    expect(html).toContain('href="#concept:lead-scoring"');
    expect(html).toContain('href="#concept:auth-system"');
    expect(html).toContain(">the auth note</a>");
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
