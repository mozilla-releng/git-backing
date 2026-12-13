/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Helpers to read messages and pick their parts the way libmime does, shared
 * by the code which turns existing messages into new ones.
 */

import { MailServices } from "resource:///modules/MailServices.sys.mjs";
import { MailStringUtils } from "resource:///modules/MailStringUtils.sys.mjs";
import { jsmime } from "resource:///modules/jsmime.sys.mjs";
import { MimeParser } from "resource:///modules/mimeParser.sys.mjs";
import { NetUtil } from "resource://gre/modules/NetUtil.sys.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  MimeTreeDecrypter: "chrome://openpgp/content/modules/MimeTree.sys.mjs",
  getMimeTree: "chrome://openpgp/content/modules/MimeTree.sys.mjs",
});

/**
 * @typedef {Map<string, any> & {
 *   contentType: Map<string, string> & { type: string },
 *   getRawHeader(name: string): string[] | undefined,
 * }} StructuredHeaders - Headers as parsed by jsmime.
 */

/**
 * @typedef {string|string[]} MessageData - A message as a binary string, or as
 *   chunks of one, so that a large message needn't be copied into one string.
 */

/**
 * @typedef {object} MessagePart - A MIME part of the parsed message.
 * @property {string} partNum - The jsmime part number.
 * @property {StructuredHeaders} headers - The part headers.
 * @property {string} body - The transfer-decoded body, as a binary string, or
 *   "" if it wasn't kept.
 * @property {MessagePart[]} children - The sub parts.
 */

const PARSE_CHUNK_SIZE = 256 * 1024;

/**
 * jsmime emitter which collects the parts of a message into a tree.
 */
class PartTreeEmitter {
  /**
   * The top level part, once parsing has started.
   *
   * @type {?MessagePart}
   */
  root = null;

  /**
   * The parts currently being parsed, innermost last.
   *
   * @type {MessagePart[]}
   */
  #stack = [];

  /**
   * Whether to keep the body of the part started last.
   *
   * @type {boolean}
   */
  #keepCurrentBody = true;

  /** @type {?KeepBody} */
  #keepBody;

  /**
   * @param {?KeepBody} keepBody
   */
  constructor(keepBody) {
    this.#keepBody = keepBody;
  }

  /**
   * @param {string} partNum
   * @param {StructuredHeaders} headers
   */
  startPart(partNum, headers) {
    const part = { partNum, headers, body: "", children: [] };
    const parent = this.#stack.at(-1);
    if (parent) {
      parent.children.push(part);
    } else {
      this.root = part;
    }
    this.#keepCurrentBody =
      !this.#keepBody || this.#keepBody(part, this.#stack);
    this.#stack.push(part);
  }

  /**
   * @returns {boolean} Whether to decode and deliver the data of the current
   *   part.
   */
  wantsPartData() {
    return this.#keepCurrentBody;
  }

  /**
   * The part whose headers were parsed last, while its body is parsed.
   *
   * @type {MessagePart}
   */
  get currentPart() {
    return this.#stack.at(-1);
  }

  endPart() {
    this.#stack.pop();
  }

  /**
   * @param {string} partNum
   * @param {string} data - The decoded data, as a binary string.
   */
  deliverPartData(partNum, data) {
    this.#stack.at(-1).body += data;
  }
}

/**
 * @callback KeepBody
 * @param {MessagePart} part - A part whose headers have been parsed.
 * @param {MessagePart[]} ancestors - The parts containing it, outermost first.
 * @returns {boolean} Whether to keep the body of the part.
 */

/**
 * Parse a message into a tree of parts.
 *
 * @param {MessageData} message
 * @param {object} [options]
 * @param {KeepBody} [options.keepBody] - Decides which bodies to keep, by
 *   default all.
 * @param {function(MessagePart):boolean} [options.parseMessage] - Decides
 *   which attached messages are parsed, so that their top part is their only
 *   child. By default none are, so their body is the whole attached message.
 * @returns {?MessagePart}
 */
export function parseTree(
  message,
  { keepBody = null, parseMessage = null } = {}
) {
  const emitter = new PartTreeEmitter(keepBody);
  const parser = new jsmime.MimeParser(emitter, {
    bodyformat: "decode",
    strformat: "binarystring",
    decodeSubMessages: parseMessage
      ? () => parseMessage(emitter.currentPart)
      : false,
  });
  // jsmime decodes each chunk it gets at once, needing several copies of it.
  for (const chunk of [message].flat()) {
    for (let start = 0; start < chunk.length; start += PARSE_CHUNK_SIZE) {
      parser.deliverData(chunk.slice(start, start + PARSE_CHUNK_SIZE));
    }
  }
  parser.deliverEOF();
  return emitter.root;
}

/**
 * @param {StructuredHeaders} headers
 * @param {string} name - The lowercase header name.
 * @returns {?string} The first raw value of the header.
 */
export function rawHeader(headers, name) {
  return headers.getRawHeader(name)?.[0] ?? null;
}

/**
 * @param {MessagePart} part
 * @returns {string} The lowercase media type, e.g. "text/html".
 */
export function mediaType(part) {
  return part.headers.contentType.type.toLowerCase();
}

/**
 * @param {string} value - A Content-ID, possibly in angle brackets.
 * @returns {string} The bare lowercase Content-ID.
 */
export function normalizeContentId(value) {
  return value.trim().replace(/^<|>$/g, "").toLowerCase();
}

/**
 * @param {MessagePart} part
 * @returns {string} The normalized Content-ID of the part, or "".
 */
export function contentId(part) {
  return normalizeContentId(rawHeader(part.headers, "content-id") ?? "");
}

/**
 * @typedef {object} RelatedStructure - The parts of a multipart/related.
 * @property {MessagePart} head - The root part, which is shown.
 * @property {MessagePart[]} others - The other parts, in order.
 * @property {Map<string, MessagePart>} resources - The other parts with a
 *   Content-ID, by lowercase Content-ID.
 */

/**
 * Port of libmime's MimeMultipartRelated, which takes the part the start
 * parameter refers to as root, or else the first part.
 *
 * @param {MessagePart} part - A multipart/related part.
 * @returns {?RelatedStructure} The structure, or null if there are no parts.
 */
export function relatedStructure(part) {
  const start = normalizeContentId(part.headers.contentType.get("start") ?? "");
  const head =
    (start && part.children.find(child => contentId(child) == start)) ||
    part.children[0];
  if (!head) {
    return null;
  }
  const others = part.children.filter(child => child != head);
  return {
    head,
    others,
    resources: new Map(
      others.filter(contentId).map(child => [contentId(child), child])
    ),
  };
}

const Priority = {
  UNDISPLAYABLE: 0,
  LOW: 1,
  TEXT_UNKNOWN: 2,
  TEXT_PLAIN: 3,
  NORMAL: 4,
  HIGH: 5,
  HIGHEST: 6,
};

/**
 * Port of libmime's MimeMultipartAlternative_display_part_p().
 *
 * @param {MessagePart} part
 * @param {boolean} preferPlaintext
 * @returns {integer} The Priority of the part as an alternative.
 */
function alternativePriority(part, preferPlaintext) {
  if (!rawHeader(part.headers, "content-type")) {
    return Priority.UNDISPLAYABLE;
  }
  const type = mediaType(part);
  if (type == "text") {
    return preferPlaintext ? Priority.HIGH : Priority.TEXT_UNKNOWN;
  }
  if (type == "text/plain") {
    return preferPlaintext ? Priority.HIGHEST : Priority.TEXT_PLAIN;
  }
  if (/^text\/(html|enriched|richtext|rtf)$/.test(type)) {
    return Priority.HIGH;
  }
  if (type == "text/calendar") {
    return Priority.NORMAL;
  }
  if (type.startsWith("text/")) {
    return Priority.TEXT_UNKNOWN;
  }
  if (type.startsWith("image/")) {
    return preferPlaintext ? Priority.UNDISPLAYABLE : Priority.LOW;
  }
  if (type.startsWith("multipart/") || type.startsWith("message/")) {
    return Priority.NORMAL;
  }
  return Priority.UNDISPLAYABLE;
}

/**
 * Pick the alternatives libmime would show: the last one of the highest
 * priority, and the calendar parts and misplaced attachments after it.
 *
 * @param {MessagePart[]} alternatives
 * @returns {MessagePart[]} The chosen alternative first, or nothing if none
 *   can be displayed.
 */
export function pickAlternatives(alternatives) {
  const preferPlaintext = Services.prefs.getBoolPref(
    "mailnews.display.prefer_plaintext",
    false
  );
  const priorities = alternatives.map(part =>
    alternativePriority(part, preferPlaintext)
  );
  const best = Math.max(Priority.UNDISPLAYABLE, ...priorities);
  if (best == Priority.UNDISPLAYABLE) {
    return [];
  }
  const chosen = priorities.lastIndexOf(best);
  const extras = alternatives.slice(chosen + 1).filter(part => {
    if (!rawHeader(part.headers, "content-type")) {
      return false;
    }
    const type = mediaType(part);
    return (
      type == "text/calendar" ||
      (!type.startsWith("text/") && !type.startsWith("multipart/"))
    );
  });
  return [alternatives[chosen], ...extras];
}

/**
 * @param {MessagePart} part
 * @returns {string} The file name of the part, or "".
 */
export function partName(part) {
  const disposition = rawHeader(part.headers, "content-disposition") ?? "";
  return (
    (disposition && MimeParser.getParameter(disposition, "filename")) ||
    part.headers.contentType.get("name") ||
    ""
  );
}

/**
 * @param {MessagePart} part
 * @returns {string} A data URL with the body of the part.
 */
export function dataURL(part) {
  return `data:${mediaType(part)};base64,${btoa(part.body)}`;
}

/**
 * @param {nsIURI} messageURL - The URL to load the message from.
 * @param {MessagePart} part
 * @returns {string} The URL libmime uses for the part.
 */
function messagePartURL(messageURL, part) {
  const params = new URLSearchParams(messageURL.query);
  params.delete("type");
  params.set("part", part.partNum ? `1.${part.partNum}` : "1");
  params.set("type", mediaType(part));
  params.set("filename", partName(part) || mediaType(part).replace("/", "."));
  return messageURL.mutate().setQuery(params.toString()).finalize().spec;
}

/**
 * @typedef {object} RelatedContext
 * @property {Map<string, MessagePart>} parts - The related parts by lowercase
 *   Content-ID.
 * @property {Set<MessagePart>} hidden - Gets the parts added which are shown in
 *   the body, and therefore not attached.
 * @property {function(MessagePart):string} partURL - Returns the URL to
 *   reference a part with.
 */

/**
 * Replace attribute values which are cid: references to related parts, if
 * the part can be shown inline or is the target of a link.
 *
 * @param {string} html - The HTML, as a binary string.
 * @param {RelatedContext} related
 * @returns {string}
 */
export function replaceCidReferences(html, related) {
  return html.replace(/<[^>]*>/g, tag => {
    const isAnchor = /^<a\s/i.test(tag);
    return tag.replace(
      /(=\s*)(["']?)cid:([^"'\s>]+)\2/gi,
      (match, assign, quote, cid) => {
        cid = cid.toLowerCase();
        let part = related.parts.get(cid);
        if (!part) {
          try {
            part = related.parts.get(decodeURIComponent(cid));
          } catch (e) {}
        }
        if (!part) {
          return match;
        }
        const type = mediaType(part);
        if (
          !isAnchor &&
          !type.startsWith("image/") &&
          !type.startsWith("text/")
        ) {
          return match;
        }
        // Named text files are what the user needs, so keep attaching them.
        if (!(partName(part) && type.startsWith("text/"))) {
          related.hidden.add(part);
        }
        quote ||= '"';
        return `${assign}${quote}${related.partURL(part)}${quote}`;
      }
    );
  });
}

/**
 * @param {string} text
 * @returns {string} The text with HTML special characters escaped.
 */
export function escapeHTML(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Decode text in the given charset, falling back to treating the bytes as
 * Latin-1 if the charset is unknown.
 *
 * @param {string} data - The bytes, as a binary string.
 * @param {string} charset - The charset, or "" to detect it.
 * @returns {string}
 */
export function decodeText(data, charset) {
  if (!charset) {
    charset = MailStringUtils.detectCharset(data);
  }
  try {
    return MailStringUtils.byteStringToString(data, charset || "utf-8");
  } catch (e) {
    return data;
  }
}

/**
 * Read the whole message.
 *
 * @param {string} msgURI
 * @returns {Promise<string[]>} The message, in chunks.
 */
function fetchMessage(msgURI) {
  return new Promise((resolve, reject) => {
    /** @type {string[]} */
    const chunks = [];
    let stream = null;
    MailServices.messageServiceFromURI(msgURI).streamMessage(
      msgURI,
      {
        onStartRequest() {},
        onDataAvailable(request, inputStream, offset, count) {
          if (!stream) {
            stream = Cc["@mozilla.org/binaryinputstream;1"].createInstance(
              Ci.nsIBinaryInputStream
            );
            stream.setInputStream(inputStream);
          }
          chunks.push(stream.readBytes(count));
        },
        onStopRequest(request, status) {
          if (Components.isSuccessCode(status)) {
            resolve(chunks);
          } else {
            reject(new Components.Exception("Reading message failed", status));
          }
        },
        QueryInterface: ChromeUtils.generateQI(["nsIStreamListener"]),
      },
      null,
      false,
      "",
      false
    );
  });
}

/**
 * @param {MessageData} message
 * @returns {string} The headers of the message, without the empty line ending
 *   them, found the way jsmime finds their end.
 */
export function headerBlock(message) {
  const endOfHeaders = /^\r?\n|(\r?\n)\1/g;
  let headers = "";
  for (const chunk of [message].flat()) {
    // An end of headers can start at most 3 characters before the new data.
    endOfHeaders.lastIndex = Math.max(0, headers.length - 3);
    headers += chunk;
    const end = endOfHeaders.exec(headers);
    if (end) {
      return headers.slice(0, end.index);
    }
  }
  return headers;
}

/**
 * @param {MessageData} message
 * @returns {StructuredHeaders} The headers of the message.
 */
export function messageHeaders(message) {
  return MimeParser.extractHeaders(headerBlock(message));
}

/**
 * @param {MessageData} message
 * @returns {string[]} The raw header fields of the message in order, still
 *   folded, without line break at the end.
 */
export function headerFields(message) {
  return headerBlock(message)
    .replace(/\r?\n/g, "\r\n")
    .split(/\r\n(?![ \t])/)
    .filter(Boolean);
}

/**
 * MimeTree stores decrypted raw header values as strings, but parsed ones as
 * arrays.
 *
 * @param {string|string[]} value
 * @returns {string}
 */
function joinRawHeader(value) {
  return [value].flat().join("");
}

/**
 * Decrypt a message which is encrypted as a whole with S/MIME or PGP/MIME,
 * like libmime does when loading a draft. Other messages are returned
 * unchanged.
 *
 * @param {string[]} message - The message, in chunks.
 * @returns {Promise<string[]>} The decrypted message.
 */
async function decryptMessage(message) {
  if (!message.length) {
    return message;
  }
  const type = messageHeaders(message).contentType.type.toLowerCase();
  if (type != "application/pkcs7-mime" && type != "multipart/encrypted") {
    return message;
  }
  const raw = message.join("");
  const tree = lazy.getMimeTree(raw, true);
  if (!tree) {
    return message;
  }
  const decrypter = new lazy.MimeTreeDecrypter();
  decrypter.mimeTree = tree;

  const outerHeaders = headerFields(raw)
    .filter(field => !/^content-/i.test(field))
    .map(field => field + "\r\n")
    .join("");

  let inner;
  if (decrypter.isSMIME(tree)) {
    decrypter.decryptSMIME(tree);
    if (!decrypter.cryptoChanged) {
      return message;
    }
    inner = "";
    for (const [name, value] of tree.headers._rawHeaders) {
      if (name.startsWith("content-")) {
        inner += `${name}: ${joinRawHeader(value)}\r\n`;
      }
    }
    inner += "\r\n" + tree.body;
  } else if (decrypter.isPgpMime(tree)) {
    await decrypter.decryptPGPMIME(tree);
    if (!decrypter.cryptoChanged) {
      return message;
    }
    if (tree.subParts[0]?.decryptedPgpMime) {
      inner = tree.subParts[0].body;
    } else {
      inner = `content-type: ${joinRawHeader(
        tree.headers._rawHeaders.get("content-type")
      )}\r\n\r\n${tree.body}`;
    }
  } else {
    return message;
  }
  return [outerHeaders + inner];
}

/**
 * Read a message from a URL.
 *
 * @param {string} spec
 * @returns {Promise<string>} The message, as a binary string.
 */
function fetchURL(spec) {
  return new Promise((resolve, reject) => {
    NetUtil.asyncFetch(
      {
        uri: spec,
        loadUsingSystemPrincipal: true,
        securityFlags:
          Ci.nsILoadInfo.SEC_ALLOW_CROSS_ORIGIN_SEC_CONTEXT_IS_NULL,
        contentPolicyType: Ci.nsIContentPolicy.TYPE_OTHER,
      },
      (stream, status) => {
        if (!Components.isSuccessCode(status)) {
          reject(new Components.Exception("Reading message failed", status));
          return;
        }
        resolve(NetUtil.readInputStreamToString(stream, stream.available()));
      }
    );
  });
}

/**
 * Find an attached message by its libmime part number.
 *
 * @param {string} raw - The message, as a binary string.
 * @param {string} partNum - The libmime part number, e.g. "1.2".
 * @returns {?string} The attached message, as a binary string.
 */
function extractMessagePart(raw, partNum) {
  /**
   * @param {MessagePart} part
   * @param {string} rest - The part number to find, relative to the message.
   * @returns {?MessagePart} The attached message the part number is in.
   */
  const find = (part, rest) =>
    part.partNum &&
    (rest == part.partNum || rest.startsWith(part.partNum + ".")) &&
    mediaType(part).startsWith("message/")
      ? part
      : part.children.reduce(
          (found, child) => found ?? find(child, rest),
          null
        );

  let rest = partNum.replace(/^1\.?/, "");
  while (rest) {
    const root = parseTree(raw);
    const found = root && find(root, rest);
    if (!found) {
      return null;
    }
    raw = found.body;
    rest = rest.slice(found.partNum.length + 1);
  }
  return raw;
}

/**
 * @param {string} msgURI
 * @returns {boolean} Whether the URI is the URI of a message in a folder,
 *   rather than the URL of an attached message or a message file.
 */
function isFolderMessageURI(msgURI) {
  return (
    !msgURI.startsWith("file:") &&
    !msgURI.startsWith("mailbox:") &&
    !msgURI.includes("&realtype=message/rfc822") &&
    !msgURI.includes("type=application/x-message-display")
  );
}

/**
 * @param {string} fileURL - The file: URL of a message file.
 * @returns {string} The mailbox: URL to read the message file with.
 */
export function messageFileURL(fileURL) {
  return `mailbox:${fileURL.slice("file:".length).split("?")[0]}?number=0`;
}

/**
 * Read a message, like nsMsgQuote does.
 *
 * @param {string} msgURI - The message URI, or for attached messages and
 *   message files, the URL.
 * @returns {Promise<string[]>} The message, in chunks.
 */
async function loadMessage(msgURI) {
  // XXX nsMsgQuote always reads the message from a channel on its URL. Doing
  // that for messages in folders too would make fetchMessage() unnecessary.
  if (msgURI.startsWith("file:")) {
    msgURI = messageFileURL(msgURI);
  }
  if (!isFolderMessageURI(msgURI)) {
    const queryStart = msgURI.indexOf("?");
    const base = queryStart == -1 ? msgURI : msgURI.slice(0, queryStart);
    const params =
      queryStart == -1 ? [] : msgURI.slice(queryStart + 1).split("&");
    const partNum = params
      .find(param => param.startsWith("part="))
      ?.slice("part=".length);
    const kept = params.filter(
      param => param && !/^(part|filename|type|realtype|header)=/.test(param)
    );
    const url = kept.length ? `${base}?${kept.join("&")}` : base;
    let raw = await fetchURL(url);
    if (partNum) {
      raw = extractMessagePart(raw, decodeURIComponent(partNum)) ?? "";
    }
    return raw ? [raw] : [];
  }
  return fetchMessage(msgURI);
}

/**
 * @typedef {object} ReadMessage
 * @property {string[]} stored - The message as stored, in chunks.
 * @property {string[]} raw - The message, decrypted if it is encrypted as a
 *   whole.
 * @property {function(MessagePart):string} partURL - Returns the URL to
 *   reference a part of the message with: the URL of the part in the original
 *   message if it can be loaded from there, else a data URL.
 */

/**
 * Read a message to turn it into a new one.
 *
 * @param {string} msgURI - The message URI, or for attached messages and
 *   message files, the URL.
 * @returns {Promise<ReadMessage>}
 */
export async function readMessage(msgURI) {
  const stored = await loadMessage(msgURI);
  const raw = await decryptMessage(stored);
  let partURL = dataURL;
  // Part URLs of a decrypted message, or of an attached one, can't be loaded.
  if (raw == stored) {
    if (isFolderMessageURI(msgURI)) {
      const messageURL =
        MailServices.messageServiceFromURI(msgURI).getUrlForUri(msgURI);
      partURL = part => messagePartURL(messageURL, part);
    } else if (msgURI.startsWith("mailbox:") && !/[?&]part=/.test(msgURI)) {
      const messageURL = Services.io.newURI(msgURI);
      partURL = part => messagePartURL(messageURL, part);
    }
  }
  return { stored, raw, partURL };
}
