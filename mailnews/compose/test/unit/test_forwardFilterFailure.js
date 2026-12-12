/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Tests that a forward filter action which fails to send is written to the
 * filter log, and that only sent messages are marked as forwarded.
 */

const { PromiseTestUtils } = ChromeUtils.importESModule(
  "resource://testing-common/mailnews/PromiseTestUtils.sys.mjs"
);
const { TestUtils } = ChromeUtils.importESModule(
  "resource://testing-common/TestUtils.sys.mjs"
);
const { AlertTestUtils } = ChromeUtils.importESModule(
  "resource://testing-common/mailnews/AlertTestUtils.sys.mjs"
);

class RejectingHandler extends SMTP_RFC2821_handler {
  RCPT() {
    return "550 5.1.1 Mailbox unavailable";
  }
}

let gInbox;
let gFilterList;
let gIdentity;
let gMessageIndex = 0;

add_setup(function () {
  AlertTestUtils.register({ alert() {}, alertPS() {} });
  localAccountUtils.loadLocalMailAccount();
  gInbox = localAccountUtils.inboxFolder.QueryInterface(
    Ci.nsIMsgLocalMailFolder
  );
  gIdentity = getSmtpIdentity("from@tinderbox.invalid", getBasicSmtpServer());
  localAccountUtils.msgAccount.addIdentity(gIdentity);
  gFilterList = MailServices.filters.getTempFilterList(gInbox);
  gInbox.setFilterList(gFilterList);

  const filter = gFilterList.createFilter("Forward everything");
  filter.enabled = true;
  filter.filterType = Ci.nsMsgFilterType.Manual;
  const term = filter.createTerm();
  term.matchAll = true;
  filter.appendTerm(term);
  const action = filter.createAction();
  action.type = Ci.nsMsgFilterAction.Forward;
  action.strValue = "to@local.invalid";
  filter.appendAction(action);
  gFilterList.insertFilterAt(0, filter);

  registerCleanupFunction(() => {
    gFilterList.loggingEnabled = false;
    AlertTestUtils.cleanup();
    Services.prefs.clearUserPref("mail.forward_message_mode");
    Services.prefs.clearUserPref("mail.compose.draftloader.enabled");
  });
});

/**
 * Reads the filter log, flushing it first.
 *
 * @returns {Promise<string[]>} The text of the log entries.
 */
async function readFilterLog() {
  gFilterList.loggingEnabled = false;
  const log = await IOUtils.readUTF8(
    Services.io.newURI(gFilterList.logURL).QueryInterface(Ci.nsIFileURL).file
      .path
  );
  gFilterList.loggingEnabled = true;
  return [
    ...new DOMParser().parseFromString(log, "text/html").querySelectorAll("p"),
  ].map(entry => entry.textContent);
}

/**
 * Forwards a new message with the filter.
 *
 * @param {integer} mode - The mail.forward_message_mode to forward with.
 * @param {boolean} reject - Whether the SMTP server rejects the recipient.
 * @returns {Promise<nsIMsgDBHdr>} The header of the forwarded message.
 */
async function forwardWithFilter(mode, reject) {
  Services.prefs.setIntPref("mail.forward_message_mode", mode);
  const server = setupServerDaemon(daemon =>
    reject ? new RejectingHandler(daemon) : new SMTP_RFC2821_handler(daemon)
  );
  server.start();
  gIdentity.smtpServerKey = getBasicSmtpServer(server.port).key;

  const messageId = `forward-${++gMessageIndex}@local.invalid`;
  gInbox.addMessage(
    "From: a@b.invalid\r\n" +
      "To: c@d.invalid\r\n" +
      `Subject: Forward me ${gMessageIndex}\r\n` +
      `Message-ID: <${messageId}>\r\n` +
      "\r\nForwarded body.\r\n"
  );
  const msgHdr = [...gInbox.messages].find(hdr => hdr.messageId == messageId);

  gFilterList.clearLog();
  gFilterList.loggingEnabled = true;
  const listener = new PromiseTestUtils.PromiseMsgOperationListener();
  MailServices.filters.applyFilters(
    Ci.nsMsgFilterType.Manual,
    [msgHdr],
    [],
    gInbox,
    false,
    listener
  );
  await listener.promise;

  if (reject) {
    await TestUtils.waitForCondition(
      async () =>
        (await readFilterLog()).some(entry =>
          entry.includes("Error forwarding message")
        ),
      "waiting for the failed forward to be logged"
    );
  } else {
    await TestUtils.waitForCondition(
      () => msgHdr.flags & Ci.nsMsgMessageFlags.Forwarded,
      "waiting for the message to be marked as forwarded"
    );
    Assert.ok(server._daemon.post, "the forward should have been sent");
  }

  server.stop();
  return msgHdr;
}

/**
 * Checks the filter log and message flags after a forward that failed.
 *
 * @param {nsIMsgDBHdr} msgHdr - The header of the forwarded message.
 */
async function checkFailure(msgHdr) {
  const failures = (await readFilterLog()).filter(entry =>
    entry.includes("Error forwarding message")
  );
  Assert.equal(failures.length, 1, "the failure should be logged once");
  Assert.ok(
    failures[0].includes("Forward everything"),
    "the failure should name the filter"
  );
  Assert.ok(
    failures[0].includes(msgHdr.subject),
    "the failure should name the message"
  );
  Assert.ok(
    !(msgHdr.flags & Ci.nsMsgMessageFlags.Forwarded),
    "the message should not be marked as forwarded"
  );
}

add_task(async function testForwardAsAttachment() {
  await forwardWithFilter(0, false);
  Assert.ok(
    !(await readFilterLog()).some(entry =>
      entry.includes("Error forwarding message")
    ),
    "no failure should be logged"
  );
  await checkFailure(await forwardWithFilter(0, true));
});

add_task(async function testForwardInline() {
  Services.prefs.setBoolPref("mail.compose.draftloader.enabled", true);
  await forwardWithFilter(2, false);
  Assert.ok(
    !(await readFilterLog()).some(entry =>
      entry.includes("Error forwarding message")
    ),
    "no failure should be logged"
  );
  await checkFailure(await forwardWithFilter(2, true));
});
