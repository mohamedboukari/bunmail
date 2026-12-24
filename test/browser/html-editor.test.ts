import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PAGE_CSP } from "../../src/middleware/security-headers.ts";
import { SendEmailPage } from "../../src/pages/routes/send-email.tsx";
import { TemplatesPage } from "../../src/pages/routes/templates.tsx";
import { assetResponse } from "../../src/pages/static-assets.tsx";

/**
 * The visual HTML editor (#540) in a real browser: `Bun.WebView`, so no
 * dependency. Chrome everywhere, plus WebKit (Safari's engine) on macOS,
 * whose sandbox and editing rules differ. The pages are the real ones,
 * under the real page CSP. Run with `bun run test:browser`.
 */

type Backend = "chrome" | "webkit";
const BACKENDS: Backend[] =
  process.platform === "darwin" ? ["chrome", "webkit"] : ["chrome"];

/** What the next page load is given. */
let prefill: { html?: string; htmlQuoteFrom?: number; inboundId?: string } = {};
/** Paths asked of the server that no page may ask for. */
const beacons: string[] = [];
/** Forms submitted to the dashboard, with their query. */
const posts: string[] = [];

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const { pathname, search } = new URL(request.url);
    if (request.method === "POST") {
      posts.push(pathname + search);
      /** 204: a plain form then stays on its page. */
      return new Response(null, { status: pathname === "/dashboard/send" ? 409 : 204 });
    }
    if (pathname === "/dashboard/assets/dashboard.js") {
      return assetResponse("dashboard.js");
    }
    if (pathname === "/dashboard/assets/html-editor.js") {
      return assetResponse("html-editor.js");
    }
    const page =
      pathname === "/send"
        ? await SendEmailPage({
            apiKeys: [],
            attachmentLimits: { maxFiles: 10, maxTotalMb: 18 },
            prefill,
          })
        : pathname === "/templates"
          ? await TemplatesPage({
              templates: [],
              creators: new Map(),
              viewer: { id: "usr_a", canManageAll: true },
            })
          : null;
    if (page === null) {
      if (pathname.startsWith("/beacon")) beacons.push(pathname);
      return new Response("", { status: 404 });
    }
    return new Response(`<!doctype html>${page}`, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": PAGE_CSP,
      },
    });
  },
});
const origin = `http://127.0.0.1:${server.port}`;

afterAll(async () => {
  Bun.WebView.closeAll();
  await server.stop(true);
});

/** Usually 1 to 2 seconds in CI, once over 5 (#555). */
const START_TIMEOUT_MS = 20_000;
const START_ATTEMPTS = 3;

/**
 * A browser that has loaded a page, so no test pays for the start. One
 * that does not answer in time is killed and started again; after the
 * last attempt the run fails.
 */
async function startBrowser(backend: Backend): Promise<Bun.WebView> {
  for (let attempt = 1; attempt <= START_ATTEMPTS; attempt++) {
    const view = new Bun.WebView({ backend, width: 1280, height: 1000 });
    const started = await Promise.race([
      view.navigate(`${origin}/send`).then(
        () => true,
        () => false,
      ),
      Bun.sleep(START_TIMEOUT_MS).then(() => false),
    ]);
    if (started) return view;
    view.close();
    Bun.WebView.closeAll();
    /** The kill is not immediate: a view opened at once gets the dying process. */
    await Bun.sleep(500);
  }
  throw new Error(`${backend} did not start in ${START_ATTEMPTS} attempts`);
}

describe.each(BACKENDS)("visual HTML editor in %s", (backend) => {
  let view: Bun.WebView;

  beforeAll(
    async () => {
      view = await startBrowser(backend);
    },
    START_ATTEMPTS * START_TIMEOUT_MS + 5_000,
  );
  afterAll(() => {
    view.close();
  });

  /** Runs statements in the page, with the editor's parts at hand. */
  function page<T>(body: string): Promise<T> {
    return view.evaluate<T>(`(() => {
      const area = document.getElementById("html");
      const frame = document.querySelector("[data-editor-frame]");
      const doc = frame.contentDocument;
      const tool = (name) => document.querySelector('[data-editor-command="' + name + '"]');
      const mode = (name) => document.querySelector('[data-editor-mode="' + name + '"]');
      const note = document.querySelector("[data-editor-note]").textContent;
      const select = (selector) => doc.getSelection().selectAllChildren(doc.querySelector(selector));
      const paste = (data) => {
        const transfer = new DataTransfer();
        for (const [type, value] of Object.entries(data)) transfer.setData(type, value);
        doc.activeElement.dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }));
      };
      ${body}
    })()`);
  }

  async function until(condition: string): Promise<void> {
    for (let i = 0; i < 200; i++) {
      if (await page<boolean>(`return Boolean(${condition})`)) return;
      await Bun.sleep(10);
    }
    throw new Error(`Timed out waiting for: ${condition}`);
  }

  const READY = `document.querySelector("[data-editor-ready]")`;
  const value = (): Promise<string> => page<string>("return area.value");

  /** Loads the Send page with `html` in the field, in the default (Visual) mode. */
  async function open(html: string, more: typeof prefill = {}): Promise<void> {
    prefill = { html, ...more };
    await view.navigate(`${origin}/send`);
    await view.evaluate(`localStorage.removeItem("bm-editor-mode")`);
    await view.navigate(`${origin}/send?fresh`);
  }

  async function openVisual(html: string, more: typeof prefill = {}): Promise<void> {
    await open(html, more);
    await until(READY);
  }

  async function switchTo(name: "visual" | "html"): Promise<void> {
    await page(`mode("${name}").click()`);
    if (name === "visual") await until(READY);
  }

  describe("the workspace a page was shown for (#534)", () => {
    /** Submits the form posting to `action`, from a page of workspace `ws_a`, and gives what arrived. */
    async function submitted(path: string, action: string): Promise<string | undefined> {
      posts.length = 0;
      await view.navigate(`${origin}${path}`);
      await view.evaluate(`(() => {
        document.body.setAttribute("data-workspace", "ws_a");
        const form = document.querySelector('form[action="${action}"]');
        form.noValidate = true;
        form.requestSubmit();
      })()`);
      for (let i = 0; i < 300 && posts.length === 0; i++) await Bun.sleep(10);
      return posts[0];
    }

    test("goes with a plain form", async () => {
      expect(await submitted("/templates", "/dashboard/templates")).toBe(
        "/dashboard/templates?ws=ws_a",
      );
    });

    test("goes with an email, which stays on the page when it is refused", async () => {
      expect(await submitted("/send", "/dashboard/send")).toBe("/dashboard/send?ws=ws_a");
      const error = (): Promise<string> =>
        view.evaluate<string>(
          `document.querySelector("[data-upload-error]").textContent`,
        );
      for (let i = 0; i < 300 && (await error()) === ""; i++) await Bun.sleep(10);
      expect(await error()).toContain("another workspace");
    });
  });

  describe("keeps what it did not edit", () => {
    test("switching modes changes not one character", async () => {
      const html =
        "<P CLASS='x'  title=a>Hi&nbsp;{{name}} &amp; co<br/>\n\n<span>x</span></p>" +
        '<img src="data:," alt=logo><a href={{link}}>go</a>\n';
      await openVisual(html);
      expect(await page<boolean>(`return area.classList.contains("hidden")`)).toBe(true);
      for (let i = 0; i < 3; i++) {
        await switchTo("html");
        expect(await value()).toBe(html);
        await switchTo("visual");
        expect(await value()).toBe(html);
      }
    });

    test("an edit taken back gives the original HTML back", async () => {
      const html = "<P>one<br/>two</P>";
      await openVisual(html);
      await page(`select("p"); tool("bold").click()`);
      expect(await value()).toContain("<b>");
      await page(`tool("bold").click()`);
      expect(await value()).toBe(html);
    });

    test.each([
      ["<table><tr><td>x</td></tr></table>", "<table>, <tr>, <td>"],
      ["<style>p{color:red}</style><p>x</p>", "<style>"],
      ["<p>x</p><!-- note -->", "comments or a doctype"],
      ["<!DOCTYPE html><p>x</p>", "comments or a doctype"],
      ["<html><body bgcolor=red><p>x</p></body></html>", "<html>, <body>"],
      ["<td>stray</td>", "<td>"],
      ['<p id="top">x</p>', "the id attribute"],
      ['<p onclick="x()">x</p>', "the onclick attribute"],
      ['<a href=" java\tscript:x()">x</a>', "the href attribute"],
      ["<p {{attrs}}>x</p>", "the {{attrs}} attribute"],
    ])("%s stays in HTML mode and says why", async (html, reason) => {
      await open(html);
      const before = await value();
      expect(await page<string>("return note")).toContain(reason);
      expect(
        await page<string | null>(`return mode("visual").getAttribute("aria-disabled")`),
      ).toBe("true");
      await page(`mode("visual").click()`);
      expect(await page<boolean>(`return area.classList.contains("hidden")`)).toBe(false);
      expect(await value()).toBe(before);
    });

    test("Visual mode comes back once the HTML fits", async () => {
      await open("<table></table>");
      await page(
        `area.value = "<p>ok</p>"; area.dispatchEvent(new Event("input", { bubbles: true }))`,
      );
      await until(`mode("visual").getAttribute("aria-disabled") === "false"`);
      expect(await page<string>("return note")).toBe("");
      await switchTo("visual");
      expect(await page<string>("return doc.body.innerHTML")).toBe("<p>ok</p>");
    });

    test("a reply edits the text before the quoted email and keeps the quote", async () => {
      const start = "<p></p>";
      const quote =
        "<p>On Monday, a@example.org wrote:</p><blockquote><!-- x --><table><tr><td>Hi</table>" +
        "<script>parent.pwned = 1</script></blockquote>";
      await openVisual(start + quote, {
        htmlQuoteFrom: start.length,
        inboundId: "inb_x",
      });
      expect(await page<string>("return doc.body.innerHTML")).toBe("<p><br></p>");
      expect(await value()).toBe(start + quote);
      await page(`doc.body.focus(); doc.execCommand("insertText", false, "Thanks")`);
      expect(await value()).toBe(`<p>Thanks</p>${quote}`);
      await switchTo("html");
      await switchTo("visual");
      expect(await page<string>("return doc.body.innerText.trim()")).toBe("Thanks");
      /** A quote changed by hand is the writer's HTML now, and this one does not fit. */
      await switchTo("html");
      await page(
        `area.value = area.value.replace("Hi", "Ho"); area.dispatchEvent(new Event("input", { bubbles: true }))`,
      );
      await until(`mode("visual").getAttribute("aria-disabled") === "true"`);
    });
  });

  describe("editing", () => {
    test("real typing reaches the form field and the preview, as paragraphs", async () => {
      await openVisual("");
      expect(await value()).toBe("");
      await view.scrollTo("[data-editor-frame]");
      await view.click("[data-editor-frame]");
      await view.type("Hello {{name}} & co");
      await view.press("Enter");
      await view.type("Bye");
      const html = "<p>Hello {{name}} &amp; co</p>\n<p>Bye</p>";
      expect(await value()).toBe(html);
      await until(
        `document.querySelector(".live-html-preview-frame").contentDocument?.body?.innerText.includes("Bye")`,
      );
      await page(`doc.execCommand("selectAll"); doc.execCommand("delete")`);
      expect(await value()).toBe("");
    });

    test.each([
      ["bold", "<p><b>one</b></p>"],
      ["italic", "<p><i>one</i></p>"],
      ["underline", "<p><u>one</u></p>"],
      ["h1", "<h1>one</h1>"],
      ["h2", "<h2>one</h2>"],
      ["h3", "<h3>one</h3>"],
      ["insertUnorderedList", "<ul><li>one</li></ul>"],
      ["insertOrderedList", "<ol><li>one</li></ol>"],
      ["justifyCenter", '<p style="text-align: center;">one</p>'],
      ["justifyRight", '<p style="text-align: right;">one</p>'],
    ])("%s, and its button shows it", async (command, html) => {
      await openVisual("<p>one</p>");
      await page(`select("p"); tool("${command}").click()`);
      expect(await value()).toBe(html);
      expect(
        await page<string | null>(
          `return tool("${command}").getAttribute("aria-pressed")`,
        ),
      ).toBe("true");
      /** What was written opens again in Visual mode, unchanged. */
      await switchTo("html");
      await switchTo("visual");
      expect(await value()).toBe(html);
    });

    test("a heading pressed again is a paragraph, and clear removes the formatting", async () => {
      await openVisual("<h2>one</h2>");
      await page(`select("h2"); tool("h2").click()`);
      expect(await value()).toBe("<p>one</p>");
      await openVisual('<h2><b><span style="color:#ff0000">one</span></b></h2>');
      await page(`select("h2"); tool("clear").click()`);
      expect(await value()).toBe("<p>one</p>");
    });

    test("the text colour is an inline hex colour", async () => {
      await openVisual("<p>one</p>");
      await page(`
        select("p");
        const input = document.querySelector("[data-editor-colour]");
        input.value = "#1a7f37";
        input.dispatchEvent(new Event("change", { bubbles: true }));
      `);
      expect(await value()).toBe('<p><span style="color: #1a7f37;">one</span></p>');
    });

    test("clearing everything leaves an empty field, not an empty paragraph", async () => {
      await openVisual("<p>one</p><p>two</p>");
      await page(
        `doc.body.focus(); doc.execCommand("selectAll"); doc.execCommand("delete")`,
      );
      expect(await value()).toBe("");
    });

    test("Enter in text without a paragraph starts a paragraph", async () => {
      await openVisual("one");
      await view.scrollTo("[data-editor-frame]");
      await view.click("[data-editor-frame]");
      await page(`doc.getSelection().collapse(doc.body.firstChild, 3)`);
      await view.press("Enter");
      await view.type("two");
      expect(await value()).toContain("<p>two</p>");
      expect(await value()).not.toContain("<div");
    });

    test("nothing a browser extension adds reaches the email", async () => {
      await openVisual("<p>one</p>");
      await page(`
        doc.body.insertAdjacentHTML("beforeend", "<x-helper data-x='1'></x-helper>");
        doc.querySelector("p").setAttribute("data-gramm", "1");
        select("p"); tool("bold").click();
      `);
      expect(await value()).toBe("<p><b>one</b></p>");
    });
  });

  describe("links", () => {
    async function link(address: string, selector = "p"): Promise<void> {
      await page(`select("${selector}"); tool("link").click()`);
      await page(`
        const input = document.querySelector("[data-editor-link-address]");
        input.value = ${JSON.stringify(address)};
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      `);
    }

    test.each([
      ["https://example.com/a?b=1", "https://example.com/a?b=1"],
      ["example.com:8080/x", "https://example.com:8080/x"],
      ["hello@example.com", "mailto:hello@example.com"],
      ["{{link}}", "{{link}}"],
    ])("%s links the selection", async (typed, href) => {
      await openVisual("<p>one</p>");
      await link(typed);
      expect(await value()).toBe(`<p><a href="${href}">one</a></p>`);
    });

    test.each(["javascript:alert(1)", "data:text/html,x", "not a link", ""])(
      "%p is refused",
      async (typed) => {
        await openVisual("<p>one</p>");
        await link(typed);
        expect(await value()).toBe("<p>one</p>");
        expect(await page<string>("return note")).toContain("not a link address");
      },
    );

    test("in an empty editor, the address is the text", async () => {
      await openVisual("");
      await page(`
        tool("link").click();
        document.querySelector("[data-editor-link-address]").value = "example.com/a";
        document.querySelector("[data-editor-link-apply]").click();
      `);
      expect(await value()).toBe(
        '<p><a href="https://example.com/a">example.com/a</a></p>',
      );
    });

    test("changes, removes, and inserts one without a selection", async () => {
      await openVisual('<p><a href="https://example.com">one</a></p>');
      await link("https://example.org", "a");
      expect(await value()).toBe('<p><a href="https://example.org">one</a></p>');
      await page(`doc.getSelection().collapse(doc.querySelector("a").firstChild, 1)`);
      await page(`tool("link").click()`);
      await page(`document.querySelector("[data-editor-link-remove]").click()`);
      expect(await value()).toBe("<p>one</p>");
      await page(`
        doc.getSelection().collapse(doc.querySelector("p").lastChild, doc.querySelector("p").lastChild.length);
        tool("link").click();
        document.querySelector("[data-editor-link-address]").value = "example.com";
        document.querySelector("[data-editor-link-apply]").click();
      `);
      expect(await value()).toBe(
        '<p>one<a href="https://example.com">example.com</a></p>',
      );
    });
  });

  describe("pasted content is cleaned", () => {
    async function pasteInto(
      html: string,
      data: Record<string, string>,
    ): Promise<string> {
      await openVisual(html);
      await page(`doc.body.focus(); select("p"); paste(${JSON.stringify(data)})`);
      return value();
    }

    test("no script, handler, style, picture or colour", async () => {
      const html = await pasteInto("<p>x</p>", {
        "text/html": `<html><body><!--StartFragment--><style>p{}</style><script>parent.pwned=1</script>
          <h1 id="a" style="color:#fff" onclick="parent.pwned=1">Title</h1>
          <p class="c">One <strong>two</strong> <a href="javascript:parent.pwned=1" onmouseover="x()">three</a>
          <a href="https://example.com/" style="color:red">four</a><img src="${origin}/beacon/paste" onerror="parent.pwned=1"></p>
          <svg onload="parent.pwned=1"><text>no</text></svg><iframe srcdoc="<script>parent.parent.pwned=1</script>"></iframe>
          <!--EndFragment--></body></html>`,
      });
      expect(html.replace(/\s+/g, " ").replaceAll("&nbsp;", " ")).toBe(
        '<h1>Title</h1> <p>One <strong>two</strong> three <a href="https://example.com/">four</a></p>',
      );
      expect(await page<boolean>(`return "pwned" in window`)).toBe(false);
      expect(beacons).toEqual([]);
    });

    test("Google Docs: its wrapper goes, bold and italic stay", async () => {
      expect(
        await pasteInto("<p>x</p>", {
          "text/html":
            '<b style="font-weight:normal"><p dir="ltr"><span style="font-weight:700">bold</span>' +
            '<span style="font-style:italic;color:#111"> italic</span></p><ul><li><p>item</p></li></ul></b>',
        }),
      ).toMatch(
        /<b>bold<\/b><i>( |&nbsp;)italic<\/i>[\s\S]*<ul><li>(<p>)?item(<\/p>)?<\/li><\/ul>/,
      );
    });

    test("Google Docs: a few plain words do not turn bold", async () => {
      expect(
        await pasteInto("<p>x</p>", {
          "text/html": '<b style="font-weight:normal"><span>plain</span></b>',
        }),
      ).toBe("<p>plain</p>");
    });

    test("a table becomes one line per row", async () => {
      const html = await pasteInto("<p>x</p>", {
        "text/html": "<table><tr><td>a</td><td>b</td></tr><tr><td>c</td></tr></table>",
      });
      expect(html.replaceAll("&nbsp;", " ").replace(/ <\/p>/g, "</p>")).toBe(
        "<p>a b</p>\n<p>c</p>",
      );
    });

    test("plain text keeps its lines and is never HTML", async () => {
      expect(
        await pasteInto("<p>x</p>", { "text/plain": "a <b>\r\nb\r\n\r\nc {{name}}" }),
      ).toBe("<p>a &lt;b&gt;<br>b</p>\n<p>c {{name}}</p>");
    });

    test("a word joins the sentence it is pasted into", async () => {
      await openVisual("<p>one three</p>");
      await page(`
        doc.body.focus();
        doc.getSelection().collapse(doc.querySelector("p").firstChild, 4);
        paste({ "text/html": "<p>two </p>" });
      `);
      expect((await value()).replace("&nbsp;", " ")).toBe("<p>one two three</p>");
    });

    test("a copied {{variable}} link stays one", async () => {
      expect(
        await pasteInto("<p>x</p>", {
          "text/html": `<a href="${origin}/%7B%7Blink%7D%7D">go</a>`,
        }),
      ).toBe('<p><a href="{{link}}">go</a></p>');
    });
  });

  describe("nothing in the frame runs or loads", () => {
    test("not even markup put there past every check", async () => {
      beacons.length = 0;
      await openVisual("<p>x</p>");
      await page(`
        doc.body.insertAdjacentHTML("beforeend",
          '<img src="${origin}/beacon/img" onerror="parent.pwned = 1">' +
          '<div style="background:url(${origin}/beacon/css)">x</div>' +
          '<iframe src="${origin}/beacon/frame"></iframe>' +
          '<a id="j" href="javascript:parent.pwned = 1">x</a><button onclick="parent.pwned = 1">x</button>');
        const script = doc.createElement("script");
        script.textContent = "parent.pwned = 1";
        doc.body.append(script);
        const remote = doc.createElement("script");
        remote.src = "${origin}/beacon/script";
        doc.body.append(remote);
        doc.querySelector("button").click();
      `);
      await Bun.sleep(300);
      expect(await page<boolean>(`return "pwned" in window`)).toBe(false);
      expect(beacons).toEqual([]);
    });

    test("not while HTML is read to check or clean it", async () => {
      beacons.length = 0;
      const hostile =
        `<img src="${origin}/beacon/read" onerror="window.pwned = 1; parent.pwned = 1">` +
        `<script>window.pwned = 1</script><svg onload="window.pwned = 1"></svg>` +
        `<iframe src="${origin}/beacon/read-frame"></iframe>`;
      /** The check of the field's HTML, on load and after typing. */
      await open(hostile, { inboundId: "inb_x" });
      await page(`area.dispatchEvent(new Event("input", { bubbles: true }))`);
      await Bun.sleep(400);
      expect(await page<string>("return note")).toContain("Visual editing is off");
      expect(await page<boolean>(`return "pwned" in window`)).toBe(false);
      /** The cleaning of a paste. */
      await openVisual("<p>x</p>", { inboundId: "inb_x" });
      await page(
        `doc.body.focus(); paste({ "text/html": ${JSON.stringify(hostile).replaceAll("</", "<\\/")} })`,
      );
      await Bun.sleep(300);
      expect(await value()).toBe("<p>x</p>");
      expect(await page<boolean>(`return "pwned" in window`)).toBe(false);
      expect(beacons).toEqual([]);
    });

    test("a remote picture is kept and not fetched on an untrusted page", async () => {
      beacons.length = 0;
      const html = `<p><img src="${origin}/beacon/kept" alt="logo">x</p>`;
      await openVisual(html, { inboundId: "inb_x" });
      await page(`select("p"); tool("justifyCenter").click()`);
      await Bun.sleep(300);
      expect(await value()).toContain(`<img src="${origin}/beacon/kept" alt="logo">`);
      expect(beacons).toEqual([]);
    });
  });

  describe("keyboard and names", () => {
    test("the toolbar is one Tab stop with arrow keys, and everything has a name", async () => {
      await openVisual("<p>x</p>");
      const press = (key: string): Promise<string | null> =>
        page(`
          const bar = document.querySelector("[role=toolbar]");
          if (!bar.contains(document.activeElement)) tool("bold").focus();
          document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "${key}", bubbles: true, cancelable: true }));
          return document.activeElement.getAttribute("aria-label");
        `);
      expect(await press("ArrowRight")).toBe("Italic");
      expect(await press("End")).toBe("Clear formatting");
      expect(await press("ArrowRight")).toBe("Bold");
      expect(await press("ArrowLeft")).toBe("Clear formatting");
      expect(await press("Home")).toBe("Bold");
      expect(
        await page<number>(
          `return document.querySelectorAll('[role=toolbar] [tabindex="0"]').length`,
        ),
      ).toBe(1);
      expect(
        await page<string[]>(
          `return [...document.querySelectorAll("[role=toolbar] button, [role=toolbar] input")].map((el) => el.getAttribute("aria-label")).filter((name) => !name)`,
        ),
      ).toEqual([]);
      expect(
        await page<Array<string | null>>(
          `return ["role", "aria-multiline", "aria-label"].map((name) => doc.body.getAttribute(name))`,
        ),
      ).toEqual(["textbox", "true", "HTML Body, visual editor"]);
    });

    test("a formatting button leaves the caret in the editor", async () => {
      await openVisual("<p>x</p>");
      await page(`tool("bold").focus(); tool("bold").click()`);
      expect(await page<boolean>("return document.activeElement === frame")).toBe(true);
    });

    test("Ctrl+K opens the link field, Escape goes back", async () => {
      await openVisual("<p>one</p>");
      await page(
        `doc.body.focus(); select("p"); doc.body.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }))`,
      );
      expect(
        await page<string | null>(
          `return document.activeElement.getAttribute("aria-label")`,
        ),
      ).toBe("Link address");
      await page(
        `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`,
      );
      expect(
        await page<boolean>(
          `return document.activeElement === frame && doc.getSelection().toString() === "one"`,
        ),
      ).toBe(true);
    });
  });

  test("the chosen mode is remembered, on the other pages too", async () => {
    await openVisual("<p>x</p>");
    await switchTo("html");
    await view.navigate(`${origin}/templates`);
    expect(
      await page<string | null>(`return mode("html").getAttribute("aria-pressed")`),
    ).toBe("true");
    await switchTo("visual");
    await view.navigate(`${origin}/send?again`);
    await until(READY);
  });
});
