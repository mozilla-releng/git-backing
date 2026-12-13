/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { MailServices } from "resource:///modules/MailServices.sys.mjs";
import { MailStringUtils } from "resource:///modules/MailStringUtils.sys.mjs";
import { MimeParser } from "resource:///modules/mimeParser.sys.mjs";
import {
  dataURL,
  decodeText,
  escapeHTML,
  headerFields,
  mediaType,
  messageFileURL,
  messageHeaders,
  parseTree,
  partName,
  pickAlternatives,
  rawHeader,
  readMessage,
  relatedStructure,
  replaceCidReferences,
} from "moz-src:///comm/mailnews/compose/src/MessageParts.sys.mjs";

/**
 * @import {MessageData, MessagePart, RelatedContext, StructuredHeaders} from "moz-src:///comm/mailnews/compose/src/MessageParts.sys.mjs"
 */

const lazy = {};
ChromeUtils.defineLazyGetter(lazy, "mimeBundle", () =>
  Services.strings.createBundle("chrome://messenger/locale/mime.properties")
);
ChromeUtils.defineLazyGetter(lazy, "log", () =>
  console.createInstance({
    logModule: "mail.compose.draftloader",
    maxLogLevel: "Warn",
    maxLogLevelPref: "mail.compose.draftloader.loglevel",
  })
);

/**
 * @typedef {object} DraftPiece - A part picked to be the body or an
 *   attachment of the new message.
 * @property {MessagePart} part - The part the data comes from.
 * @property {string} contentType - The full Content-Type header value.
 * @property {string} type - The lowercase media type, e.g. "text/html".
 * @property {string} data - The transfer-decoded data, as a binary string.
 * @property {string} name - The file name of the part, if any.
 * @property {string} description - The part description.
 * @property {string} cloudPartInfo - The X-Mozilla-Cloud-Part header.
 */

/**
 * @typedef {object} DecomposedMessage
 * @property {StructuredHeaders} headers - The top level message headers.
 * @property {?DraftPiece} body - The part to use as message body.
 * @property {DraftPiece[]} appendedBodies - Further plain text parts which
 *   get appended to the body.
 * @property {DraftPiece[]} attachments - The parts to attach.
 */

/**
 * @param {StructuredHeaders} headers
 * @param {string} name - The lowercase header name.
 * @returns {?string} All raw values of the header, comma separated.
 */
function rawHeaderAll(headers, name) {
  const values = headers.getRawHeader(name);
  return values ? values.join(", ") : null;
}

/**
 * @param {string} type - A lowercase media type.
 * @returns {boolean} Whether the type can be the message body.
 */
function isMessageBodyType(type) {
  return type == "text/html" || type == "text/plain" || type == "text";
}

/**
 * @param {string} type - A lowercase media type.
 * @returns {boolean} Whether a part of this type can replace a body
 *   candidate which isn't text.
 */
function canReplaceMessageBody(type) {
  return isMessageBodyType(type) || type == "multipart/alternative";
}

/**
 * @param {DraftPiece} piece
 * @returns {boolean} Whether the piece is format=flowed plain text.
 */
function isFlowedPart(piece) {
  return (
    piece.type == "text/plain" &&
    piece.part.headers.contentType.get("format")?.toLowerCase() == "flowed"
  );
}

/**
 * Remove the space RFC 3676 adds in front of format=flowed lines which start
 * with a space, "From " or ">".
 *
 * @param {string} text
 * @returns {string}
 */
export function removeSpaceStuffing(text) {
  return text.replace(/^ /gm, "");
}

/**
 * @param {string} type - A lowercase media type.
 * @returns {boolean}
 */
function isVCard(type) {
  return type == "text/vcard" || type == "text/x-vcard";
}

/**
 * Split a message into a body and attachments, the way libmime does for
 * drafts and templates.
 *
 * @param {MessageData} message - The decrypted message.
 * @param {object} [options]
 * @param {boolean} [options.skipVCard=false] - Whether to drop vCard parts,
 *   because the vCard gets attached again when sending.
 * @param {function(MessagePart):string} [options.partURL] - Returns the URL to
 *   reference a related part from the HTML body with. Defaults to a data URL.
 * @returns {?DecomposedMessage} The decomposed message, or null if the
 *   message is empty.
 */
export function decomposeMessage(
  message,
  { skipVCard = false, partURL = dataURL } = {}
) {
  const root = message.length ? parseTree(message) : null;
  if (!root) {
    return null;
  }

  /** @type {DecomposedMessage} */
  const result = {
    headers: root.headers,
    body: null,
    appendedBodies: [],
    attachments: [],
  };

  /**
   * Add a leaf part as body, appended body or attachment.
   *
   * @param {MessagePart} part
   * @param {string} [data] - The data to use instead of the part body.
   */
  const addPiece = (part, data = part.body) => {
    const type = mediaType(part);
    if (skipVCard && isVCard(type)) {
      return;
    }
    const contentType = rawHeader(part.headers, "content-type") ?? "";
    const disposition = rawHeader(part.headers, "content-disposition") ?? "";
    const isAttachment = /^attachment/i.test(disposition.trim());
    const name = partName(part);
    const location =
      rawHeader(part.headers, "content-location") ??
      rawHeader(part.headers, "content-base");
    const piece = {
      part,
      contentType,
      type,
      data,
      name,
      description:
        rawHeader(part.headers, "content-description") ||
        location ||
        name ||
        "",
      cloudPartInfo: rawHeader(part.headers, "x-mozilla-cloud-part") ?? "",
    };

    // A later body part can replace an earlier unusable body candidate.
    if (
      result.body &&
      !isAttachment &&
      !isMessageBodyType(result.body.type) &&
      canReplaceMessageBody(type)
    ) {
      result.attachments.push(result.body);
      result.body = null;
    }

    // Merge multiple plain text body parts, as they are all displayed.
    const append =
      result.body &&
      !isAttachment &&
      !name &&
      isMessageBodyType(result.body.type) &&
      isMessageBodyType(type) &&
      result.body.type != "text/html" &&
      type != "text/html";

    if (append) {
      result.appendedBodies.push(piece);
    } else if (
      !result.body &&
      !isAttachment &&
      (!result.attachments.length || canReplaceMessageBody(type))
    ) {
      result.body = piece;
    } else {
      result.attachments.push(piece);
    }
  };

  /**
   * @param {MessagePart} part
   * @param {?RelatedContext} related - The multipart/related part is in.
   */
  const walk = (part, related) => {
    const type = mediaType(part);
    if (!type.startsWith("multipart/")) {
      let data = part.body;
      if (related && type == "text/html") {
        data = replaceCidReferences(data, related);
      }
      addPiece(part, data);
      return;
    }
    if (type == "multipart/alternative") {
      for (const child of pickAlternatives(part.children)) {
        walk(child, related);
      }
      return;
    }
    if (type == "multipart/signed") {
      if (part.children[0]) {
        walk(part.children[0], related);
      }
      return;
    }
    if (type == "multipart/related") {
      const structure = relatedStructure(part);
      if (!structure) {
        return;
      }
      const nestedRelated = {
        parts: structure.resources,
        hidden: new Set(),
        partURL,
      };
      walk(structure.head, nestedRelated);
      for (const child of structure.others) {
        if (!nestedRelated.hidden.has(child)) {
          walk(child, related);
        }
      }
      return;
    }
    for (const child of part.children) {
      walk(child, related);
    }
  };

  walk(root, null);
  return result;
}

/**
 * Convert a plain text body to HTML, turning quotes into blockquotes and
 * keeping signatures preformatted. Port of libmime's
 * convert_plaintext_body_to_html().
 *
 * @param {string} text
 * @returns {string}
 */
export function plainTextToHTML(text) {
  const lines = escapeHTML(text).split(/\r?\n|\r/);
  // Trailing spaces mean format=flowed, unless it's a signature separator.
  const isFlowed = lines
    .slice(0, -1)
    .some(line => line.endsWith(" ") && line != "-- ");
  let html = "";
  let prevQuoteLevel = 0;
  let haveSig = false;

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    const isLast = i == lines.length - 1;

    let quoteLevel = 0;
    while (line.startsWith("&gt;")) {
      line = line.slice(4);
      if (!isFlowed && line.startsWith(" ")) {
        line = line.slice(1);
      }
      quoteLevel++;
    }
    if (quoteLevel > 0 && isFlowed && line.startsWith(" ")) {
      line = line.slice(1);
    }

    if (quoteLevel > 0 && haveSig) {
      html += "</pre>";
      haveSig = false;
    }
    for (; prevQuoteLevel < quoteLevel; prevQuoteLevel++) {
      html += isFlowed
        ? '<blockquote type="cite">'
        : '<blockquote type="cite"><pre wrap class="moz-quote-pre">';
    }
    for (; prevQuoteLevel > quoteLevel; prevQuoteLevel--) {
      html += isFlowed ? "</blockquote>" : "</pre></blockquote>";
    }

    let forceBR = false;
    if (quoteLevel == 0 && line == "-- " && !isLast) {
      haveSig = true;
      forceBR = true;
      html += '<pre class="moz-signature">';
    }

    html += line;
    if (isLast) {
      break;
    }
    if (!isFlowed || !line.endsWith(" ") || forceBR) {
      html += "<br>";
    }
  }

  for (; prevQuoteLevel > 0; prevQuoteLevel--) {
    html += isFlowed ? "</blockquote>" : "</pre></blockquote>";
  }
  if (haveSig) {
    html += "</pre>";
  }
  return html;
}

const ADDRESS_HEADERS = new Set([
  "from",
  "reply-to",
  "to",
  "cc",
  "resent-from",
  "resent-to",
  "resent-cc",
]);

/**
 * Put the headers of a message being forwarded inline in front of the body,
 * as many as mail.show_headers asks for. Bcc is never included. Port of
 * libmime's mime_insert_forwarded_message_headers().
 *
 * @param {string} body - The body, as HTML if html is set.
 * @param {MessageData} message - The forwarded message.
 * @param {object} options
 * @param {boolean} options.html - Whether the body is HTML.
 * @param {string} [options.charset=""] - The charset for raw 8-bit header
 *   values.
 * @param {integer} [options.mode] - The nsMimeHeaderDisplayTypes to use.
 *   Defaults to the mail.show_headers pref.
 * @returns {string} The body with the headers in front.
 */
export function insertForwardedHeaders(
  body,
  message,
  {
    html,
    charset = "",
    mode = Services.prefs.getIntPref(
      "mail.show_headers",
      Ci.nsMimeHeaderDisplayTypes.NormalHeaders
    ),
  }
) {
  const headers = messageHeaders(message);
  /**
   * @param {string} name
   * @returns {?string} The first value of the header.
   */
  const first = name => rawHeader(headers, name)?.trim();
  /**
   * @param {string} name
   * @returns {?string} All values of the header, comma separated.
   */
  const all = name =>
    headers
      .getRawHeader(name)
      ?.map(value => value.trim())
      .join(", ");
  /**
   * @param {?string} value
   * @returns {?string} The value with encoded words decoded.
   */
  const decode = value =>
    value &&
    (MailServices.mimeConverter.decodeMimeHeader(value, charset, false, true) ||
      value);
  /**
   * @param {?string} value
   * @returns {?string} The addresses, decoded and without quoting.
   */
  const addresses = value =>
    value &&
    MailServices.headerParser
      .parseEncodedHeader(value, charset, false)
      .map(address => address.toString())
      .join(", ");

  /** @type {[string, string][]} */
  const rows = [];
  /**
   * @param {integer} id - The mime.properties ID of the label.
   * @param {?string} value - The decoded value. Empty values are skipped.
   */
  const add = (id, value) => {
    if (value) {
      rows.push([lazy.mimeBundle.GetStringFromID(id), value]);
    }
  };

  if (mode == Ci.nsMimeHeaderDisplayTypes.AllHeaders) {
    for (const field of headerFields(message)) {
      const [, name, value] = /^([^:]*):(.*)$/s.exec(field) ?? [];
      const lowerName = name?.trim().toLowerCase();
      if (!lowerName || lowerName == "bcc") {
        continue;
      }
      rows.push([
        name.trimEnd(),
        ADDRESS_HEADERS.has(lowerName)
          ? addresses(value.trim())
          : decode(value.trim()),
      ]);
    }
  } else if (mode == Ci.nsMimeHeaderDisplayTypes.MicroHeaders) {
    add(1009, addresses(all("from") || all("sender")));
    add(1000, decode(first("subject")));
    add(1004, addresses(all("resent-from") || all("resent-sender")));
    add(1012, addresses(all("to")));
    add(1013, addresses(all("cc")));
    add(1014, decode(all("newsgroups")));
  } else {
    const newsgroups = decode(all("newsgroups"));
    add(1000, decode(first("subject")));
    add(1001, decode(first("resent-comments")));
    add(1002, decode(all("resent-date")));
    add(1004, addresses(all("resent-from") || all("resent-sender")));
    add(1005, addresses(all("resent-to")));
    add(1006, addresses(all("resent-cc")));
    add(1007, decode(first("date")));
    add(1009, addresses(all("from") || all("sender")));
    add(1010, addresses(all("reply-to")));
    add(1011, decode(first("organization")));
    add(1012, addresses(all("to")));
    add(1013, addresses(all("cc")));
    add(1014, newsgroups);
    add(1015, decode(all("followup-to")));
    // References are only of interest for news.
    if (newsgroups) {
      add(1016, decode(all("references")));
    }
  }

  const delimiter = Services.prefs.getComplexValue(
    "mailnews.forward_header_originalmessage",
    Ci.nsIPrefLocalizedString
  ).data;

  const nl = Services.appinfo.OS == "WINNT" ? "\r\n" : "\n";
  if (!html) {
    const lines = rows.map(([name, value]) => `${nl}${name}: ${value}`);
    return `${nl}${nl}${delimiter}${lines.join("")}${nl}${nl}${body}`;
  }
  const cells = rows.map(
    ([name, value]) =>
      `<TR><TH VALIGN=BASELINE ALIGN=RIGHT NOWRAP>${escapeHTML(name)}: </TH>` +
      `<TD>${escapeHTML(value)}</TD></TR>`
  );
  return (
    `<HTML><BODY><BR><BR>${delimiter}` +
    `<TABLE CELLPADDING=0 CELLSPACING=0 BORDER=0 class="moz-email-headers-table">` +
    `${cells.join("")}</TABLE>${nl}<BR><BR>` +
    // The body goes into the new HTML element.
    body.replace(/^<html[^>]*>/i, "")
  );
}

/**
 * Port of NS_MsgGetPriorityFromString().
 *
 * @param {string} value - An X-Priority header value.
 * @returns {string} The nsMsgPriority name, e.g. "High".
 */
function priorityName(value) {
  /** @type {[RegExp, string][]} */
  const checks = [
    [/1/, "Highest"],
    [/2/, "High"],
    [/3/, "Normal"],
    [/4/, "Low"],
    [/5/, "Lowest"],
    [/Highest/i, "Highest"],
    [/High|Urgent/i, "High"],
    [/Normal/i, "Normal"],
    [/Lowest/i, "Lowest"],
    [/Low|Non-urgent/i, "Low"],
  ];
  return checks.find(([re]) => re.test(value))?.[1] ?? "Normal";
}

/**
 * Opens existing messages, like drafts and templates, in a compose window,
 * and forwards messages inline.
 *
 * @implements {nsIMsgDraftLoader}
 */
export class DraftLoader {
  QueryInterface = ChromeUtils.generateQI(["nsIMsgDraftLoader"]);

  /**
   * @param {string} msgURI
   * @param {integer} type - The nsIMsgCompType.
   * @param {nsIMsgIdentity} identity
   * @param {?nsIMsgDBHdr} origMsgHdr
   * @param {boolean} overrideComposeFormat
   * @param {boolean} autodetectCharset
   */
  loadDraft(
    msgURI,
    type,
    identity,
    origMsgHdr,
    overrideComposeFormat,
    autodetectCharset
  ) {
    this.#prepareComposeParams(
      msgURI,
      type,
      identity,
      origMsgHdr,
      overrideComposeFormat,
      autodetectCharset
    )
      .then(params =>
        MailServices.compose.OpenComposeWindowWithParams(null, params)
      )
      .catch(e => lazy.log.error(`Loading ${msgURI} failed`, e));
  }

  /**
   * @param {string} msgURI
   * @param {nsIMsgIdentity} identity
   * @param {nsIMsgDBHdr} origMsgHdr
   * @param {string} forwardTo
   * @returns {Promise<void>}
   */
  async sendForwardInline(msgURI, identity, origMsgHdr, forwardTo) {
    try {
      const params = await this.#prepareComposeParams(
        msgURI,
        Ci.nsIMsgCompType.ForwardInline,
        identity,
        origMsgHdr,
        false,
        false
      );
      params.composeFields.to = forwardTo;
      const compose = Cc[
        "@mozilla.org/messengercompose/compose;1"
      ].createInstance(Ci.nsIMsgCompose);
      compose.initialize(params);
      await compose.sendMsg(
        Ci.nsIMsgSend.nsMsgDeliverNow,
        params.identity,
        null,
        null
      );
      origMsgHdr.folder.addMessageDispositionState(
        origMsgHdr,
        Ci.nsIMsgFolder.nsMsgDispositionState_Forwarded
      );
    } catch (e) {
      lazy.log.error(`Forwarding ${msgURI} failed`, e);
      throw e;
    }
  }

  /**
   * Read a message and set up the compose params to open it with.
   *
   * @param {string} originalMsgURI
   * @param {integer} type - The nsIMsgCompType.
   * @param {nsIMsgIdentity} identity
   * @param {?nsIMsgDBHdr} origMsgHdr
   * @param {boolean} overrideComposeFormat
   * @param {boolean} autodetectCharset
   * @returns {Promise<nsIMsgComposeParams>}
   */
  async #prepareComposeParams(
    originalMsgURI,
    type,
    identity,
    origMsgHdr,
    overrideComposeFormat,
    autodetectCharset
  ) {
    if (type == Ci.nsIMsgCompType.ReplyWithTemplate) {
      type = Ci.nsIMsgCompType.Template;
    }
    const isDraft = type == Ci.nsIMsgCompType.Draft;
    const isForward = type == Ci.nsIMsgCompType.ForwardInline;

    if (originalMsgURI.startsWith("file:")) {
      // Like libmime, so that nsMsgCompose::TagEmbeddedObjects recognises the
      // images of the message as its own.
      originalMsgURI = messageFileURL(originalMsgURI);
    }
    const { raw, partURL } = await readMessage(originalMsgURI);
    // Draft settings don't apply to a forwarded message.
    const draftInfo =
      raw.length && !isForward
        ? rawHeader(messageHeaders(raw), "x-mozilla-draft-info")
        : null;
    /**
     * @param {string} name
     * @returns {string}
     */
    const draftInfoParam = name =>
      draftInfo ? MimeParser.getParameter(draftInfo, name) : "";

    const message = decomposeMessage(raw, {
      skipVCard: draftInfoParam("vcard") == "1",
      partURL,
    });

    const fields = Cc[
      "@mozilla.org/messengercompose/composefields;1"
    ].createInstance(Ci.nsIMsgCompFields);

    if (!message) {
      if (isForward) {
        throw new Error("There is no message to forward");
      }
      return this.#createParams(
        fields,
        Ci.nsIMsgCompType.New,
        Ci.nsIMsgCompFormat.Default,
        identity,
        "",
        origMsgHdr
      );
    }

    const { headers } = message;
    const charset =
      !autodetectCharset && message.body
        ? (message.body.part.headers.contentType.get("charset") ?? "")
        : "";
    /**
     * Address headers are UTF-8, but older drafts may be in the body charset.
     *
     * @param {?string} value - A raw header value.
     * @returns {string}
     */
    const toUnicode = value => {
      if (!value) {
        return "";
      }
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(
          MailStringUtils.byteStringToUint8Array(value)
        );
      } catch (e) {
        return decodeText(value, charset || "iso-8859-1");
      }
    };
    /**
     * @param {?string} value - A raw header value.
     * @returns {string} The value with RFC 2047 encoded words decoded.
     */
    const decode = value =>
      value
        ? MailServices.mimeConverter.decodeMimeHeader(
            value,
            charset,
            false,
            true
          ) || value
        : "";

    const subject = decode(rawHeader(headers, "subject"));
    if (isForward) {
      // Forwarding only keeps the subject, the rest is for the new message.
      if (subject) {
        const prefix =
          Services.prefs.getStringPref("mail.forward_subject_prefix", "") ||
          "Fwd";
        fields.subject = `${prefix}: ${subject}`;
      }
    } else {
      fields.from = toUnicode(rawHeader(headers, "from"));
      fields.replyTo = toUnicode(rawHeader(headers, "reply-to"));
      fields.to = toUnicode(rawHeaderAll(headers, "to"));
      fields.cc = toUnicode(rawHeaderAll(headers, "cc"));
      fields.bcc = toUnicode(rawHeaderAll(headers, "bcc"));
      fields.subject = subject;
      fields.newsgroups = decode(rawHeaderAll(headers, "newsgroups"));
      fields.followupTo = decode(rawHeaderAll(headers, "followup-to"));
      fields.references = decode(rawHeaderAll(headers, "references"));
      const priority = decode(rawHeader(headers, "x-priority"));
      if (priority) {
        fields.priority = priorityName(priority);
      }
      const otherHeaders = Services.prefs
        .getCharPref("mail.compose.other.header", "")
        .toLowerCase()
        .split(",")
        .map(name => name.trim())
        .filter(Boolean);
      if (otherHeaders.length) {
        fields.otherHeaders = otherHeaders.map(name =>
          decode(rawHeader(headers, name))
        );
      }
    }
    fields.contentLanguage = rawHeader(headers, "content-language") ?? "";

    // Only keep the message ID of drafts and of templates being edited.
    if (isDraft || type == Ci.nsIMsgCompType.EditTemplate) {
      fields.messageId = rawHeader(headers, "message-id") ?? "";
    }

    if (draftInfo) {
      fields.attachVCard = draftInfoParam("vcard") == "1";
      const receipt = draftInfoParam("receipt");
      fields.returnReceipt = !!receipt && receipt != "0";
      if (fields.returnReceipt) {
        fields.receiptHeaderType = (parseInt(receipt) || 0) - 1;
      }
      fields.DSN = draftInfoParam("DSN") == "1";
      fields.attachmentReminder = draftInfoParam("attachmentreminder") == "1";
      const deliveryFormat = draftInfoParam("deliveryformat");
      if (deliveryFormat) {
        fields.deliveryFormat = parseInt(deliveryFormat);
      }
    }

    const identityKey = rawHeader(headers, "x-identity-key");
    if (identityKey) {
      const overrulingIdentity = MailServices.accounts.getIdentity(identityKey);
      if (overrulingIdentity) {
        identity = overrulingIdentity;
        fields.creatorIdentityKey = identityKey;
      }
    }

    const { body } = message;
    const attachments = [...message.attachments];
    const hasText = !!body && isMessageBodyType(body.type);
    const isHTML = hasText && body.type == "text/html";
    let text = "";

    if (hasText) {
      /**
       * @param {DraftPiece} piece
       * @returns {string}
       */
      const textOf = piece => {
        const decoded = decodeText(
          piece.data,
          autodetectCharset
            ? ""
            : piece.part.headers.contentType.get("charset") || charset
        );
        return isFlowedPart(piece) ? removeSpaceStuffing(decoded) : decoded;
      };
      // libmime keeps the line break before a boundary in each part, so the
      // parts end up separated by an empty line.
      text = [body, ...message.appendedBodies]
        .map(textOf)
        .join(Services.appinfo.OS == "WINNT" ? "\r\n\r\n" : "\n\n");
    } else if (body) {
      attachments.unshift(body);
    }

    // Edit as new and forwarding use the identity's format, the others keep
    // the format of the message. All can be overridden to the other format.
    let wantsHTML = isHTML;
    if (type == Ci.nsIMsgCompType.EditAsNew || isForward) {
      wantsHTML = identity.composeHtml != overrideComposeFormat;
    } else if (overrideComposeFormat) {
      wantsHTML = !wantsHTML;
    }
    if (hasText && wantsHTML && !isHTML) {
      text = plainTextToHTML(text);
    }
    if (isForward && body) {
      // HTML bodies get HTML headers, and are converted to plain text after.
      text = insertForwardedHeaders(text, raw, {
        html: isHTML || wantsHTML,
        charset,
      });
    }
    fields.body = text;
    if (isHTML && !wantsHTML) {
      fields.ConvertBodyToPlainText();
    }
    let composeFormat = Ci.nsIMsgCompFormat.Default;
    if (hasText || isForward) {
      composeFormat = wantsHTML
        ? Ci.nsIMsgCompFormat.HTML
        : Ci.nsIMsgCompFormat.PlainText;
    }

    if (isDraft || (type == Ci.nsIMsgCompType.EditTemplate && body)) {
      fields.draftId = originalMsgURI;
    }
    if (type == Ci.nsIMsgCompType.EditTemplate && body) {
      fields.templateId = originalMsgURI;
    }

    for (const piece of attachments) {
      fields.addAttachment(await this.#createAttachment(piece));
    }

    if (body || isForward) {
      return this.#createParams(
        fields,
        type,
        composeFormat,
        identity,
        originalMsgURI,
        origMsgHdr
      );
    }
    return this.#createParams(
      fields,
      isDraft ? Ci.nsIMsgCompType.Draft : Ci.nsIMsgCompType.Template,
      composeFormat,
      identity,
      "",
      origMsgHdr
    );
  }

  /**
   * Save an attachment to a temporary file.
   *
   * @param {DraftPiece} piece
   * @returns {Promise<nsIMsgAttachment>}
   */
  async #createAttachment(piece) {
    let extension = /\.([\w-]{1,18})$/.exec(piece.name)?.[1];
    if (!extension) {
      try {
        extension = Cc["@mozilla.org/mime;1"]
          .getService(Ci.nsIMIMEService)
          .getPrimaryExtension(piece.type, "");
      } catch (e) {}
    }
    const path = await IOUtils.createUniqueFile(
      PathUtils.tempDir,
      `nsmail.${extension || "tmp"}`,
      0o600
    );
    const chunkSize = 256 * 1024;
    for (let start = 0; start < piece.data.length; start += chunkSize) {
      await IOUtils.write(
        path,
        MailStringUtils.byteStringToUint8Array(
          piece.data.slice(start, start + chunkSize)
        ),
        { mode: "append" }
      );
    }
    const url = PathUtils.toFileURI(path);

    let name = piece.name;
    if (isVCard(piece.type)) {
      name = piece.description;
    }
    if (!name) {
      name = piece.type == "message/rfc822" ? "ForwardedMessage.eml" : url;
    }

    const attachment = Cc[
      "@mozilla.org/messengercompose/attachment;1"
    ].createInstance(Ci.nsIMsgAttachment);
    attachment.name = name;
    attachment.url = url;
    attachment.temporary = true;
    attachment.contentType = piece.contentType;
    attachment.size = piece.data.length;
    if (piece.cloudPartInfo) {
      attachment.sendViaCloud = true;
      attachment.cloudFileAccountKey = MimeParser.getParameter(
        piece.cloudPartInfo,
        "provider"
      );
      attachment.contentLocation = MimeParser.getParameter(
        piece.cloudPartInfo,
        "url"
      );
      attachment.cloudPartHeaderData = MimeParser.getParameter(
        piece.cloudPartInfo,
        "data"
      );
    }
    return attachment;
  }

  /**
   * @param {nsIMsgCompFields} fields
   * @param {integer} type - The nsIMsgCompType.
   * @param {integer} format - The nsIMsgCompFormat.
   * @param {nsIMsgIdentity} identity
   * @param {string} originalMsgURI - The URI of the message, or "".
   * @param {?nsIMsgDBHdr} origMsgHdr
   * @returns {nsIMsgComposeParams}
   */
  #createParams(fields, type, format, identity, originalMsgURI, origMsgHdr) {
    const params = Cc[
      "@mozilla.org/messengercompose/composeparams;1"
    ].createInstance(Ci.nsIMsgComposeParams);
    params.type = type;
    params.format = format;
    params.identity = identity;
    params.composeFields = fields;
    if (originalMsgURI) {
      params.originalMsgURI = originalMsgURI;
    }
    if (origMsgHdr) {
      params.origMsgHdr = origMsgHdr;
    }
    return params;
  }
}
