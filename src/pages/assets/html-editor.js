/*
 * BunMail's visual HTML editor (#540), loaded by the pages with an
 * `HtmlEditor` (`components/html-editor.tsx`): Send, reply, templates.
 *
 * The form's `<textarea>` stays the source of truth. Visual mode shows its
 * HTML in an editable iframe and writes back only when something was
 * edited, so switching modes never changes a character. HTML the editor
 * could damage (tables, `<style>`, comments) keeps the HTML mode, and the
 * page says why. Without this script the textarea works on its own.
 *
 * Safety: the frame starts empty, under the email preview's policy
 * (`data-editor-csp`: no script, no remote load), and only elements and attributes
 * on the lists below are ever created in it. Its sandbox has
 * `allow-scripts` only because WebKit does not run this page's listeners
 * on a frame without it, which would leave a paste uncleaned.
 */
(function () {
  "use strict";

  /** Where the last chosen mode is remembered. */
  var MODE_KEY = "bm-editor-mode";

  /** A lookup of space-separated names. */
  function names(list) {
    var set = Object.create(null);
    list.split(" ").forEach(function (name) {
      set[name] = true;
    });
    return set;
  }

  /** What Visual mode can show and give back unharmed. */
  var TAGS = names(
    "p div br hr h1 h2 h3 h4 h5 h6 b strong i em u s strike del ins sub sup small " +
      "mark code pre blockquote ul ol li a span font center img",
  );
  /** Attributes kept on every element, and on some. */
  var ATTRIBUTES = names("style class align dir lang title");
  var TAG_ATTRIBUTES = {
    a: names("href target rel"),
    img: names("src alt width height border"),
    font: names("color face size"),
    ol: names("start type"),
    ul: names("type"),
    li: names("value"),
    hr: names("width size"),
  };
  var BLOCKS = names("p div h1 h2 h3 h4 h5 h6 ul ol li blockquote pre hr center");

  /** Pasted elements kept (the value is the name they become); others keep only their text. */
  var PASTED = {
    p: "p",
    div: "p",
    tr: "p",
    br: "br",
    hr: "hr",
    h1: "h1",
    h2: "h2",
    h3: "h3",
    h4: "h3",
    h5: "h3",
    h6: "h3",
    b: "b",
    strong: "strong",
    i: "i",
    em: "em",
    u: "u",
    s: "s",
    strike: "s",
    del: "s",
    sub: "sub",
    sup: "sup",
    code: "code",
    pre: "pre",
    blockquote: "blockquote",
    ul: "ul",
    ol: "ol",
    li: "li",
    a: "a",
  };
  /** Elements whose text is not text: left out with everything in them. */
  var DROPPED = names(
    "script style head title meta link base template noscript iframe object embed " +
      "svg math xml textarea select button audio video canvas",
  );

  /** False for a link that would run code instead of opening an address. */
  function isSafeHref(value) {
    // eslint-disable-next-line no-control-regex
    var plain = value.replace(/[\u0000-\u0020]/g, "").toLowerCase();
    return !/^(javascript|vbscript|data):/.test(plain);
  }

  /** True when Visual mode keeps this attribute as it is. */
  function isKept(tag, name, value) {
    if (name === "href" && !isSafeHref(value)) return false;
    if (ATTRIBUTES[name]) return true;
    return Boolean(TAG_ATTRIBUTES[tag] && TAG_ATTRIBUTES[tag][name]);
  }

  /** Parses HTML into an inert document: nothing in it runs or loads. */
  function parse(html) {
    return new DOMParser().parseFromString(html, "text/html").body;
  }

  /**
   * What in `html` Visual mode would lose, as short names; empty when it
   * can be edited. The source is scanned as well as the parsed tree: the
   * parser silently drops a stray `<td>` or `<body>`.
   */
  function findUnsupported(html) {
    var found = [];
    function add(name) {
      if (found.indexOf(name) === -1) found.push(name);
    }
    (html.match(/<(?:!|\?|\/?[a-z][^\s/>]*)/gi) || []).forEach(function (start) {
      var name = start.replace(/^<\/?/, "").toLowerCase();
      if (name === "!") add("comments or a doctype");
      else if (!TAGS[name]) add("<" + name + ">");
    });
    if (found.length > 0) return found;
    parse(html)
      .querySelectorAll("*")
      .forEach(function (el) {
        Array.from(el.attributes).forEach(function (attribute) {
          if (!isKept(el.localName, attribute.name, attribute.value)) {
            add("the " + attribute.name + " attribute");
          }
        });
      });
    return found;
  }

  /** Copies the children of `from` into `to`, keeping only what the lists allow. */
  function copyKnown(from, to) {
    from.childNodes.forEach(function (node) {
      if (node.nodeType === Node.TEXT_NODE) {
        to.appendChild(to.ownerDocument.createTextNode(node.data));
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE || DROPPED[node.localName]) return;
      var target = to;
      if (TAGS[node.localName]) {
        target = to.ownerDocument.createElement(node.localName);
        Array.from(node.attributes).forEach(function (attribute) {
          if (isKept(node.localName, attribute.name, attribute.value)) {
            target.setAttribute(attribute.name, attribute.value);
          }
        });
        to.appendChild(target);
      }
      copyKnown(node, target);
    });
  }

  function isBlock(node) {
    return node.nodeType === Node.ELEMENT_NODE && Boolean(BLOCKS[node.localName]);
  }

  /** True when there is nothing to read: no text, picture or line. */
  function isBlank(node) {
    if (node.nodeType === Node.TEXT_NODE) return !/[^\s\u00a0]/.test(node.data);
    if (node.nodeType !== Node.ELEMENT_NODE) return true;
    if (node.localName === "img" || node.localName === "hr") return false;
    return Array.from(node.childNodes).every(isBlank);
  }

  /**
   * Splits every paragraph or heading that holds a block (browsers put a
   * new list inside the paragraph it was made from): as HTML it would come
   * back as an empty paragraph, the list, and another empty paragraph.
   */
  function splitTextBlocks(root) {
    Array.from(root.querySelectorAll("p, h1, h2, h3, h4, h5, h6"))
      .toReversed()
      .forEach(function (el) {
        var children = Array.from(el.childNodes);
        if (!children.some(isBlock)) return;
        var run = null;
        children.forEach(function (child) {
          if (isBlock(child)) {
            run = null;
            el.parentNode.insertBefore(child, el);
            return;
          }
          if (!run) {
            run = el.cloneNode(false);
            el.parentNode.insertBefore(run, el);
          }
          run.appendChild(child);
        });
        var parent = el.parentNode;
        parent.removeChild(el);
      });
  }

  /** `rgb(1, 2, 3)` as `#010203`: some mail clients only read hex colours. */
  function hexColours(style) {
    return style.replace(
      /\brgb\(\s*(\d{1,3}),\s*(\d{1,3}),\s*(\d{1,3})\s*\)/gi,
      function (_match, r, g, b) {
        return (
          "#" +
          [r, g, b]
            .map(function (part) {
              return Math.min(Number(part), 255).toString(16).padStart(2, "0");
            })
            .join("")
        );
      },
    );
  }

  /** The edited document as HTML, without what the browser or an extension added. */
  function serialize(body) {
    var root = document.implementation.createHTMLDocument("").body;
    copyKnown(body, root);
    if (isBlank(root)) return "";
    splitTextBlocks(root);
    /* The line break WebKit leaves at the end of a block shows nothing. */
    root.querySelectorAll("br:last-child").forEach(function (el) {
      var before = el.previousSibling;
      if (
        !el.nextSibling &&
        isBlock(el.parentNode) &&
        before &&
        before.localName !== "br"
      ) {
        el.remove();
      }
    });
    root.querySelectorAll("[style]").forEach(function (el) {
      var style = hexColours(el.getAttribute("style"));
      if (style.trim()) el.setAttribute("style", style);
      else el.removeAttribute("style");
    });
    root.querySelectorAll("span").forEach(function (el) {
      if (el.attributes.length === 0) el.replaceWith.apply(el, Array.from(el.childNodes));
    });
    /* One block per line, so the HTML mode stays readable. */
    Array.from(root.children).forEach(function (el) {
      if (isBlock(el) && el.nextSibling && isBlock(el.nextSibling)) el.after("\n");
    });
    return root.innerHTML;
  }

  /* ─── Paste ─── */

  /** The address of a pasted link, or null when it is not one worth keeping. */
  function pastedHref(value) {
    var href = value.trim();
    /* A copied `{{variable}}` link comes back resolved against this page. */
    var variable = /\/(?:%7B|\{){2}(\w+)(?:%7D|\}){2}$/i.exec(href);
    if (variable && href.indexOf(location.origin + "/") === 0) {
      return "{{" + variable[1] + "}}";
    }
    return /^(https?:|mailto:|tel:|\{\{)/i.test(href) ? href : null;
  }

  /** The formatting a pasted element carries in its style (Google Docs, Word). */
  function styledAs(el) {
    var style = el.style;
    var wrappers = [];
    if (/^(bold|bolder|[6-9]00)$/.test(style.fontWeight)) wrappers.push("b");
    if (style.fontStyle === "italic") wrappers.push("i");
    var line = style.textDecorationLine || style.textDecoration || "";
    if (/underline/.test(line) && el.localName !== "a") wrappers.push("u");
    if (/line-through/.test(line)) wrappers.push("s");
    return wrappers;
  }

  /** Copies pasted nodes: structure, links and emphasis, no colours, fonts or pictures. */
  function copyPasted(from, to) {
    from.childNodes.forEach(function (node) {
      if (node.nodeType === Node.TEXT_NODE) {
        to.appendChild(to.ownerDocument.createTextNode(node.data));
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE || DROPPED[node.localName]) return;
      var target = to;
      function enter(name) {
        target = target.appendChild(to.ownerDocument.createElement(name));
      }
      var name = Object.hasOwn(PASTED, node.localName) ? PASTED[node.localName] : null;
      /* Google Docs wraps everything in `<b style="font-weight:normal">`. */
      if (
        (name === "b" || name === "strong") &&
        /^(normal|400)$/.test(node.style.fontWeight)
      ) {
        name = null;
      }
      if (name === "a") {
        var href = pastedHref(node.getAttribute("href") || "");
        if (href) {
          enter("a");
          target.setAttribute("href", href);
        }
      } else if (name) {
        enter(name);
      }
      if (node.style && !/^h\d$/.test(name || "")) {
        styledAs(node).forEach(function (wrapper) {
          if (wrapper !== name && !(wrapper === "b" && name === "strong")) enter(wrapper);
        });
      }
      copyPasted(node, target);
      if (node.localName === "td" || node.localName === "th") to.append(" ");
    });
  }

  /** Clipboard or dropped content as clean HTML, ready to insert; empty when it has none. */
  function cleanPaste(data) {
    var root = document.implementation.createHTMLDocument("").body;
    var html = data.getData("text/html");
    if (html) {
      copyPasted(parse(html), root);
      /* Wrappers around blocks (a bold span around paragraphs) go, their content stays. */
      root.querySelectorAll("b, strong, i, em, u, s, a").forEach(function (el) {
        if (Array.from(el.querySelectorAll("*")).some(isBlock)) {
          el.replaceWith.apply(el, Array.from(el.childNodes));
        }
      });
      splitTextBlocks(root);
      Array.from(root.childNodes).forEach(function (node) {
        if (isBlank(node) && node.localName !== "br") {
          /* A blank between two words is a space; between blocks it is only layout. */
          var between = node.previousSibling && node.nextSibling;
          if (!between || isBlock(node.previousSibling) || isBlock(node.nextSibling)) {
            node.remove();
          }
        }
      });
    } else {
      var paragraphs = data
        .getData("text/plain")
        .replace(/\r\n?/g, "\n")
        .split(/\n{2,}/);
      paragraphs.forEach(function (text) {
        var p = root.appendChild(root.ownerDocument.createElement("p"));
        text.split("\n").forEach(function (line, index) {
          if (index > 0) p.appendChild(root.ownerDocument.createElement("br"));
          p.append(line);
        });
      });
    }
    if (isBlank(root) && !root.textContent) return "";
    /* One paragraph joins the sentence it is pasted into. */
    var only = root.children.length === 1 && root.childNodes.length === 1;
    return only && root.firstChild.localName === "p"
      ? root.firstChild.innerHTML
      : root.innerHTML;
  }

  /* ─── Links ─── */

  /** What was typed as a link address, completed; null when it is not one. */
  function linkAddress(typed) {
    var value = typed.trim();
    if (/^\{\{\{?\w+\}?\}\}\S*$/.test(value)) return value;
    if (/^(https?:\/\/|mailto:|tel:)\S+$/i.test(value)) return value;
    if (/^[^\s@:/]+@[^\s@:/]+\.[^\s@:/]+$/.test(value)) return "mailto:" + value;
    if (/^[\w-]+(\.[\w-]+)+(:\d+)?([/?#]\S*)?$/.test(value)) return "https://" + value;
    return null;
  }

  /* ─── One editor ─── */

  function initEditor(root) {
    var textarea = root.querySelector("textarea");
    var visual = root.querySelector("[data-editor-visual]");
    var frame = root.querySelector("[data-editor-frame]");
    var note = root.querySelector("[data-editor-note]");
    var modes = Array.from(root.querySelectorAll("[data-editor-mode]"));
    var toolbar = root.querySelector("[role=toolbar]");
    var tools = Array.from(toolbar.querySelectorAll("button, input"));
    var colour = root.querySelector("[data-editor-colour]");
    var linkPanel = root.querySelector("[data-editor-link]");
    var linkInput = root.querySelector("[data-editor-link-address]");
    var linkRemove = root.querySelector("[data-editor-link-remove]");

    /*
     * A reply: the quoted email is not the writer's and rarely fits Visual
     * mode, so it stays out of the editor and is kept as it is. It is the
     * end of the HTML the page was served with.
     */
    var quoteFrom = root.getAttribute("data-quote-from");
    var quote = quoteFrom === null ? "" : textarea.defaultValue.slice(Number(quoteFrom));

    var isVisual = false;
    /** The frame's document while Visual mode is ready, else null. */
    var doc = null;
    /** The textarea's value Visual mode was opened with, and what it reads as unedited. */
    var opened = { value: "", html: "", quote: "" };
    /** The value this script last saw or wrote. */
    var known = "";
    var linkRange = null;

    /** Splits the current value into the part to edit and the quoted email. */
    function split(value) {
      return quote && value.endsWith(quote)
        ? { html: value.slice(0, value.length - quote.length), quote: quote }
        : { html: value, quote: "" };
    }

    function say(text) {
      note.textContent = text;
      note.classList.toggle("hidden", text === "");
    }

    /** Allows or refuses Visual mode for the current HTML, saying why not. */
    function checkVisual() {
      var found = findUnsupported(split(textarea.value).html);
      var visualButton = modes.find(function (button) {
        return button.getAttribute("data-editor-mode") === "visual";
      });
      visualButton.setAttribute("aria-disabled", String(found.length > 0));
      say(
        found.length === 0
          ? ""
          : "Visual editing is off: this HTML has " +
              found.slice(0, 3).join(", ") +
              (found.length > 3 ? " and more" : "") +
              ", which it could change. Keep editing it as HTML.",
      );
      return found.length === 0;
    }

    function showMode() {
      visual.classList.toggle("hidden", !isVisual);
      textarea.classList.toggle("hidden", isVisual);
      modes.forEach(function (button) {
        var active = (button.getAttribute("data-editor-mode") === "visual") === isVisual;
        button.setAttribute("aria-pressed", String(active));
      });
    }

    /** Writes the edited document to the form field (and so to the live preview). */
    function write() {
      if (!doc) return;
      var html = serialize(doc.body);
      known = html === opened.html ? opened.value : html + opened.quote;
      if (textarea.value === known) return;
      textarea.value = known;
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    }

    function fitHeight() {
      if (doc) {
        var height = Math.max(256, Math.min(doc.body.scrollHeight, 640));
        frame.style.height = height + "px";
      }
    }

    /* ─── Selection and commands ─── */

    /** Puts the caret at the start when the document has none yet. */
    function ensureSelection() {
      var selection = doc.getSelection();
      if (selection.rangeCount > 0 && doc.body.contains(selection.anchorNode)) return;
      var range = doc.createRange();
      range.selectNodeContents(doc.body.firstElementChild || doc.body);
      range.collapse(true);
      selection.removeAllRanges();
      selection.addRange(range);
    }

    function focusEditor() {
      frame.contentWindow.focus();
      doc.body.focus({ preventScroll: true });
      ensureSelection();
    }

    /** Runs an editing command; `css` writes inline styles instead of old tags. */
    function run(command, value, css) {
      doc.execCommand("styleWithCSS", false, String(Boolean(css)));
      doc.execCommand(command, false, value);
    }

    function currentBlock() {
      return String(doc.queryCommandValue("formatBlock")).toLowerCase();
    }

    function currentLink() {
      var node = doc.getSelection().anchorNode;
      var el = node && (node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement);
      return el ? el.closest("a") : null;
    }

    var commands = {
      bold: function () {
        run("bold");
      },
      italic: function () {
        run("italic");
      },
      underline: function () {
        run("underline");
      },
      insertUnorderedList: function () {
        run("insertUnorderedList");
      },
      insertOrderedList: function () {
        run("insertOrderedList");
      },
      justifyLeft: function () {
        run("justifyLeft", null, true);
      },
      justifyCenter: function () {
        run("justifyCenter", null, true);
      },
      justifyRight: function () {
        run("justifyRight", null, true);
      },
      foreColor: function () {
        run("foreColor", colour.value, true);
      },
      clear: function () {
        run("removeFormat");
        if (/^h\d$/.test(currentBlock())) run("formatBlock", "<p>");
      },
    };
    ["h1", "h2", "h3"].forEach(function (name) {
      commands[name] = function () {
        run("formatBlock", currentBlock() === name ? "<p>" : "<" + name + ">");
      };
    });

    /** Shows which formatting the caret is in. */
    function updateToolbar() {
      if (!doc) return;
      tools.forEach(function (tool) {
        if (!tool.hasAttribute("aria-pressed")) return;
        var command = tool.getAttribute("data-editor-command");
        var on = /^h\d$/.test(command)
          ? currentBlock() === command
          : command === "link"
            ? currentLink() !== null
            : doc.queryCommandState(command);
        tool.setAttribute("aria-pressed", String(on));
      });
    }

    function runTool(command) {
      if (!doc) return;
      if (command === "link") {
        openLinkPanel();
        return;
      }
      focusEditor();
      commands[command]();
      write();
      updateToolbar();
    }

    /* ─── The link panel ─── */

    function openLinkPanel() {
      ensureSelection();
      var link = currentLink();
      if (link) doc.getSelection().selectAllChildren(link);
      linkRange = doc.getSelection().getRangeAt(0).cloneRange();
      linkInput.value = link ? link.getAttribute("href") || "" : "";
      linkInput.removeAttribute("aria-invalid");
      linkRemove.classList.toggle("hidden", !link);
      linkPanel.classList.remove("hidden");
      linkInput.focus();
      linkInput.select();
    }

    function closeLinkPanel() {
      linkPanel.classList.add("hidden");
      say("");
      if (!doc) return;
      focusEditor();
      if (linkRange) {
        doc.getSelection().removeAllRanges();
        doc.getSelection().addRange(linkRange);
      }
    }

    function applyLink() {
      var address = linkAddress(linkInput.value);
      if (!address) {
        linkInput.setAttribute("aria-invalid", "true");
        say(
          "That is not a link address. Use a web address, an email address or a {{variable}}.",
        );
        linkInput.focus();
        return;
      }
      closeLinkPanel();
      var selection = doc.getSelection();
      if (selection.isCollapsed) {
        /* Nothing selected: the address itself becomes the linked text. */
        var text = linkInput.value.trim();
        run("insertText", text);
        var end = selection.focusOffset;
        selection.setBaseAndExtent(
          selection.focusNode,
          Math.max(0, end - text.length),
          selection.focusNode,
          end,
        );
      }
      run("createLink", address);
      selection.collapseToEnd();
      write();
      updateToolbar();
    }

    /* ─── The editable document ─── */

    function insert(data) {
      var files = Array.from(data.types || []).indexOf("Files") !== -1;
      var html = cleanPaste(data);
      if (html) {
        run("insertHTML", html);
        write();
      } else if (files) {
        say("Pictures cannot be added here. In HTML, use an <img> with a web address.");
      }
    }

    function listen() {
      doc.addEventListener("input", function () {
        if (!doc.body.firstChild) {
          doc.body.innerHTML = "<p><br></p>";
          doc.getSelection().removeAllRanges();
          ensureSelection();
        }
        write();
        fitHeight();
        updateToolbar();
      });
      doc.addEventListener("selectionchange", updateToolbar);
      doc.addEventListener("paste", function (event) {
        event.preventDefault();
        insert(event.clipboardData);
      });
      doc.addEventListener("beforeinput", function (event) {
        if (event.inputType !== "insertFromDrop" || !event.dataTransfer) return;
        event.preventDefault();
        var target = event.getTargetRanges()[0];
        if (target) {
          doc
            .getSelection()
            .setBaseAndExtent(
              target.startContainer,
              target.startOffset,
              target.endContainer,
              target.endOffset,
            );
        }
        insert(event.dataTransfer);
      });
      /* A dropped file would replace the document with itself. */
      ["dragover", "drop"].forEach(function (type) {
        doc.addEventListener(type, function (event) {
          if (Array.from(event.dataTransfer.types).indexOf("Files") === -1) return;
          event.preventDefault();
          if (type === "drop") insert(event.dataTransfer);
        });
      });
      /* A link is there to be edited, not followed. */
      ["click", "auxclick"].forEach(function (type) {
        doc.addEventListener(type, function (event) {
          if (event.target.closest && event.target.closest("a")) event.preventDefault();
        });
      });
      doc.addEventListener("keydown", function (event) {
        if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key === "k") {
          event.preventDefault();
          openLinkPanel();
        }
      });
    }

    /** Opens the current HTML in a fresh frame (so undo never reaches an older one). */
    function openVisual() {
      doc = null;
      known = textarea.value;
      frame.srcdoc =
        '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">' +
        '<meta http-equiv="Content-Security-Policy" content="' +
        root.getAttribute("data-editor-csp") +
        '"><title>Editor</title><style>:root{color-scheme:light}html{height:100%;background:#fff}' +
        "body{box-sizing:border-box;min-height:100%;margin:0;padding:12px;outline:none;" +
        "overflow-wrap:anywhere}</style></head><body></body></html>";
    }

    frame.addEventListener("load", function () {
      if (!isVisual || !frame.srcdoc) return;
      doc = frame.contentDocument;
      var part = split(known);
      copyKnown(parse(part.html), doc.body);
      if (!doc.body.firstChild) doc.body.appendChild(doc.createElement("p"));
      /* An empty paragraph has no height, so no place for the caret. */
      doc.body
        .querySelectorAll("p, div, h1, h2, h3, h4, h5, h6, li")
        .forEach(function (el) {
          if (!el.firstChild) el.appendChild(doc.createElement("br"));
        });
      opened = { value: known, html: serialize(doc.body), quote: part.quote };
      doc.body.contentEditable = "true";
      doc.body.setAttribute("role", "textbox");
      doc.body.setAttribute("aria-multiline", "true");
      doc.body.setAttribute("aria-label", frame.title);
      doc.execCommand("defaultParagraphSeparator", false, "p");
      listen();
      fitHeight();
      updateToolbar();
      root.setAttribute("data-editor-ready", "");
    });

    function setMode(wantVisual) {
      isVisual = wantVisual && checkVisual();
      root.removeAttribute("data-editor-ready");
      linkPanel.classList.add("hidden");
      showMode();
      if (isVisual) {
        openVisual();
      } else {
        doc = null;
        checkVisual();
      }
    }

    /* ─── Wiring ─── */

    modes.forEach(function (button) {
      button.addEventListener("click", function () {
        var wantVisual = button.getAttribute("data-editor-mode") === "visual";
        if (wantVisual === isVisual || (wantVisual && !checkVisual())) return;
        try {
          localStorage.setItem(MODE_KEY, wantVisual ? "visual" : "html");
        } catch {
          /* Storage off: the choice lasts until the page is left. */
        }
        setMode(wantVisual);
      });
    });

    tools.forEach(function (tool, index) {
      tool.tabIndex = index === 0 ? 0 : -1;
      if (tool.localName === "button") {
        /* Keeps the selection in the editor while a button is clicked. */
        tool.addEventListener("mousedown", function (event) {
          event.preventDefault();
        });
        tool.addEventListener("click", function () {
          runTool(tool.getAttribute("data-editor-command"));
        });
      }
    });
    colour.addEventListener("change", function () {
      runTool("foreColor");
    });
    /* One Tab stop for the toolbar, arrow keys inside it (the ARIA toolbar pattern). */
    toolbar.addEventListener("keydown", function (event) {
      var index = tools.indexOf(document.activeElement);
      if (index === -1) return;
      var next = {
        ArrowRight: (index + 1) % tools.length,
        ArrowLeft: (index - 1 + tools.length) % tools.length,
        Home: 0,
        End: tools.length - 1,
      }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      tools[index].tabIndex = -1;
      tools[next].tabIndex = 0;
      tools[next].focus();
    });

    linkPanel.addEventListener("click", function (event) {
      var button = event.target.closest("button");
      if (!button) return;
      if (button.hasAttribute("data-editor-link-apply")) applyLink();
      else {
        closeLinkPanel();
        if (button === linkRemove) {
          run("unlink");
          write();
          updateToolbar();
        }
      }
    });
    linkInput.addEventListener("keydown", function (event) {
      if (event.key === "Enter") {
        /* Never submits the form around it. */
        event.preventDefault();
        applyLink();
      } else if (event.key === "Escape") {
        event.preventDefault();
        closeLinkPanel();
      }
    });

    var timer = null;
    textarea.addEventListener("input", function () {
      if (isVisual) return;
      clearTimeout(timer);
      timer = setTimeout(function () {
        if (!isVisual) checkVisual();
      }, 200);
    });
    root.querySelector("label").addEventListener("click", function () {
      if (isVisual && doc) focusEditor();
    });
    /* The browser may put back a typed value after this ran (the back button). */
    window.addEventListener("pageshow", function () {
      if (isVisual && textarea.value !== known) setMode(true);
    });

    var stored = null;
    try {
      stored = localStorage.getItem(MODE_KEY);
    } catch {
      /* Storage off: start in the default mode. */
    }
    root.querySelectorAll("[data-editor-modes]").forEach(function (el) {
      el.classList.remove("hidden");
    });
    setMode(stored !== "html");
  }

  document.addEventListener("DOMContentLoaded", function () {
    document.querySelectorAll("[data-html-editor]").forEach(initEditor);
  });
})();
