/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Tests how DraftLoader splits messages into a body and attachments, and
 * converts plain text bodies to HTML.
 */

const {
  decomposeMessage,
  insertForwardedHeaders,
  plainTextToHTML,
  removeSpaceStuffing,
} = ChromeUtils.importESModule(
  "moz-src:///comm/mailnews/compose/src/DraftLoader.sys.mjs"
);
const { headerBlock, messageHeaders } = ChromeUtils.importESModule(
  "moz-src:///comm/mailnews/compose/src/MessageParts.sys.mjs"
);

function message(...lines) {
  return lines.join("\r\n");
}

const HEADERS = [
  "From: Alice <alice@example.com>",
  "To: bob@example.com",
  "Subject: test",
  "MIME-Version: 1.0",
];

add_task(function testPlainText() {
  const result = decomposeMessage(
    message(...HEADERS, "Content-Type: text/plain; charset=UTF-8", "", "Hello")
  );
  Assert.equal(result.body.type, "text/plain", "body should be plain text");
  Assert.equal(result.body.data, "Hello", "body data should be the text");
  Assert.equal(result.attachments.length, 0, "should have no attachments");
  Assert.equal(
    result.headers.get("subject"),
    "test",
    "headers should be the message headers"
  );
});

add_task(function testEmptyMessage() {
  Assert.equal(decomposeMessage(""), null, "empty message should give null");
});

add_task(function testAttachment() {
  const result = decomposeMessage(
    message(
      ...HEADERS,
      'Content-Type: multipart/mixed; boundary="B"',
      "",
      "--B",
      "Content-Type: text/plain; charset=UTF-8",
      "",
      "Hello",
      "--B",
      'Content-Type: application/pdf; name="doc.pdf"',
      'Content-Disposition: attachment; filename="doc.pdf"',
      "Content-Transfer-Encoding: base64",
      "",
      "JVBERi0=",
      "--B--"
    )
  );
  Assert.equal(result.body.data, "Hello", "body should be the text part");
  Assert.equal(result.attachments.length, 1, "should have one attachment");
  const [attachment] = result.attachments;
  Assert.equal(attachment.name, "doc.pdf", "attachment should be named");
  Assert.equal(attachment.data, "%PDF-", "attachment should be decoded");
  Assert.stringContains(
    attachment.contentType,
    "application/pdf",
    "attachment should keep its content type"
  );
});

add_task(function testAttachmentAcrossParseChunks() {
  // Messages are parsed in chunks of 256 KiB. Make a boundary start just
  // before the end of the first chunk, and the base64 continue past the second.
  const chunkSize = 256 * 1024;
  const bytes = Array.from({ length: 300000 }, (_, i) =>
    String.fromCharCode((i * 7 + 3) % 256)
  ).join("");
  const head = message(
    ...HEADERS,
    'Content-Type: multipart/mixed; boundary="B"',
    "",
    "--B",
    "Content-Type: text/plain; charset=UTF-8",
    "",
    ""
  );
  const text = "x".repeat(chunkSize - 2 - head.length - "\r\n".length);
  const raw = message(
    head + text,
    "--B",
    'Content-Type: application/octet-stream; name="data.bin"',
    'Content-Disposition: attachment; filename="data.bin"',
    "Content-Transfer-Encoding: base64",
    "",
    btoa(bytes).replace(/.{76}/g, "$&\r\n"),
    "--B--"
  );
  Assert.equal(
    raw.indexOf("\r\n--B\r\n", head.length),
    chunkSize - 4,
    "the boundary should straddle the end of the first chunk"
  );
  const result = decomposeMessage(raw);
  Assert.equal(result.body.data, text, "body should be the whole text part");
  Assert.equal(result.attachments.length, 1, "should have one attachment");
  Assert.equal(
    result.attachments[0].data,
    bytes,
    "attachment should be decoded across chunks"
  );
});

add_task(function testMessageChunks() {
  const raw = message(
    ...HEADERS,
    "Content-Type: text/plain; charset=UTF-8",
    "",
    "Hello",
    "",
    "World"
  );
  const end = raw.indexOf("\r\n\r\n");
  for (const split of [end, end + 1, end + 2, end + 3, end + 4]) {
    const chunks = [raw.slice(0, split), raw.slice(split)];
    Assert.equal(
      headerBlock(chunks),
      raw.slice(0, end),
      `headers should end at the empty line when split at ${split}`
    );
    Assert.equal(
      messageHeaders(chunks).get("subject"),
      "test",
      `headers should be parsed when split at ${split}`
    );
    Assert.equal(
      decomposeMessage(chunks).body.data,
      "Hello\r\n\r\nWorld",
      `body should be whole when split at ${split}`
    );
  }
  Assert.equal(
    headerBlock(["Subject: a\n", "\nbody"]),
    "Subject: a",
    "LF headers should end at the empty line across chunks"
  );
  Assert.equal(
    headerBlock(["Subject: a\r\n", "To: b"]),
    "Subject: a\r\nTo: b",
    "headers without an end should be the whole message"
  );
});

add_task(function testAlternative() {
  const result = decomposeMessage(
    message(
      ...HEADERS,
      'Content-Type: multipart/alternative; boundary="B"',
      "",
      "--B",
      "Content-Type: text/plain",
      "",
      "plain",
      "--B",
      "Content-Type: text/html",
      "",
      "<p>html</p>",
      "--B--"
    )
  );
  Assert.equal(result.body.type, "text/html", "HTML should be picked");
  Assert.equal(result.body.data, "<p>html</p>", "body should be the HTML");
  Assert.equal(result.attachments.length, 0, "should have no attachments");
  Assert.equal(result.appendedBodies.length, 0, "plain part should be gone");
});

add_task(function testAlternativeAttachments() {
  const result = decomposeMessage(
    message(
      ...HEADERS,
      'Content-Type: multipart/alternative; boundary="B"',
      "",
      "--B",
      "Content-Type: text/plain",
      "",
      "plain",
      "--B",
      "Content-Type: text/html",
      "",
      "<p>html</p>",
      "--B",
      'Content-Type: application/pdf; name="report.pdf"',
      "",
      "%PDF-",
      "--B",
      "Content-Type: text/calendar; method=REQUEST",
      "",
      "BEGIN:VCALENDAR",
      "--B--"
    )
  );
  Assert.equal(result.body.type, "text/html", "HTML should be picked");
  Assert.deepEqual(
    result.attachments.map(a => a.type),
    ["application/pdf", "text/calendar"],
    "misplaced attachments and calendar parts should be kept"
  );
});

add_task(function testAlternativePriority() {
  const result = decomposeMessage(
    message(
      ...HEADERS,
      'Content-Type: multipart/alternative; boundary="B"',
      "",
      "--B",
      'Content-Type: application/pdf; name="before.pdf"',
      "",
      "%PDF-",
      "--B",
      "Content-Type: text/html",
      "",
      "<p>html</p>",
      "--B",
      "Content-Type: text/plain",
      "",
      "plain",
      "--B",
      "",
      "no headers",
      "--B--"
    )
  );
  Assert.equal(
    result.body?.data,
    "<p>html</p>",
    "HTML should be preferred over a later plain text part"
  );
  Assert.equal(
    result.attachments.length,
    0,
    "parts before the chosen alternative should be dropped"
  );
});

add_task(function testAlternativeUndisplayable() {
  const result = decomposeMessage(
    message(
      ...HEADERS,
      'Content-Type: multipart/alternative; boundary="B"',
      "",
      "--B",
      "Content-Type: application/octet-stream",
      "",
      "binary",
      "--B--"
    )
  );
  Assert.equal(result.body, null, "nothing should be shown as body");
  Assert.equal(result.attachments.length, 0, "nothing should be attached");
});

add_task(function testRelated() {
  const result = decomposeMessage(
    message(
      ...HEADERS,
      'Content-Type: multipart/related; boundary="B"',
      "",
      "--B",
      "Content-Type: text/html",
      "",
      '<img src="cid:Img1@example.com"><img src=cid:missing@example.com>',
      "--B",
      "Content-Type: image/png",
      "Content-ID: <img1@example.com>",
      "Content-Transfer-Encoding: base64",
      "",
      "iVBORw==",
      "--B",
      'Content-Type: image/png; name="unused.png"',
      "Content-ID: <unused@example.com>",
      "Content-Transfer-Encoding: base64",
      "",
      "iVBORw==",
      "--B--"
    )
  );
  Assert.equal(result.body.type, "text/html", "body should be the HTML");
  Assert.stringContains(
    result.body.data,
    `<img src="data:image/png;base64,${btoa("\x89PNG")}">`,
    "referenced image should be embedded"
  );
  Assert.stringContains(
    result.body.data,
    "src=cid:missing@example.com",
    "unknown reference should be kept"
  );
  Assert.deepEqual(
    result.attachments.map(a => a.name),
    ["unused.png"],
    "unreferenced image should be attached"
  );
});

add_task(function testRelatedAttachments() {
  const result = decomposeMessage(
    message(
      ...HEADERS,
      'Content-Type: multipart/related; boundary="B"',
      "",
      "--B",
      "Content-Type: text/html",
      "",
      '<object data="cid:script"></object><a href="cid:notes">notes</a>',
      '<img src="cid:img">',
      "--B",
      "Content-Type: application/octet-stream",
      'Content-Disposition: attachment; filename="script.sh"',
      "Content-ID: <script>",
      "",
      "echo",
      "--B",
      "Content-Type: text/markdown",
      'Content-Disposition: attachment; filename="notes.md"',
      "Content-ID: <notes>",
      "",
      "# Notes",
      "--B",
      "Content-Type: image/png",
      "Content-ID: <img>",
      "",
      "PNG",
      "--B--"
    ),
    { partURL: part => `part:${part.partNum}` }
  );
  Assert.stringContains(
    result.body.data,
    '<object data="cid:script">',
    "reference to a part which can't be shown inline should be kept"
  );
  Assert.stringContains(
    result.body.data,
    '<a href="part:3">',
    "link to a part should be replaced"
  );
  Assert.stringContains(
    result.body.data,
    '<img src="part:4">',
    "image reference should use the part URL"
  );
  Assert.deepEqual(
    result.attachments.map(a => a.name),
    ["script.sh", "notes.md"],
    "named files should stay attachments"
  );
});

add_task(function testAttachedMessage() {
  const result = decomposeMessage(
    message(
      ...HEADERS,
      'Content-Type: multipart/mixed; boundary="B"',
      "",
      "--B",
      "Content-Type: text/plain",
      "",
      "See attached.",
      "--B",
      "Content-Type: message/rfc822",
      "Content-Disposition: attachment",
      "",
      "From: carol@example.com",
      "Subject: inner",
      "",
      "Inner body",
      "--B--"
    )
  );
  Assert.equal(result.attachments.length, 1, "should have one attachment");
  const [attachment] = result.attachments;
  Assert.equal(attachment.type, "message/rfc822", "should attach the message");
  Assert.stringContains(
    attachment.data,
    "Subject: inner",
    "attached message should be kept whole"
  );
  Assert.stringContains(
    attachment.data,
    "Inner body",
    "attached message body should be kept"
  );
});

add_task(function testAppendedTextParts() {
  const result = decomposeMessage(
    message(
      ...HEADERS,
      'Content-Type: multipart/mixed; boundary="B"',
      "",
      "--B",
      "Content-Type: text/plain",
      "",
      "first",
      "--B",
      'Content-Type: image/jpeg; name="a.jpg"',
      'Content-Disposition: inline; filename="a.jpg"',
      "",
      "JPEG",
      "--B",
      "Content-Type: text/plain",
      "",
      "second",
      "--B--"
    )
  );
  Assert.equal(result.body.data, "first", "body should be the first part");
  Assert.deepEqual(
    result.appendedBodies.map(p => p.data),
    ["second"],
    "later text part should be appended"
  );
  Assert.deepEqual(
    result.attachments.map(a => a.name),
    ["a.jpg"],
    "image should be an attachment"
  );
});

add_task(function testBodyReplacement() {
  const result = decomposeMessage(
    message(
      ...HEADERS,
      'Content-Type: multipart/mixed; boundary="B"',
      "",
      "--B",
      "Content-Type: application/octet-stream",
      "",
      "binary",
      "--B",
      "Content-Type: text/plain",
      "",
      "text",
      "--B--"
    )
  );
  Assert.equal(result.body.data, "text", "text part should become the body");
  Assert.deepEqual(
    result.attachments.map(a => a.type),
    ["application/octet-stream"],
    "unusable body candidate should become an attachment"
  );
});

add_task(function testSigned() {
  const result = decomposeMessage(
    message(
      ...HEADERS,
      'Content-Type: multipart/signed; protocol="application/pkcs7-signature"; boundary="B"',
      "",
      "--B",
      "Content-Type: text/plain",
      "",
      "signed text",
      "--B",
      'Content-Type: application/pkcs7-signature; name="smime.p7s"',
      'Content-Disposition: attachment; filename="smime.p7s"',
      "",
      "SIG",
      "--B--"
    )
  );
  Assert.equal(result.body.data, "signed text", "body should be the content");
  Assert.equal(result.attachments.length, 0, "signature should be dropped");
});

add_task(function testVCard() {
  const raw = message(
    ...HEADERS,
    'Content-Type: multipart/mixed; boundary="B"',
    "",
    "--B",
    "Content-Type: text/plain",
    "",
    "text",
    "--B",
    'Content-Type: text/vcard; name="alice.vcf"',
    'Content-Disposition: attachment; filename="alice.vcf"',
    "",
    "BEGIN:VCARD",
    "--B--"
  );
  Assert.equal(
    decomposeMessage(raw).attachments.length,
    1,
    "vCard should be attached by default"
  );
  Assert.equal(
    decomposeMessage(raw, { skipVCard: true }).attachments.length,
    0,
    "vCard should be skipped when requested"
  );
});

add_task(function testPlainTextToHTML() {
  Assert.equal(
    plainTextToHTML("Hi\n> quoted\n>> deeper\nback\n"),
    'Hi<br><blockquote type="cite"><pre wrap class="moz-quote-pre">quoted<br>' +
      '<blockquote type="cite"><pre wrap class="moz-quote-pre">deeper<br>' +
      "</pre></blockquote></pre></blockquote>back<br>",
    "quotes should become nested blockquotes"
  );
  Assert.equal(
    plainTextToHTML("This is \r\nflowed.\r\n-- \r\nSig <b>\r\n"),
    'This is flowed.<br><pre class="moz-signature">-- <br>Sig &lt;b&gt;<br></pre>',
    "flowed lines should be joined and the signature kept preformatted"
  );
  Assert.equal(
    plainTextToHTML(`a & "b" 'c'`),
    "a &amp; &quot;b&quot; &#39;c&#39;",
    "text should be escaped"
  );
});

add_task(function testRemoveSpaceStuffing() {
  Assert.equal(
    removeSpaceStuffing("NoSpace\r\n  OneSpace\r\n   TwoSpaces\r\n From x"),
    "NoSpace\r\n OneSpace\r\n  TwoSpaces\r\nFrom x",
    "one leading space should be removed from each line"
  );
});

const FORWARDED = message(
  "From: =?UTF-8?B?w4VzYQ==?= <asa@example.com>",
  'To: "Bob, B" <bob@example.com>',
  "Bcc: secret@example.com",
  "Subject: =?UTF-8?Q?Hall=C3=A5?=",
  "Date: Tue, 1 Dec 2026 10:00:00 +0100",
  "X-Custom: <custom>",
  "",
  "body"
);

function forwardDelimiter() {
  return Services.prefs.getComplexValue(
    "mailnews.forward_header_originalmessage",
    Ci.nsIPrefLocalizedString
  ).data;
}

add_task(function testForwardedHeadersPlainText() {
  const nl = Services.appinfo.OS == "WINNT" ? "\r\n" : "\n";
  Assert.equal(
    insertForwardedHeaders("Hello", FORWARDED, {
      html: false,
      mode: Ci.nsMimeHeaderDisplayTypes.NormalHeaders,
    }),
    [
      "",
      "",
      forwardDelimiter(),
      "Subject: Hallå",
      "Date: Tue, 1 Dec 2026 10:00:00 +0100",
      "From: Åsa <asa@example.com>",
      "To: Bob, B <bob@example.com>",
      "",
      "Hello",
    ].join(nl),
    "normal headers should be decoded and put before the body"
  );
});

add_task(function testForwardedHeadersHTML() {
  const result = insertForwardedHeaders(
    "<html><body>Hi</body></html>",
    FORWARDED,
    { html: true, mode: Ci.nsMimeHeaderDisplayTypes.MicroHeaders }
  );
  Assert.ok(
    result.startsWith(`<HTML><BODY><BR><BR>${forwardDelimiter()}<TABLE`),
    "HTML headers should start a new HTML document"
  );
  Assert.stringContains(
    result,
    "<TH VALIGN=BASELINE ALIGN=RIGHT NOWRAP>From: </TH>" +
      "<TD>Åsa &lt;asa@example.com&gt;</TD>",
    "header values should be escaped"
  );
  Assert.ok(
    !result.includes("Date: "),
    "micro headers should not include the date"
  );
  Assert.ok(
    result.endsWith("<BR><BR><body>Hi</body></html>"),
    "the body should follow without its html tag"
  );
});

add_task(function testForwardedHeadersAll() {
  const result = insertForwardedHeaders("", FORWARDED, {
    html: false,
    mode: Ci.nsMimeHeaderDisplayTypes.AllHeaders,
  });
  Assert.stringContains(
    result,
    "X-Custom: <custom>",
    "all headers should include other headers"
  );
  Assert.stringContains(
    result,
    "To: Bob, B <bob@example.com>",
    "address headers should be shown without quoting"
  );
  Assert.ok(!result.includes("secret"), "Bcc should never be included");
});
