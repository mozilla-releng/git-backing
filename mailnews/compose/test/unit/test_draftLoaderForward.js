/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Tests forwarding inline with DraftLoader.
 */

const { MockRegistrar } = ChromeUtils.importESModule(
  "resource://testing-common/MockRegistrar.sys.mjs"
);
const { parseTree } = ChromeUtils.importESModule(
  "moz-src:///comm/mailnews/compose/src/MessageParts.sys.mjs"
);

let server;
let identity;

/** A message service whose messages are empty. */
const emptyMessageService = {
  QueryInterface: ChromeUtils.generateQI(["nsIMsgMessageService"]),
  getUrlForUri() {
    return Services.io.newURI("http://localhost/empty");
  },
  streamMessage(uri, listener) {
    listener.onStartRequest(null);
    listener.onStopRequest(null, Cr.NS_OK);
  },
};

add_setup(function () {
  localAccountUtils.loadLocalMailAccount();
  server = setupServerDaemon();
  server.start();
  registerCleanupFunction(() => server.stop());

  identity = getSmtpIdentity(
    "from@tinderbox.invalid",
    getBasicSmtpServer(server.port)
  );
  localAccountUtils.msgAccount.addIdentity(identity);
});

add_task(async function testForwardEmptyMessage() {
  const cid = MockRegistrar.register(
    "@mozilla.org/messenger/messageservice;1?type=empty-message",
    emptyMessageService
  );
  registerCleanupFunction(() => MockRegistrar.unregister(cid));

  const inbox = localAccountUtils.inboxFolder;
  inbox
    .QueryInterface(Ci.nsIMsgLocalMailFolder)
    .addMessage("From: a@b.invalid\r\nSubject: test\r\n\r\nbody\r\n");
  const msgHdr = mailTestUtils.firstMsgHdr(inbox);
  const loader = Cc[
    "@mozilla.org/messengercompose/draftloader;1"
  ].createInstance(Ci.nsIMsgDraftLoader);

  await Assert.rejects(
    loader.sendForwardInline(
      "empty-message:1",
      identity,
      msgHdr,
      "to@local.invalid"
    ),
    /no message to forward/,
    "forwarding an empty message should fail"
  );
  Assert.ok(!server._daemon.post, "nothing should have been sent");
  Assert.ok(
    !(msgHdr.flags & Ci.nsMsgMessageFlags.Forwarded),
    "the message should not be marked as forwarded"
  );
});

add_task(async function testForwardLargeAttachment() {
  // Larger than the 256 KiB chunks attachments are written in.
  const bytes = String.fromCharCode(...Array(256).keys()).repeat(2400);
  const inbox = localAccountUtils.inboxFolder;
  inbox
    .QueryInterface(Ci.nsIMsgLocalMailFolder)
    .addMessage(
      [
        "From: a@b.invalid",
        "Subject: large",
        'Content-Type: multipart/mixed; boundary="B"',
        "",
        "--B",
        "",
        "body",
        "--B",
        "Content-Type: application/octet-stream",
        "Content-Transfer-Encoding: base64",
        "",
        btoa(bytes),
        "--B--",
        "",
      ].join("\r\n")
    );
  const msgHdr = [...inbox.messages].find(hdr => hdr.subject == "large");
  const loader = Cc[
    "@mozilla.org/messengercompose/draftloader;1"
  ].createInstance(Ci.nsIMsgDraftLoader);

  await loader.sendForwardInline(
    inbox.getUriForMsg(msgHdr),
    identity,
    msgHdr,
    "to@local.invalid"
  );
  Assert.equal(
    parseTree(server._daemon.post).children[1]?.body,
    bytes,
    "the attachment should be forwarded whole"
  );
});
