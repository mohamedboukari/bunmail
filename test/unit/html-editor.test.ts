import { describe, expect, test } from "bun:test";
import { HtmlEditor } from "../../src/pages/components/html-editor.tsx";

/**
 * The server's half of the visual editor (#540): what the page has before
 * (or without) its script. The editing itself is in `test/browser/`.
 */
const render = async (more: {
  value?: string;
  quoteFrom?: number;
  untrusted?: boolean;
}): Promise<string> =>
  await HtmlEditor({
    label: "HTML",
    placeholder: "Text",
    previewTitle: "Preview",
    hint: "Hint",
    ...more,
  });

describe("HtmlEditor without its script", () => {
  test("is a visible textarea with the escaped HTML; the visual parts are hidden", async () => {
    const html = await render({ value: "</textarea><script>x</script>" });
    expect(html).toContain("&lt;/textarea&gt;&lt;script&gt;x&lt;/script&gt;</textarea>");
    const textarea = /<textarea[^>]*>/.exec(html)?.[0] ?? "";
    expect(textarea).toContain('name="html"');
    expect(textarea).toContain("font-mono");
    expect(textarea).not.toMatch(/class="hidden/);
    expect(html).toMatch(/<div class="hidden [^>]*data-editor-visual/);
    expect(html).toMatch(/<div class="hidden [^>]*data-editor-modes/);
  });

  test("posts nothing but `html`, and no button submits the form", async () => {
    const html = await render({});
    expect([...html.matchAll(/ name="([^"]*)"/g)].map((match) => match[1])).toEqual([
      "html",
    ]);
    const buttons = [...html.matchAll(/<button[^>]*>/g)].map((match) => match[0]);
    expect(buttons.length).toBeGreaterThan(10);
    expect(buttons.filter((tag) => !tag.includes('type="button"'))).toEqual([]);
  });

  test("the editing frame gets the policy that blocks scripts and remote loads", async () => {
    const html = await render({ untrusted: false });
    expect(html).toMatch(
      /data-html-editor[^>]* data-editor-csp="default-src 'none'; style-src 'unsafe-inline'; img-src data:"/,
    );
    /** Only the editing frame may run the page's listeners, never the preview. */
    expect(html.match(/allow-scripts/g)).toHaveLength(1);
  });

  test("says where a quoted email starts, only when there is one", async () => {
    expect(await render({ quoteFrom: 7 })).toContain('data-quote-from="7"');
    expect(await render({})).not.toContain("data-quote-from");
  });
});
