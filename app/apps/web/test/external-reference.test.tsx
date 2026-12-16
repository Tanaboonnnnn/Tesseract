import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { ExternalReference, webReference } from "../src/components/ExternalReference.tsx";
import { Markdown } from "../src/components/Markdown.tsx";

describe("external citations", () => {
  const href = "https://example.invalid/reading?q=notes&view=all#section";

  test("serves a normal browser link with query, fragment and no opener or referrer", () => {
    const rendered = renderToStaticMarkup(createElement(ExternalReference, { href, children: "Reading" }));
    expect(rendered).toContain('href="https://example.invalid/reading?q=notes&amp;view=all#section"');
    expect(rendered).toContain('target="_blank"');
    expect(rendered).toContain('rel="noopener noreferrer"');
    expect(rendered).toContain('data-tesseract-reference=""');
    expect(webReference("http://example.invalid:8080/reading")).toBe("http://example.invalid:8080/reading");
  });

  test.each([
    "", "/reading", "//example.invalid/reading", "https:/example.invalid", "https:///example.invalid",
    "https://user:password@example.invalid/", "https://\\example.invalid/", "https://example.invalid/\nnext",
    "mailto:test@example.invalid", "ftp://example.invalid/", "file:///tmp/synthetic",
    "javascript:void(0)", "data:text/plain,synthetic",
  ])("does not expose a desktop or browser link for %s", (invalid) => {
    expect(webReference(invalid)).toBeNull();
    expect(renderToStaticMarkup(createElement(ExternalReference, { href: invalid, children: "Reading" }))).toBe("<span>Reading</span>");
  });

  test("Markdown uses the same safe browser link, without activating unsafe destinations", () => {
    const rendered = renderToStaticMarkup(createElement(Markdown, {
      text: "[Reference](" + href + ") [Unsupported](javascript:void%280%29) [[Unresolved]]",
    }));
    expect(rendered).toContain('data-tesseract-reference="">Reference</a>');
    expect(rendered).toContain("<span>Unsupported</span>");
    expect(rendered).toContain('class="wikilink-missing"');
    expect(rendered).not.toContain("javascript:");
  });
});
