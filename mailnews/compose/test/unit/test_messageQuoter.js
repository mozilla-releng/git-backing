/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Tests that the JS MessageQuoter quotes messages like libmime does.
 */

const { NetUtil } = ChromeUtils.importESModule(
  "resource://gre/modules/NetUtil.sys.mjs"
);

const MESSAGES = {
  plain:
    "Content-Type: text/plain; charset=utf-8\r\n\r\n" +
    "Hi <you> & me\r\n> quoted\r\n>> deeper\r\n>From here\r\n\r\nback\r\n" +
    "\r\n\r\n-- \r\nsig\r\n\r\n",
  trailingBlankLines:
    "Content-Type: text/plain\r\n\r\nfirst\r\n\r\n\r\nlast\r\n\r\n\r\n",
  flowed:
    "Content-Type: text/plain; charset=utf-8; format=flowed; delsp=yes\r\n\r\n" +
    "This is flo \r\nwed.\r\n> quoted  two \r\n> lines\r\n>> deeper\r\n" +
    "\r\n  indented\twith tab\r\n\r\n-- \r\nsig\r\n",
  flowedNoDelSp:
    "Content-Type: text/plain; format=flowed\r\n\r\n" +
    "Flowed \r\nline\r\n >not quoted\r\n\r\n> \r\n>\r\nend\r\n",
  html:
    "Content-Type: text/html; charset=utf-8\r\n" +
    'Content-Base: "http://example.com/ base/"\r\n\r\n' +
    '<html><head><meta http-equiv="refresh" content="1">' +
    '<meta http-equiv="Content-Type" content="text/html; charset=windows-1252">' +
    "<style>@media screen { p { color: red } } p { color: blue }</style>" +
    "</head><body><p>Hi &amp; bye</p></body></html>\r\n",
  alternative:
    "Content-Type: multipart/alternative; boundary=A\r\n\r\n" +
    "--A\r\nContent-Type: text/plain\r\n\r\nplain text\r\n" +
    "--A\r\nContent-Type: text/html\r\n\r\n<p>html text</p>\r\n--A--\r\n",
  related:
    "Content-Type: multipart/related; boundary=R\r\n\r\n" +
    "--R\r\nContent-Type: multipart/alternative; boundary=A\r\n\r\n" +
    "--A\r\nContent-Type: text/plain\r\n\r\nplain\r\n" +
    '--A\r\nContent-Type: text/html\r\n\r\n<p><img src="cid:img1@x"></p>\r\n' +
    "--A--\r\n" +
    "--R\r\nContent-Type: image/png\r\nContent-ID: <img1@x>\r\n" +
    "Content-Transfer-Encoding: base64\r\n\r\niVBORw0KGgo=\r\n" +
    "--R\r\nContent-Type: text/plain\r\n\r\nafter related\r\n--R--\r\n",
  mixed:
    "Content-Type: multipart/mixed; boundary=X\r\n\r\n" +
    "--X\r\nContent-Type: text/plain\r\n\r\nbody\r\n" +
    "--X\r\nContent-Type: text/plain; name=a.txt\r\n" +
    "Content-Disposition: attachment; filename=a.txt\r\n\r\nattached\r\n" +
    "--X\r\nContent-Type: image/png; name=a.png\r\n" +
    "Content-Transfer-Encoding: base64\r\n\r\niVBORw0KGgo=\r\n" +
    "--X\r\nContent-Type: application/octet-stream; name=b.txt\r\n\r\n" +
    "guessed\r\n" +
    "--X\r\nContent-Type: message/rfc822\r\n\r\n" +
    "From: c@d.invalid\r\nSubject: inner\r\n\r\ninner body\r\n" +
    "--X\r\nContent-Type: text/plain\r\nContent-Disposition: attachment\r\n" +
    "\r\nunnamed attachment\r\n" +
    "--X\r\nContent-Type: text/html\r\nContent-Disposition: attachment\r\n" +
    "\r\n<p>html attachment</p>\r\n" +
    "--X\r\nContent-Type: text/plain\r\nContent-Disposition: weird\r\n" +
    "\r\nweird disposition\r\n" +
    "--X\r\nContent-Type: text/plain\r\n\r\nafter\r\n--X--\r\n",
  mixedHtml:
    "Content-Type: multipart/mixed; boundary=X\r\n\r\n" +
    "--X\r\nContent-Type: text/html\r\n\r\n<p>first</p>\r\n" +
    "--X\r\nContent-Type: text/html\r\n\r\n<p>second</p>\r\n--X--\r\n",
  relatedCaseMismatch:
    "Content-Type: multipart/related; boundary=R\r\n\r\n" +
    '--R\r\nContent-Type: text/html\r\n\r\n<img src="cid:Img1@x">\r\n' +
    "--R\r\nContent-Type: image/png\r\nContent-ID: <img1@x>\r\n" +
    "Content-Transfer-Encoding: base64\r\n\r\niVBORw0KGgo=\r\n--R--\r\n",
  digest:
    "Content-Type: multipart/digest; boundary=D\r\n\r\n" +
    "--D\r\n\r\nSubject: one\r\n\r\nfirst message\r\n" +
    "--D\r\n\r\nSubject: two\r\n\r\nsecond message\r\n--D--\r\n",
  enriched:
    "Content-Type: text/enriched\r\n\r\n" +
    "<bold>Bold</bold> <<x> & <italic>it</italic> <unknown>u</unknown>\r\n" +
    "  \r\n<flushboth>both</flushboth> <comment>c</comment>\r\n",
  richtext:
    "Content-Type: text/richtext\r\n\r\n" +
    "<bold>Bold</bold><nl><lt>x> <comment>c</comment> <a b>\r\n",
  latin1:
    "Content-Type: text/plain; charset=iso-8859-1\r\n" +
    "Content-Transfer-Encoding: 8bit\r\n\r\nK\xe4se\r\n",
  noCharset:
    "Content-Type: text/plain\r\nContent-Transfer-Encoding: 8bit\r\n\r\n" +
    "K\xc3\xa4se\r\n",
  enrichedAttachment:
    "Content-Type: multipart/mixed; boundary=X\r\n\r\n" +
    "--X\r\nContent-Type: text/plain\r\n\r\nbody\r\n" +
    "--X\r\nContent-Type: text/enriched\r\n\r\n<bold>rich</bold>\r\n--X--\r\n",
  calendar:
    "Content-Type: multipart/alternative; boundary=A\r\n\r\n" +
    "--A\r\nContent-Type: text/plain\r\n\r\ninvitation\r\n" +
    "--A\r\nContent-Type: text/calendar; method=REQUEST\r\n\r\n" +
    "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\n" +
    "UID:1\r\nDTSTART:20260101T100000Z\r\nDTEND:20260101T110000Z\r\n" +
    "SUMMARY:Meeting\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n--A--\r\n",
  smimeSigned:
    'Content-Type: multipart/signed; protocol="application/pkcs7-signature"; ' +
    "micalg=sha-256; boundary=S\r\n\r\n" +
    "--S\r\nContent-Type: text/plain\r\n\r\nsigned text\r\n" +
    "--S\r\nContent-Type: application/pkcs7-signature; name=smime.p7s\r\n" +
    "Content-Transfer-Encoding: base64\r\n\r\nAAAA\r\n--S--\r\n" +
    "",
  unknownSigned:
    'Content-Type: multipart/signed; protocol="application/x-foo"; boundary=S\r\n\r\n' +
    "--S\r\nContent-Type: text/plain\r\n\r\nsigned text\r\n" +
    "--S\r\nContent-Type: application/x-foo\r\n\r\nsig\r\n--S--\r\n",
  appledouble:
    "Content-Type: multipart/mixed; boundary=M\r\n\r\n" +
    "--M\r\nContent-Type: text/plain\r\n\r\nbody\r\n" +
    "--M\r\nContent-Type: multipart/appledouble; boundary=D\r\n\r\n" +
    "--D\r\nContent-Type: application/applefile; name=a.txt\r\n\r\nfork\r\n" +
    "--D\r\nContent-Type: text/plain; name=a.txt\r\n\r\ndata fork\r\n--D--\r\n" +
    "--M--\r\n",
  otherTypes:
    "Content-Type: multipart/mixed; boundary=M\r\n\r\n" +
    "--M\r\nContent-Type: message/delivery-status\r\n\r\nStatus: 5.0.0\r\n" +
    "--M\r\nContent-Type: text/x-unknown\r\n\r\nunknown text\r\n" +
    "--M\r\nContent-Type: text/rtf\r\n\r\n{\\\\rtf1}\r\n" +
    "--M\r\nContent-Type: application/pgp\r\n\r\npgp text\r\n" +
    "--M\r\n\r\nno content type\r\n" +
    "--M\r\nContent-Type: image/x-unknown\r\n\r\nimg\r\n--M--\r\n",
  relatedStart:
    'Content-Type: multipart/related; boundary=R; start="<root@x>"\r\n\r\n' +
    "--R\r\nContent-Type: text/plain\r\nContent-ID: <other@x>\r\n\r\nother\r\n" +
    "--R\r\nContent-Type: text/html\r\nContent-ID: <root@x>\r\n\r\n<b>root</b>\r\n" +
    "--R--\r\n",
  relatedMixedRoot:
    "Content-Type: multipart/related; boundary=R\r\n\r\n" +
    "--R\r\nContent-Type: multipart/mixed; boundary=M\r\n\r\n" +
    '--M\r\nContent-Type: text/html\r\n\r\n<p><img src="cid:img1@x"></p>\r\n' +
    "--M\r\nContent-Type: text/plain; name=a.txt\r\n" +
    "Content-Disposition: attachment; filename=a.txt\r\n\r\nattached\r\n" +
    "--M--\r\n" +
    "--R\r\nContent-Type: image/png\r\nContent-ID: <img1@x>\r\n" +
    "Content-Transfer-Encoding: base64\r\n\r\niVBORw0KGgo=\r\n" +
    "--R\r\nContent-Type: image/png; name=orphan.png\r\nContent-ID: <img2@x>\r\n" +
    "Content-Transfer-Encoding: base64\r\n\r\niVBORw0KGgo=\r\n--R--\r\n",
  noContentType: "\r\nplain body\r\n> quoted\r\n",
  junk: 'Content-Type: text/html\r\n\r\n<p onclick="x()">junk <form><input></form></p>\r\n',
  utf16Meta:
    "Content-Type: text/html\r\n\r\n<html><head>" +
    '<meta http-equiv="content-type" content="text/html; charset=UTF-16">' +
    "</head><body>x</body></html>\r\n",
  partial:
    "X-Mozilla-Status: 0401\r\nX-UIDL: abc/def\r\n" +
    "Message-ID: <partial@example.invalid>\r\n" +
    "Content-Type: text/plain\r\n\r\nfirst lines\r\n",
  emlByName:
    "Content-Type: multipart/mixed; boundary=X\r\n\r\n" +
    "--X\r\nContent-Type: text/plain\r\n\r\nbody\r\n" +
    "--X\r\nContent-Type: application/octet-stream; name=fwd.eml\r\n\r\n" +
    "From: e@f.invalid\r\nSubject: by name\r\n\r\nbody by name\r\n--X--\r\n",
  // Deeper than the 64 levels of parts libmime shows.
  deeplyNested: Array.from({ length: 40 }, (_, i) => i).reduceRight(
    (inner, level) =>
      `Content-Type: multipart/mixed; boundary=L${level}\r\n\r\n` +
      `--L${level}\r\nContent-Type: text/plain\r\n\r\nlevel ${level}\r\n` +
      `--L${level}\r\nContent-Type: message/rfc822\r\n\r\n` +
      `Subject: level ${level + 1}\r\n${inner}\r\n--L${level}--\r\n`,
    "Content-Type: text/plain\r\n\r\ninnermost\r\n"
  ),
};

const PREF_SETS = {
  default: {},
  replyQuoteInline: { "mail.reply_quote_inline": true },
  notAsBlock: { "mail.quoteasblock": false },
  keepSignature: { "mail.strip_sig_on_reply": false },
  keepBlankLines: { "mail.body_sanitize_trailing_blank_lines": false },
  inlineText: {
    "mail.reply_quote_inline": true,
    "mail.inline_attachments.text": true,
  },
  htmlAsPlaintext: { "mailnews.display.html_as": 1 },
  htmlAsSource: { "mailnews.display.html_as": 2 },
  htmlSanitized: { "mailnews.display.html_as": 3 },
  htmlAllParts: {
    "mailnews.display.html_as": 4,
    "mail.reply_quote_inline": true,
  },
  preferPlaintext: { "mailnews.display.prefer_plaintext": true },
  noFlowed: { "mailnews.display.disable_format_flowed_support": true },
  disallowStrange: {
    "mailnews.display.disallow_mime_handlers": 3,
    "mail.reply_quote_inline": true,
  },
  vanilla: {
    "mailnews.display.disallow_mime_handlers": 100,
    "mail.reply_quote_inline": true,
  },
};

/** @type {Map<string, nsIMsgDBHdr>} */
const gHeaders = new Map();

add_setup(function () {
  localAccountUtils.loadLocalMailAccount();
  const inbox = localAccountUtils.inboxFolder.QueryInterface(
    Ci.nsIMsgLocalMailFolder
  );
  for (const [name, body] of Object.entries(MESSAGES)) {
    const messageId = `${name}@quote.invalid`;
    let message = body;
    if (!/^Message-ID:/im.test(message.split("\r\n\r\n", 1)[0])) {
      message = `Message-ID: <${messageId}>\r\n${message}`;
    }
    inbox.addMessage(
      `From: a@b.invalid\r\nTo: c@d.invalid\r\nSubject: ${name}\r\n${message}`
    );
    gHeaders.set(
      name,
      [...inbox.messages].find(hdr => hdr.subject == name)
    );
    if (name == "junk") {
      gHeaders.get(name).setStringProperty("junkscore", "100");
    }
  }
});

/**
 * Quote a message.
 *
 * @param {string} contract - The contract ID of the nsIMsgQuote to use.
 * @param {string} msgURI - The URI of the message to quote.
 * @param {?nsIMsgDBHdr} msgHdr
 * @returns {Promise<{html: string, headers: ?nsIMimeHeaders}>}
 */
function quote(contract, msgURI, msgHdr) {
  const quoter = Cc[contract].createInstance(Ci.nsIMsgQuote);
  const { promise, resolve } = Promise.withResolvers();
  let html = "";
  let headers = null;
  const listener = {
    QueryInterface: ChromeUtils.generateQI([
      "nsIMsgQuotingOutputStreamListener",
      "nsIStreamListener",
      "nsIRequestObserver",
      "nsISupportsWeakReference",
    ]),
    setMimeHeaders(value) {
      headers = value;
    },
    onStartRequest() {},
    onDataAvailable(request, stream, offset, count) {
      html += NetUtil.readInputStreamToString(stream, count, {
        charset: "UTF-8",
      });
    },
    onStopRequest() {
      resolve({ html, headers });
    },
  };
  quoter.quoteMessage(msgURI, false, listener, false, msgHdr);
  return promise;
}

/**
 * Quote a message with libmime and the MessageQuoter, and check they agree.
 * Image URLs are compared by the message and part they link to.
 *
 * @param {string} msgURI - The URI of the message to quote.
 * @param {?nsIMsgDBHdr} msgHdr
 * @param {string} description - What is being quoted.
 * @param {boolean} [ignoreImages=false] - Whether to leave the image URLs out
 *   of the comparison.
 * @returns {Promise<string>} The HTML quoted by MessageQuoter.
 */
async function checkLikeLibmime(
  msgURI,
  msgHdr,
  description,
  ignoreImages = false
) {
  const expected = await quote(
    "@mozilla.org/messengercompose/quoting;1",
    msgURI,
    msgHdr
  );
  const actual = await quote(
    "@mozilla.org/messengercompose/jsquoting;1",
    msgURI,
    msgHdr
  );
  /** @param {string} html */
  const normalize = html =>
    ignoreImages
      ? html.replace(/\b(src|SRC)="[^"]*"/g, '$1="IMAGE"')
      : html.replace(/&(header|type|filename)=[^&"]*/g, "");
  Assert.equal(
    normalize(actual.html),
    normalize(expected.html),
    `${description} should be quoted like libmime does`
  );
  for (const header of ["From", "To", "Subject", "Message-ID"]) {
    Assert.equal(
      actual.headers?.extractHeader(header, false),
      expected.headers?.extractHeader(header, false),
      `${description} should have the same ${header} header`
    );
  }
  return actual.html;
}

add_task(async function testLikeLibmime() {
  for (const [setName, prefs] of Object.entries(PREF_SETS)) {
    for (const [pref, value] of Object.entries(prefs)) {
      if (typeof value == "boolean") {
        Services.prefs.setBoolPref(pref, value);
      } else {
        Services.prefs.setIntPref(pref, value);
      }
    }
    for (const [name, msgHdr] of gHeaders) {
      await checkLikeLibmime(
        msgHdr.folder.getUriForMsg(msgHdr),
        msgHdr,
        `${name} with ${setName} prefs`,
        // libmime matches cid: URLs case-sensitively.
        name == "relatedCaseMismatch"
      );
    }
    for (const pref of Object.keys(prefs)) {
      Services.prefs.clearUserPref(pref);
    }
  }
});

add_task(async function testAttachedMessage() {
  const msgHdr = gHeaders.get("mixed");
  const url = MailServices.messageServiceFromURI(
    msgHdr.folder.getUriForMsg(msgHdr)
  ).getUrlForUri(msgHdr.folder.getUriForMsg(msgHdr)).spec;
  const html = await checkLikeLibmime(
    `${url}&part=1.5&filename=inner.eml&realtype=message/rfc822`,
    null,
    "an attached message"
  );
  Assert.stringContains(
    html,
    "inner body",
    "the attached message should be quoted"
  );
  Assert.ok(
    !html.includes("after"),
    "the message the attached one is in should not be quoted"
  );
});

add_task(async function testImages() {
  Services.prefs.setBoolPref("mail.reply_quote_inline", true);
  for (const [name, part] of [
    ["related", "1.2"],
    ["relatedCaseMismatch", "1.2"],
    ["mixed", "1.3"],
  ]) {
    const msgHdr = gHeaders.get(name);
    const msgURI = msgHdr.folder.getUriForMsg(msgHdr);
    const { html } = await quote(
      "@mozilla.org/messengercompose/jsquoting;1",
      msgURI,
      msgHdr
    );
    const messageURL =
      MailServices.messageServiceFromURI(msgURI).getUrlForUri(msgURI);
    Assert.stringContains(
      html,
      `="${messageURL.spec}&part=${part}&`,
      `the image in ${name} should link to its part of the original message`
    );
  }
  Services.prefs.clearUserPref("mail.reply_quote_inline");
});
