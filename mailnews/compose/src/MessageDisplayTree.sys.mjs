/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Decides how the parts of a message are shown, the way libmime's classes do
 * for display and quoting, so the result can be rendered as HTML.
 */

import {
  contentId,
  mediaType,
  parseTree,
  partName,
  pickAlternatives,
  rawHeader,
  relatedStructure,
} from "moz-src:///comm/mailnews/compose/src/MessageParts.sys.mjs";

/**
 * @import {MessageData, MessagePart} from "moz-src:///comm/mailnews/compose/src/MessageParts.sys.mjs"
 */

/**
 * Image types Gecko can display, see imgLoader::SupportImageWithMimeType().
 */
const INLINE_IMAGE_TYPE =
  /^image\/(png|apng|x-png|gif|jpeg|jpg|pjpeg|bmp|x-ms-bmp|x-icon|vnd\.microsoft\.icon|webp|avif|svg\+xml)$/;

const SMIME_MICALGS = new Set([
  "rsa-md5",
  "md5",
  "sha1",
  "sha-1",
  "rsa-sha1",
  "rsa-sha-1",
  "rsa-sha",
  "sha-256",
  "sha256",
  "2.16.840.1.101.3.4.2.1",
  "sha-384",
  "sha384",
  "2.16.840.1.101.3.4.2.2",
  "sha-512",
  "sha512",
  "2.16.840.1.101.3.4.2.3",
]);

/** Kinds of libmime's text classes, which are shown unless named. */
const TEXT_KINDS = new Set([
  "plain",
  "flowed",
  "html",
  "html-plain",
  "html-sanitized",
  "enriched",
  "richtext",
  "converter",
]);

/** Kinds of libmime's containers, except messages. */
const CONTAINER_KINDS = new Set([
  "untyped",
  "mixed",
  "other",
  "parallel",
  "appledouble",
  "alternative",
  "related",
  "digest",
  "signed",
  "pgp-signed",
]);

/** The kinds libmime allows when mailnews.display.disallow_mime_handlers is 100. */
const VANILLA_KINDS = new Set([
  "plain",
  "flowed",
  "html-sanitized",
  "html-plain",
  "mixed",
  "other",
  "alternative",
  "digest",
  "appledouble",
  "message",
  "external",
  "signed",
]);

/**
 * @typedef {object} DisplayOptions - The preferences affecting how parts are
 *   shown.
 * @property {integer} htmlAs - The effective mailnews.display.html_as.
 * @property {integer} disallow - mailnews.display.disallow_mime_handlers.
 * @property {boolean} flowed - Whether format=flowed is supported.
 * @property {boolean} inlineText - mail.inline_attachments.text.
 * @property {boolean} restricted - Whether only unnamed text parts are shown,
 *   as when quoting without mail.reply_quote_inline.
 */

/**
 * @typedef {object} DisplayNode - A part of a message and how it is shown.
 * @property {MessagePart} part - The part, with the line break libmime keeps
 *   at the end of buffered parts. Parts of kind "external" have no body,
 *   unless they are in a multipart/related, where cid: URLs can refer to them.
 * @property {string} type - The effective lowercase media type.
 * @property {string} kind - How the part is shown: a kind of text from
 *   TEXT_KINDS, "untyped" for text without a type, "image", "message" for an
 *   attached message, a container kind from CONTAINER_KINDS, or "external"
 *   for a part which is only shown as an attachment.
 * @property {string} [contract] - The contract ID of the
 *   nsISimpleMimeConverter, for kind "converter".
 * @property {string} name - The name of the part, or "".
 * @property {DisplayNode[]} children - The parts shown in a container, in
 *   order, or the top part of an attached message.
 * @property {?Map<string, MessagePart>} resources - The parts cid: URLs can
 *   refer to, in the root of a multipart/related.
 */

/**
 * @param {integer} [junkScore=0] - The junk score of the message.
 * @returns {DisplayOptions} The options set by the preferences, showing named
 *   parts too.
 */
export function readDisplayOptions(junkScore = 0) {
  const prefs = Services.prefs;
  const disallow = prefs.getIntPref("mailnews.display.disallow_mime_handlers");
  let htmlAs = prefs.getIntPref("mailnews.display.html_as");
  if (disallow > 0 && htmlAs == 0) {
    htmlAs = 1;
  }
  if (
    htmlAs == 0 &&
    junkScore > 50 &&
    prefs.getBoolPref("mail.spam.display.sanitize", false)
  ) {
    htmlAs = 3;
  }
  return {
    htmlAs,
    disallow,
    flowed: !prefs.getBoolPref(
      "mailnews.display.disable_format_flowed_support"
    ),
    inlineText: prefs.getBoolPref("mail.inline_attachments.text"),
    restricted: false,
  };
}

/**
 * Port of MimeHeaders_get_name().
 *
 * @param {MessagePart} part
 * @returns {string} The name of the part, or "".
 */
function nameOf(part) {
  return (
    partName(part) ||
    rawHeader(part.headers, "content-name") ||
    rawHeader(part.headers, "x-sun-data-name") ||
    ""
  );
}

/** Parts nested deeper are only shown as attachments, like in libmime. */
const MAX_PART_DEPTH = 64;

/**
 * @typedef {object} PartClass - How a part is shown.
 * @property {string} kind - See DisplayNode.
 * @property {string} type - The effective lowercase media type.
 * @property {string} [contract] - See DisplayNode.
 */

/**
 * @typedef {object} TreeContext
 * @property {WeakMap<MessagePart, PartClass>} classes - How the parts of the
 *   message are shown.
 * @property {DisplayOptions} options
 */

/**
 * Build the display tree of a message.
 *
 * @param {MessageData} message
 * @param {DisplayOptions} options
 * @returns {?DisplayNode} The top part, or null if the message is empty.
 */
export function buildDisplayTree(message, options) {
  return displayTree(message, options, 0);
}

/**
 * @param {MessageData} message
 * @param {DisplayOptions} options
 * @param {integer} depth - How deeply the message is nested, as libmime counts
 *   it.
 * @returns {?DisplayNode}
 */
function displayTree(message, options, depth) {
  if (!message.length) {
    return null;
  }
  /** @type {TreeContext} */
  const context = { classes: new WeakMap(), options };
  const { classes } = context;
  /**
   * Classify each part when its headers have been parsed.
   *
   * @param {MessagePart} part
   * @param {MessagePart[]} ancestors
   * @returns {boolean}
   */
  const keepBody = (part, ancestors) => {
    const parent = ancestors.at(-1);
    const partClass = classify(
      part,
      parent ? classes.get(parent).type : "",
      options
    );
    if (depth + ancestors.length + 1 > MAX_PART_DEPTH) {
      partClass.kind = "external";
    }
    classes.set(part, partClass);
    return (
      partClass.kind != "external" ||
      ancestors.some(
        ancestor => classes.get(ancestor).type == "multipart/related"
      )
    );
  };
  const root = parseTree(withFinalNewline(message), {
    keepBody,
    parseMessage: part => classes.get(part).kind == "message",
  });
  return root ? displayNode(root, null, context, depth + 1) : null;
}

/**
 * @param {MessagePart} part
 * @param {?Map<string, MessagePart>} resources - The parts cid: URLs can refer
 *   to, if the part is in the root of a multipart/related.
 * @param {TreeContext} context
 * @param {integer} depth - How deeply the part is nested.
 * @param {function(MessagePart):MessagePart} [adjust] - Changes the part the
 *   way libmime sees it.
 * @returns {DisplayNode}
 */
function displayNode(part, resources, context, depth, adjust = p => p) {
  const { kind, type, contract } = context.classes.get(part);
  /** @type {DisplayNode} */
  const node = {
    part: adjust(part),
    type,
    kind,
    contract,
    name: nameOf(part),
    children: [],
    resources,
  };
  /**
   * @param {MessagePart} child
   * @param {?Map<string, MessagePart>} [childResources]
   * @param {function(MessagePart):MessagePart} [childAdjust]
   * @returns {DisplayNode}
   */
  const childNode = (child, childResources = resources, childAdjust) =>
    displayNode(child, childResources, context, depth + 1, childAdjust);

  switch (kind) {
    case "message": {
      // jsmime only parses attached messages declared as such.
      const tree = part.children[0]
        ? childNode(part.children[0], null, endsWithNewline)
        : displayTree(part.body, context.options, depth);
      if (tree) {
        node.children.push(tree);
      }
      break;
    }
    case "alternative":
      node.children = pickAlternatives(part.children).map(alternative =>
        childNode(alternative, resources, bufferedPart)
      );
      break;
    case "related": {
      // The parts without Content-ID or Content-Location are shown first.
      const structure = relatedStructure(part);
      if (structure) {
        node.children = [
          ...structure.others
            .filter(
              other =>
                !contentId(other) &&
                !rawHeader(other.headers, "content-location")
            )
            .map(other => childNode(other)),
          childNode(structure.head, structure.resources, bufferedPart),
        ];
      }
      break;
    }
    case "signed":
    case "pgp-signed":
      if (part.children[0]) {
        node.children.push(childNode(part.children[0]));
      }
      break;
    case "mixed":
    case "other":
    case "parallel":
    case "appledouble":
    case "digest":
      node.children = part.children.map(other => childNode(other));
      break;
  }
  return node;
}

/**
 * Port of mime_create(): decide how a part is shown.
 *
 * @param {MessagePart} part
 * @param {string} parentType - The media type of the containing part.
 * @param {DisplayOptions} options
 * @returns {PartClass}
 */
function classify(part, parentType, options) {
  let type = "";
  if (rawHeader(part.headers, "content-type")) {
    type = mediaType(part);
  } else if (parentType == "multipart/digest") {
    type = "message/rfc822";
  } else if (parentType.startsWith("multipart/")) {
    type = "text/plain";
  }
  type = type.slice(type.lastIndexOf("?") + 1);
  type = typeFromName(part, type);

  let { kind, contract } = findClass(part, type, options);

  if (kind != "message" && !CONTAINER_KINDS.has(kind)) {
    const disposition =
      kind == "converter"
        ? "inline"
        : (rawHeader(part.headers, "content-disposition") ?? "")
            .trim()
            .split(/[\s;]/, 1)[0]
            .toLowerCase();
    const keep =
      !disposition ||
      disposition == "inline" ||
      (disposition != "attachment" && TEXT_KINDS.has(kind));
    if (
      !keep &&
      kind != "image" &&
      !(options.inlineText && kind != "converter" && TEXT_KINDS.has(kind))
    ) {
      kind = "external";
    }
  }

  if (options.restricted) {
    if (TEXT_KINDS.has(kind)) {
      if (nameOf(part)) {
        kind = "external";
      }
    } else if (!CONTAINER_KINDS.has(kind)) {
      kind = "external";
    }
  }
  return { kind, type, contract };
}

/**
 * Some clients declare all attachments as application/octet-stream, so
 * guess the type from the file name.
 *
 * @param {MessagePart} part
 * @param {string} type
 * @returns {string}
 */
function typeFromName(part, type) {
  if (
    type != "application/octet-stream" &&
    type != "application/x-unknown-content-type"
  ) {
    return type;
  }
  const name = nameOf(part);
  const dot = name.lastIndexOf(".");
  if (dot == -1) {
    return type;
  }
  let guess;
  try {
    guess = Cc["@mozilla.org/mime;1"]
      .getService(Ci.nsIMIMEService)
      .getTypeFromExtension(name.slice(dot + 1))
      .toLowerCase();
  } catch (e) {
    return type;
  }
  if (
    !guess ||
    guess == "application/x-unknown-content-type" ||
    guess == "multipart/appledouble" ||
    (guess == "message/rfc822" &&
      rawHeader(part.headers, "content-transfer-encoding")
        ?.trim()
        .toLowerCase() == "base64")
  ) {
    return type;
  }
  return guess;
}

/**
 * Port of mime_find_class().
 *
 * @param {MessagePart} part
 * @param {string} type - The lowercase media type.
 * @param {DisplayOptions} options
 * @returns {{kind: string, contract?: string}}
 */
function findClass(part, type, options) {
  let contract = "";
  try {
    contract = Services.catMan.getCategoryEntry("simple-mime-converters", type);
  } catch (e) {}
  if (contract) {
    if (
      options.disallow > 0 &&
      (type.startsWith("text/vcard") || type.startsWith("text/x-vcard"))
    ) {
      return { kind: "external" };
    }
    return { kind: "converter", contract };
  }
  // Only decrypted when the whole message is encrypted.
  if (type == "multipart/encrypted") {
    return { kind: "external" };
  }
  if (
    type == "multipart/signed" &&
    part.headers.contentType.get("protocol")?.toLowerCase() ==
      "application/pgp-signature"
  ) {
    return { kind: "pgp-signed" };
  }
  const kind = builtinClass(part, type, options);
  const disallow = options.disallow;
  if (
    disallow &&
    (disallow == 100
      ? !VANILLA_KINDS.has(kind)
      : kind == "html" ||
        (disallow >= 2 && kind == "image") ||
        (disallow >= 3 && (kind == "enriched" || kind == "richtext")))
  ) {
    return { kind: "external" };
  }
  return { kind };
}

/**
 * @param {MessagePart} part
 * @param {string} type - The lowercase media type.
 * @param {DisplayOptions} options
 * @returns {string} The kind of libmime class for the type.
 */
function builtinClass(part, type, options) {
  const params = part.headers.contentType;
  const htmlAs = options.htmlAs;
  if (!type || type == "text") {
    return "untyped";
  }
  const [major, minor] = type.split("/", 2);
  switch (major) {
    case "text":
      switch (minor) {
        case "html":
          return (
            { 0: "html", 2: "plain", 3: "html-sanitized", 4: "html" }[htmlAs] ??
            "html-plain"
          );
        case "enriched":
        case "richtext":
          return minor;
        case "rtf":
          return "external";
        case "plain":
          return options.flowed &&
            params.get("format")?.toLowerCase() == "flowed"
            ? "flowed"
            : "plain";
      }
      return "plain";
    case "multipart":
      switch (minor) {
        case "alternative":
        case "related":
          return htmlAs == 4 ? "other" : minor;
        case "digest":
        case "parallel":
        case "mixed":
          return minor;
        case "appledouble":
        case "header-set":
          return "appledouble";
        case "signed":
          return /^application\/(x-)?pkcs7-signature$/i.test(
            params.get("protocol") ?? ""
          ) && SMIME_MICALGS.has(params.get("micalg")?.toLowerCase())
            ? "signed"
            : "other";
      }
      return "other";
    case "message":
      switch (minor) {
        case "rfc822":
        case "news":
          return "message";
        case "external-body":
        case "partial":
          return "external";
      }
      return "plain";
    case "image":
      return INLINE_IMAGE_TYPE.test(type) ? "image" : "external";
  }
  if (type == "application/pgp" || type == "application/x-pgp-message") {
    return "plain";
  }
  return "external";
}

/**
 * MimeMessage makes sure a message ends in a newline.
 *
 * @param {MessageData} message
 * @returns {MessageData}
 */
function withFinalNewline(message) {
  return [message].flat().at(-1).endsWith("\n")
    ? message
    : [message, "\r\n"].flat();
}

/**
 * MimeMessage makes sure an attached message ends in a newline, which ends up
 * in its top part if that has no sub parts.
 *
 * @param {MessagePart} part - The top part of an attached message.
 * @returns {MessagePart}
 */
function endsWithNewline(part) {
  if (
    part.children.length ||
    part.body.endsWith("\n") ||
    rawHeader(part.headers, "content-transfer-encoding")
      ?.trim()
      .toLowerCase() == "base64"
  ) {
    return part;
  }
  return { ...part, body: part.body + "\r\n" };
}

/**
 * libmime buffers the parts of multipart/alternative and the root of
 * multipart/related, keeping the line break before the next boundary.
 *
 * @param {MessagePart} part
 * @returns {MessagePart}
 */
function bufferedPart(part) {
  if (
    part.children.length ||
    rawHeader(part.headers, "content-transfer-encoding")
      ?.trim()
      .toLowerCase() == "base64"
  ) {
    return part;
  }
  return { ...part, body: part.body + "\r\n" };
}
