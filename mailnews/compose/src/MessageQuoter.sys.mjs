/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Turns a message into the HTML quoted in a reply, the way libmime does when
 * quoting, and implements nsIMsgQuote on top of that.
 */

import {
  buildDisplayTree,
  readDisplayOptions,
} from "moz-src:///comm/mailnews/compose/src/MessageDisplayTree.sys.mjs";
import {
  dataURL,
  decodeText,
  escapeHTML,
  headerBlock,
  messageHeaders,
  rawHeader,
  readMessage,
  replaceCidReferences,
} from "moz-src:///comm/mailnews/compose/src/MessageParts.sys.mjs";

/**
 * @import {DisplayNode} from "moz-src:///comm/mailnews/compose/src/MessageDisplayTree.sys.mjs"
 * @import {MessageData, MessagePart} from "moz-src:///comm/mailnews/compose/src/MessageParts.sys.mjs"
 */

const lazy = {};
ChromeUtils.defineLazyGetter(lazy, "mimeBundle", () =>
  Services.strings.createBundle("chrome://messenger/locale/mime.properties")
);
ChromeUtils.defineLazyGetter(lazy, "log", () =>
  console.createInstance({
    logModule: "mail.compose.quoter",
    maxLogLevel: "Warn",
    maxLogLevelPref: "mail.compose.draftloader.loglevel",
  })
);

const MAX_CITE_LEVEL = 100;
const PRE = '<pre wrap class="moz-quote-pre">\n';
const BLOCKQUOTE = "<blockquote type=cite>";

/** Richtext tags, mapped to [open, close, enriched, richtext]. */
const RICHTEXT_TAGS = {
  BIGGER: ['<FONT SIZE="+1">', "</FONT>", true, true],
  BLINK: ["<BLINK>", "</BLINK>", true, true],
  BOLD: ["<B>", "</B>", true, true],
  CENTER: ["<CENTER>", "</CENTER>", true, true],
  COMMENT: ["<!-- ", " -->", false, true],
  EXCERPT: ["<BLOCKQUOTE>", "</BLOCKQUOTE>", true, true],
  FIXED: ["<TT>", "</TT>", true, true],
  FLUSHBOTH: ["<P ALIGN=JUSTIFY>", "</P>", true, false],
  FLUSHLEFT: ["<P ALIGN=LEFT>", "</P>", true, true],
  FLUSHRIGHT: ["<P ALIGN=RIGHT>", "</P>", true, true],
  FOOTING: ["<H6>", "</H6>", false, true],
  HEADING: ["<H6>", "</H6>", false, true],
  INDENT: ["<UL>", "</UL>", true, true],
  INDENTRIGHT: ["", "", true, true],
  ITALIC: ["<I>", "</I>", true, true],
  LT: ["&lt;", "", false, true],
  NL: ["<BR>", "", false, true],
  NOFILL: ["<NOBR>", "</NOBR>", true, false],
  OUTDENT: ["", "", false, true],
  OUTDENTRIGHT: ["", "", false, true],
  PARAM: ["<!-- ", " -->", true, false],
  PARAGRAPH: ["<P>", "", false, true],
  SAMEPAGE: ["", "", false, true],
  SIGNATURE: ['<I><FONT SIZE="-1">', "</FONT></I>", false, true],
  SMALLER: ['<FONT SIZE="-1">', "</FONT>", true, true],
  SUBSCRIPT: ["<SUB>", "</SUB>", false, true],
  SUPERSCRIPT: ["<SUP>", "</SUP>", false, true],
  UNDERLINE: ["<U>", "</U>", true, true],
  VERBATIM: ["<PRE>", "</PRE>", true, false],
};

/**
 * @typedef {object} QuotePrefs - The preferences affecting how parts are
 *   quoted.
 * @property {boolean} quoteAsBlock - mail.quoteasblock.
 * @property {boolean} stripSig - mail.strip_sig_on_reply.
 * @property {boolean} sanitizeBlankLines -
 *   mail.body_sanitize_trailing_blank_lines.
 * @property {boolean} forceUserCharset - mail.force_user_charset.
 * @property {boolean} dropConditionalCSS -
 *   mail.html_sanitize.drop_conditional_css.
 * @property {integer} sanitizerFlags - The nsIParserUtils flags for
 *   html_as 3.
 */

/**
 * @returns {QuotePrefs}
 */
function readPrefs() {
  const prefs = Services.prefs;
  let sanitizerFlags =
    Ci.nsIParserUtils.SanitizerCidEmbedsOnly |
    Ci.nsIParserUtils.SanitizerDropForms;
  if (
    prefs.getBoolPref(
      "mailnews.display.html_sanitizer.drop_non_css_presentation"
    )
  ) {
    sanitizerFlags |= Ci.nsIParserUtils.SanitizerDropNonCSSPresentation;
  }
  if (prefs.getBoolPref("mailnews.display.html_sanitizer.drop_media")) {
    sanitizerFlags |= Ci.nsIParserUtils.SanitizerDropMedia;
  }
  return {
    quoteAsBlock: prefs.getBoolPref("mail.quoteasblock"),
    stripSig: prefs.getBoolPref("mail.strip_sig_on_reply"),
    sanitizeBlankLines: prefs.getBoolPref(
      "mail.body_sanitize_trailing_blank_lines"
    ),
    forceUserCharset: prefs.getBoolPref("mail.force_user_charset"),
    dropConditionalCSS: prefs.getBoolPref(
      "mail.html_sanitize.drop_conditional_css"
    ),
    sanitizerFlags,
  };
}

/**
 * Escape text like mozTXTToHTMLConv::ScanTXT() does without recognitions.
 *
 * @param {string} text
 * @returns {string}
 */
function escapeTXT(text) {
  return text.replace(
    /[<>&]/g,
    c => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[c]
  );
}

/**
 * Split text into lines the way libmime feeds them to its text classes.
 *
 * @param {string} text
 * @returns {string[]} The lines, ending in "\n" except possibly the last.
 */
function splitLines(text) {
  return text.replace(/\r\n/g, "\n").match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

/**
 * Port of mozTXTToHTMLConv::CiteLevelTXT().
 *
 * @param {string} line
 * @returns {{level: integer, start: integer}} The quote level and where the
 *   text after the quote marks starts.
 */
function citeLevel(line) {
  let level = 0;
  let start = 0;
  while (line[start] == ">") {
    let i = start + 1;
    if (line[i] == " ") {
      i++;
    }
    const rest = line.slice(start, start + 6);
    if (rest.toLowerCase() == ">from ".slice(0, rest.length)) {
      break;
    }
    level++;
    start = i;
  }
  return { level, start };
}

/**
 * Remove the charset from the first meta tag declaring one, like
 * MimeInlineTextHTML_parse_line() does.
 *
 * @param {string} html
 * @returns {string}
 */
function stripMetaCharset(html) {
  let pos = 0;
  for (const token of ["meta", "http-equiv=", "content=", "charset="]) {
    const search = new RegExp(token, "gi");
    search.lastIndex = pos;
    const match = search.exec(html);
    if (!match) {
      return html;
    }
    pos = match.index;
  }
  const valueStart = pos + "charset=".length;
  const valueEnd = html.slice(valueStart).search(/[ "']/);
  if (valueEnd == -1) {
    return html;
  }
  const charset = html.slice(valueStart, valueStart + valueEnd);
  if (/^utf-(16|32)/i.test(charset)) {
    return html;
  }
  return html.slice(0, pos) + html.slice(valueStart + valueEnd);
}

/**
 * Port of nsTreeSanitizer::RemoveConditionalCSSFromSubtree().
 *
 * @param {Document} doc
 */
function removeConditionalCSS(doc) {
  const parserUtils = Cc["@mozilla.org/parserutils;1"].getService(
    Ci.nsIParserUtils
  );
  for (const style of doc.querySelectorAll("style")) {
    const sanitized = parserUtils.removeConditionalCSS(
      `<style>${style.textContent}</style>`
    );
    style.textContent =
      new DOMParser()
        .parseFromString(sanitized, "text/html")
        .querySelector("style")?.textContent ?? "";
  }
}

/**
 * Collects the quoted HTML, with libmime's attachment separators.
 */
class QuoteOutput {
  html = "";
  #separatorQueued = false;
  #separatorSuppressed = true;

  queueSeparator() {
    this.#separatorQueued = true;
  }

  suppressSeparator() {
    this.#separatorSuppressed = true;
  }

  /**
   * Port of MimeOptions_write().
   *
   * @param {string} html
   * @param {boolean} visible - Whether this is content the user sees, which
   *   puts out a queued separator first.
   * @param {string} [name] - The name of the part writing, for the separator.
   */
  write(html, visible, name = "") {
    if (visible) {
      if (this.#separatorQueued) {
        this.#separatorQueued = false;
        if (!this.#separatorSuppressed) {
          this.html += '<BR><FIELDSET CLASS="moz-mime-attachment-header">';
          if (name) {
            this.html += `<LEGEND CLASS="moz-mime-attachment-header-name">${escapeHTML(
              name
            )}</LEGEND>`;
          }
          this.html += "</FIELDSET>";
        }
      }
      this.#separatorSuppressed = false;
    }
    this.html += html;
  }
}

/**
 * Port of libmime's quoting of messages, MimeMessage and friends.
 */
class Quoter {
  output = new QuoteOutput();

  /** @type {QuotePrefs} */
  #prefs;

  /** @type {boolean} */
  #autodetectCharset;

  /** @type {function(MessagePart):string} */
  #partURL;

  /**
   * @param {QuotePrefs} prefs
   * @param {boolean} autodetectCharset
   * @param {function(MessagePart):string} partURL - Returns the URL to show an
   *   image part with.
   */
  constructor(prefs, autodetectCharset, partURL) {
    this.#prefs = prefs;
    this.#autodetectCharset = autodetectCharset;
    this.#partURL = partURL;
  }

  /**
   * @param {DisplayNode} root - The top part of the message.
   */
  message(root) {
    this.output.queueSeparator();
    this.output.suppressSeparator();
    this.#node(root);
  }

  /**
   * @param {DisplayNode} node
   */
  #node(node) {
    const { part, kind, type, contract, name } = node;
    switch (kind) {
      case "untyped":
        this.#plainText(this.#text(part, type), "");
        break;
      case "plain":
        this.#plainText(this.#text(part, type), name);
        break;
      case "flowed":
        this.#flowedText(
          this.#text(part, type),
          name,
          part.headers.contentType.get("delsp")?.toLowerCase() == "yes"
        );
        break;
      case "html":
      case "html-sanitized":
        this.#html(node);
        break;
      case "html-plain":
        this.#plainText(
          Cc["@mozilla.org/parserutils;1"]
            .getService(Ci.nsIParserUtils)
            .convertToPlainText(
              this.#text(part, type),
              Ci.nsIDocumentEncoder.OutputFormatted |
                Ci.nsIDocumentEncoder.OutputWrap |
                Ci.nsIDocumentEncoder.OutputFormatFlowed |
                Ci.nsIDocumentEncoder.OutputLFLineBreak |
                Ci.nsIDocumentEncoder.OutputNoScriptContent |
                Ci.nsIDocumentEncoder.OutputNoFramesContent |
                Ci.nsIDocumentEncoder.OutputBodyOnly,
              80
            ),
          name
        );
        break;
      case "enriched":
      case "richtext":
        this.#richtext(this.#text(part, type), name, kind == "enriched");
        break;
      case "converter":
        this.#converter(contract, type, this.#text(part, type), name);
        break;
      case "image":
        this.output.queueSeparator();
        this.output.write(
          `<DIV CLASS="moz-attached-image-container"><IMG CLASS="moz-attached-image" SRC="${this.#partURL(
            part
          )}"></DIV>`,
          true,
          name
        );
        break;
      case "message":
        if (node.children[0]) {
          this.message(node.children[0]);
          this.output.queueSeparator();
        }
        break;
      case "signed":
        node.children.forEach(child => this.#node(child));
        this.output.queueSeparator();
        break;
      case "alternative":
      case "related":
      case "pgp-signed":
      case "mixed":
      case "other":
      case "parallel":
      case "appledouble":
      case "digest":
        node.children.forEach(child => this.#node(child));
        break;
    }
  }

  /**
   * @param {MessagePart} part
   * @param {string} type - The lowercase media type.
   * @returns {string} The decoded text of the part.
   */
  #text(part, type) {
    let charset = "";
    if (this.#prefs.forceUserCharset) {
      charset = "utf-8";
    } else if (!this.#autodetectCharset) {
      charset =
        part.headers.contentType.get("charset") ||
        rawHeader(part.headers, "x-sun-charset")?.trim() ||
        (type == "text/calendar" ? "utf-8" : "");
    }
    return decodeText(part.body, charset);
  }

  /**
   * Port of MimeInlineTextPlain.
   *
   * @param {string} text
   * @param {string} name - The part name.
   */
  #plainText(text, name) {
    const prefs = this.#prefs;
    const out = this.output;
    out.queueSeparator();
    out.write(PRE, true, name);

    let level = 0;
    let isSig = false;
    let blankLines = 0;
    for (const line of splitLines(text)) {
      if (prefs.forceUserCharset) {
        out.write(line, true, name);
        continue;
      }
      if (
        prefs.sanitizeBlankLines &&
        level == 0 &&
        !isSig &&
        (line[0] == "\r" || line[0] == "\n")
      ) {
        blankLines++;
        continue;
      }
      for (; blankLines; blankLines--) {
        out.write("\n", true, name);
      }

      const oldLevel = level;
      const cite = citeLevel(line);
      level = prefs.quoteAsBlock ? Math.min(cite.level, MAX_CITE_LEVEL) : 0;
      let preface = "";
      if (level > oldLevel) {
        preface = "</pre>" + BLOCKQUOTE.repeat(level - oldLevel) + PRE;
      } else if (level < oldLevel) {
        preface = "</pre>" + "</blockquote>".repeat(oldLevel - level) + PRE;
      }
      if (cite.start && !prefs.quoteAsBlock) {
        preface += escapeTXT(line.slice(0, cite.start));
      }
      if (/^-- [\r\n]/.test(line)) {
        isSig = true;
      }
      if (!(isSig && prefs.stripSig)) {
        out.write(preface, true, name);
        out.write(escapeTXT(line.slice(cite.start)), true, name);
      }
    }
    out.write("</pre>", false);
    out.queueSeparator();
  }

  /**
   * Port of MimeInlineTextPlainFlowed.
   *
   * @param {string} text
   * @param {string} name - The part name.
   * @param {boolean} delSp - Whether the part has DelSp=yes.
   */
  #flowedText(text, name, delSp) {
    const prefs = this.#prefs;
    const out = this.output;
    out.write("", true, name);

    let quoteLevel = 0;
    let isSig = false;
    let blankLines = 0;
    for (let line of splitLines(text)) {
      let lineQuoteLevel = 0;
      let start = 0;
      if (line[0] == " ") {
        line = line.slice(1);
      } else {
        while (line[start] == ">") {
          start++;
          lineQuoteLevel++;
        }
        if (line[start] == " ") {
          start++;
        }
      }

      let flowed = false;
      let sigSeparator = false;
      const index = line.search(/[\r\n]*$/) - 1;
      if (index > start && line[index] == " ") {
        flowed = true;
        sigSeparator = line.slice(start, index + 1) == "-- ";
        if (delSp && !sigSeparator) {
          line = line.slice(0, index);
        }
      }

      let result = "";
      if (prefs.forceUserCharset) {
        result = line;
      } else {
        if (
          prefs.sanitizeBlankLines &&
          lineQuoteLevel == 0 &&
          quoteLevel == 0 &&
          !isSig &&
          (line[start] == "\r" || line[start] == "\n")
        ) {
          blankLines++;
          continue;
        }
        for (; blankLines; blankLines--) {
          out.write("\n<br>", true, name);
        }
        result = escapeTXT(line.slice(start));
      }

      lineQuoteLevel = Math.min(lineQuoteLevel, MAX_CITE_LEVEL);
      let preface = "";
      if (lineQuoteLevel > quoteLevel) {
        preface = BLOCKQUOTE.repeat(lineQuoteLevel - quoteLevel);
      } else {
        preface = "</blockquote>".repeat(quoteLevel - lineQuoteLevel);
      }
      quoteLevel = lineQuoteLevel;

      let converted = "";
      if (flowed) {
        if (sigSeparator) {
          if (lineQuoteLevel > 0 || isSig) {
            preface += "--&nbsp;<br>";
          } else {
            isSig = true;
            preface +=
              '<div class="moz-txt-sig"><span class="moz-txt-tag">--&nbsp;<br></span>';
          }
        } else {
          converted = convertWhitespace(result);
        }
      } else {
        converted = convertWhitespace(result) + "<br>";
      }

      if (!(isSig && prefs.stripSig)) {
        out.write(preface, true, name);
        out.write(converted, true, name);
      }
    }
    out.write("</blockquote>".repeat(quoteLevel), false);
  }

  /**
   * Port of MimeInlineTextHTMLParsed and MimeInlineTextHTMLSanitized.
   *
   * @param {DisplayNode} node - A part of kind "html" or "html-sanitized".
   */
  #html({ part, kind, type, name, resources }) {
    const out = this.output;
    out.queueSeparator();
    const base =
      rawHeader(part.headers, "content-base") ??
      rawHeader(part.headers, "content-location");
    if (base) {
      out.write(`<BASE HREF="${base.replace(/[\s"]/g, "")}">`, false);
    }

    const source = this.#text(part, type);
    if (!source) {
      return;
    }
    let html;
    if (kind == "html-sanitized") {
      html = Cc["@mozilla.org/parserutils;1"]
        .getService(Ci.nsIParserUtils)
        .sanitize(source, this.#prefs.sanitizerFlags);
    } else {
      const doc = new DOMParser().parseFromString(source, "text/html");
      for (const meta of [...doc.getElementsByTagName("meta")]) {
        if (meta.getAttribute("http-equiv")?.toLowerCase() == "refresh") {
          meta.remove();
        }
      }
      if (this.#prefs.dropConditionalCSS) {
        removeConditionalCSS(doc);
      }
      const encoder = Cu.createDocumentEncoder("text/html");
      encoder.init(
        doc,
        "text/html",
        Ci.nsIDocumentEncoder.OutputRaw |
          Ci.nsIDocumentEncoder.OutputDisallowLineBreaking
      );
      html = encoder.encodeToString();
    }
    if (resources) {
      html = replaceCidReferences(html, {
        parts: resources,
        hidden: new Set(),
        partURL: this.#partURL,
      });
    }
    out.write(stripMetaCharset(html), true, name);
  }

  /**
   * Port of MimeInlineTextRichtext and MimeInlineTextEnriched.
   *
   * @param {string} text
   * @param {string} name - The part name.
   * @param {boolean} enriched - Whether this is text/enriched.
   */
  #richtext(text, name, enriched) {
    const out = this.output;
    out.write("", true, name);
    for (const line of splitLines(text)) {
      out.write(
        enriched && !/[^ \t\n\v\f\r]/.test(line)
          ? "<BR>"
          : convertRichtext(line, enriched),
        true,
        name
      );
    }
  }

  /**
   * Port of nsSimpleMimeConverterStub.
   *
   * @param {string} contract - The contract ID of the converter.
   * @param {string} type - The lowercase media type.
   * @param {string} text
   * @param {string} name - The part name.
   */
  #converter(contract, type, text, name) {
    text = text.replaceAll("\0", "");
    if (!text) {
      return;
    }
    let html;
    try {
      const converter = Cc[contract].createInstance(Ci.nsISimpleMimeConverter);
      // The calendar converter stores the invitation on the channel.
      converter.mailChannel = {
        QueryInterface: ChromeUtils.generateQI(["nsIMailChannel"]),
      };
      html = converter.convertToHTML(type, text);
    } catch (e) {
      lazy.log.warn(`Converting ${type} failed`, e);
      return;
    }
    this.output.write(html, true, name);
  }
}

/**
 * Port of Line_convert_whitespace() for quoting, which allows wraps.
 *
 * @param {string} line
 * @returns {string}
 */
function convertWhitespace(line) {
  let result = "";
  let inTag = false;
  let quoteChar = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inTag) {
      if (quoteChar) {
        if (c == quoteChar) {
          quoteChar = "";
        }
      } else if (c == '"' || c == "'") {
        quoteChar = c;
      } else if (c == ">") {
        inTag = false;
      }
      result += c;
      continue;
    }
    if (c == "<") {
      inTag = true;
      quoteChar = "";
      result += c;
    } else if (c == " " || c == "\t") {
      let nbsp = c == "\t" ? 3 : 0;
      let space = 1;
      const next = line[i + 1];
      if (next == " " || next == "\t" || i == 0) {
        nbsp += space;
        space = 0;
      }
      result += "&nbsp;".repeat(nbsp) + " ".repeat(space);
    } else if (c != "\r") {
      result += c;
    }
  }
  return result;
}

/**
 * Port of MimeRichtextConvert().
 *
 * @param {string} line
 * @param {boolean} enriched - Whether this is text/enriched.
 * @returns {string}
 */
function convertRichtext(line, enriched) {
  let result = "";
  let pos = 0;
  while (pos < line.length) {
    const special = line.slice(pos).search(/[<>&]/);
    if (special == -1) {
      result += line.slice(pos);
      break;
    }
    const tagStart = pos + special;
    result += line.slice(pos, tagStart);
    let tagEnd = tagStart;
    if (line[tagStart] == "<") {
      tagEnd++;
      while (tagEnd < line.length && !/[\s<>&]/.test(line[tagEnd])) {
        tagEnd++;
      }
    }
    tagEnd++;

    if (line[tagStart] == "&") {
      result += "&amp;";
    } else if (line[tagStart] == ">") {
      result += "&gt;";
    } else if (enriched && line[tagStart + 1] == "<") {
      result += "&lt;";
    } else {
      const closing = line[tagStart + 1] == "/";
      const tag = line
        .slice(tagStart + (closing ? 2 : 1), tagEnd)
        .toUpperCase();
      const known =
        tag.endsWith(">") && Object.hasOwn(RICHTEXT_TAGS, tag.slice(0, -1))
          ? RICHTEXT_TAGS[tag.slice(0, -1)]
          : null;
      if (known && known[enriched ? 2 : 3]) {
        result += closing ? known[1] : known[0];
      }
    }
    pos = tagEnd;
  }
  return result;
}

/**
 * Port of MimeMessage_partial_message_html().
 *
 * @param {MessageData} message
 * @returns {string} The footer for a partially downloaded message, or "".
 */
function partialMessageFooter(message) {
  const headers = messageHeaders(message);
  const status = /^\s*(?:0x)?([0-9a-f]+)\s*$/i.exec(
    rawHeader(headers, "x-mozilla-status") ?? ""
  );
  if (!status || !(parseInt(status[1], 16) & Ci.nsMsgMessageFlags.Partial)) {
    return "";
  }
  const normalized = [message].flat().join("").replace(/\r\n/g, "\n");
  const bodyStart = normalized.search(/\n\n/);
  const truncated = bodyStart != -1 && normalized.length - (bodyStart + 2) > 1;
  /** @param {string} key */
  const string = key => lazy.mimeBundle.GetStringFromName(key);

  // libmime doesn't know the message URL when quoting.
  let url = "";
  const messageId = rawHeader(headers, "message-id");
  if (messageId) {
    const id = messageId.includes("<")
      ? messageId.slice(messageId.indexOf("<") + 1)
      : messageId;
    url += `&messageid=${Services.io.escapeString(
      id.split(">", 1)[0],
      Ci.nsINetUtil.ESCAPE_URL_PATH
    )}`;
  }
  const uidl = rawHeader(headers, "x-uidl");
  if (uidl) {
    url += `&uidl=${Services.io.escapeString(
      uidl,
      Ci.nsINetUtil.ESCAPE_XALPHAS
    )}`;
  }
  const kind = truncated ? "TRUNCATED" : "NOT_DOWNLOADED";
  return (
    '<div style="margin: 1em auto; border: 1px solid black; width: 80%">' +
    '<div style="margin: 5px; padding: 10px; border: 1px solid gray; font-weight: bold; text-align: center;">' +
    `<span style="font-size: 120%;">${string(`MIME_MSG_PARTIAL_${kind}`)}</span><hr>` +
    `${string(`MIME_MSG_PARTIAL_${kind}_EXPLANATION`)}<br><br>` +
    `<a href="${url}">${string("MIME_MSG_PARTIAL_CLICK_FOR_REST")}</a>` +
    "</div></div>"
  );
}

/**
 * Turn a message into the HTML to quote in a reply.
 *
 * @param {MessageData} message - The decrypted message.
 * @param {object} [options]
 * @param {boolean} [options.autodetectCharset=false] - Whether to ignore the
 *   declared charsets.
 * @param {integer} [options.junkScore=0] - The junk score of the message.
 * @param {function(MessagePart):string} [options.partURL] - Returns the URL to
 *   show an image part with. Defaults to a data URL.
 * @returns {string} The HTML, which is empty if the message is.
 */
export function quoteMessageHTML(
  message,
  { autodetectCharset = false, junkScore = 0, partURL = dataURL } = {}
) {
  const prefs = Services.prefs;
  const root = buildDisplayTree(message, {
    ...readDisplayOptions(junkScore),
    restricted:
      !prefs.getBoolPref("mail.inline_attachments") ||
      !prefs.getBoolPref("mail.reply_quote_inline"),
  });
  if (!root) {
    return "";
  }
  const quoter = new Quoter(readPrefs(), autodetectCharset, partURL);
  quoter.message(root);
  quoter.output.write(partialMessageFooter(message), false);
  return quoter.output.html;
}

/**
 * nsIMsgQuote, quoting with jsmime instead of libmime.
 */
export class MessageQuoter {
  QueryInterface = ChromeUtils.generateQI(["nsIMsgQuote"]);

  /**
   * Held weakly like nsMsgQuote does, as the listener holds the quoter.
   *
   * @type {?nsIWeakReference}
   */
  #streamListener = null;

  get streamListener() {
    return this.#streamListener?.get() ?? null;
  }

  get quoteListener() {
    return null;
  }

  get quoteChannel() {
    return null;
  }

  /**
   * @param {string} msgURI
   * @param {boolean} quoteHeaders - Unused, the headers are never quoted.
   * @param {nsIMsgQuotingOutputStreamListener} streamListener
   * @param {boolean} autodetectCharset
   * @param {?nsIMsgDBHdr} origHdr
   */
  quoteMessage(
    msgURI,
    quoteHeaders,
    streamListener,
    autodetectCharset,
    origHdr
  ) {
    this.#streamListener = Cu.getWeakReference(streamListener);
    this.#quote(msgURI, streamListener, autodetectCharset, origHdr).catch(e =>
      lazy.log.error(`Quoting ${msgURI} failed`, e)
    );
  }

  /**
   * @param {string} msgURI
   * @param {nsIMsgQuotingOutputStreamListener} listener
   * @param {boolean} autodetectCharset
   * @param {?nsIMsgDBHdr} origHdr
   */
  async #quote(msgURI, listener, autodetectCharset, origHdr) {
    let status = Cr.NS_OK;
    listener.onStartRequest(null);
    try {
      const { stored, raw, partURL } = await readMessage(msgURI);
      if (stored.length) {
        const headers = Cc[
          "@mozilla.org/messenger/mimeheaders;1"
        ].createInstance(Ci.nsIMimeHeaders);
        headers.initialize(headerBlock(stored) + "\r\n");
        listener.setMimeHeaders(headers);
      }
      // Compose only sends images along which link to the original message.
      const html = quoteMessageHTML(raw, {
        autodetectCharset,
        junkScore:
          parseInt(origHdr?.getStringProperty("junkscore") ?? "", 10) || 0,
        partURL,
      });
      if (html) {
        const stream = Cc[
          "@mozilla.org/io/string-input-stream;1"
        ].createInstance(Ci.nsIStringInputStream);
        stream.setUTF8Data(html);
        listener.onDataAvailable(null, stream, 0, stream.available());
      }
    } catch (e) {
      lazy.log.error(`Quoting ${msgURI} failed`, e);
      status = e.result ?? Cr.NS_ERROR_FAILURE;
    }
    listener.onStopRequest(null, status);
  }
}
