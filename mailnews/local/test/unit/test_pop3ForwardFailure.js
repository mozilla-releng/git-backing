/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Tests that an incoming forward filter action which fails to send is written
 * to the filter log against the forwarding filter.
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
const { SmtpDaemon, SMTP_RFC2821_handler } = ChromeUtils.importESModule(
  "resource://testing-common/mailnews/Smtpd.sys.mjs"
);

class RejectingHandler extends SMTP_RFC2821_handler {
  RCPT() {
    return "550 5.1.1 Mailbox unavailable";
  }
}

add_task(async function testForwardFailure() {
  Services.prefs.setIntPref("mail.forward_message_mode", 0);
  AlertTestUtils.register({ alert() {}, alertPS() {} });
  registerCleanupFunction(() => {
    AlertTestUtils.cleanup();
    Services.prefs.clearUserPref("mail.forward_message_mode");
  });

  const [daemon, pop3Server] = setupServerDaemon();
  pop3Server.start();
  registerCleanupFunction(() => pop3Server.stop());
  const incomingServer = createPop3ServerAndLocalFolders(pop3Server.port);

  const smtpServer = new nsMailServer(
    smtpDaemon => new RejectingHandler(smtpDaemon),
    new SmtpDaemon()
  );
  smtpServer.start();
  registerCleanupFunction(() => smtpServer.stop());
  const identity = MailServices.accounts.createIdentity();
  identity.email = "from@tinderbox.invalid";
  identity.smtpServerKey = localAccountUtils.create_outgoing_server(
    "smtp",
    "user",
    "password",
    { port: smtpServer.port }
  ).key;
  MailServices.accounts
    .findAccountForServer(incomingServer)
    .addIdentity(identity);

  const filterList = incomingServer.getFilterList();
  filterList.clearLog();
  filterList.loggingEnabled = true;
  registerCleanupFunction(() => {
    filterList.loggingEnabled = false;
  });
  const filter = filterList.createFilter("Forward incoming");
  filter.enabled = true;
  filter.filterType = Ci.nsMsgFilterType.InboxRule;
  const term = filter.createTerm();
  term.matchAll = true;
  filter.appendTerm(term);
  const action = filter.createAction();
  action.type = Ci.nsMsgFilterAction.Forward;
  action.strValue = "to@local.invalid";
  filter.appendAction(action);
  filterList.insertFilterAt(0, filter);

  daemon.setMessages([
    {
      fileData:
        "From: sender@example.invalid\r\n" +
        "To: recipient@example.invalid\r\n" +
        "Subject: Incoming forward failure\r\n" +
        "Message-ID: <pop3-forward@example.invalid>\r\n" +
        "\r\nForwarded body.\r\n",
    },
  ]);
  const listener = new PromiseTestUtils.PromiseUrlListener();
  const inbox = localAccountUtils.inboxFolder;
  MailServices.pop3.GetNewMail(false, listener, inbox, incomingServer);
  await listener.promise;

  /**
   * Reads the filter log, flushing it first.
   *
   * @returns {Promise<string[]>} The failures in the log.
   */
  async function readFailures() {
    filterList.loggingEnabled = false;
    const log = await IOUtils.readUTF8(
      Services.io.newURI(filterList.logURL).QueryInterface(Ci.nsIFileURL).file
        .path
    );
    filterList.loggingEnabled = true;
    return [
      ...new DOMParser()
        .parseFromString(log, "text/html")
        .querySelectorAll("p"),
    ]
      .map(entry => entry.textContent)
      .filter(entry => entry.includes("Error forwarding message"));
  }

  let failures;
  await TestUtils.waitForCondition(
    async () => (failures = await readFailures()).length,
    "waiting for the failed forward to be logged"
  );
  Assert.equal(failures.length, 1, "the failure should be logged once");
  Assert.ok(
    failures[0].includes(filter.filterName),
    "the failure should name the forwarding filter"
  );
  Assert.ok(
    failures[0].includes("Incoming forward failure"),
    "the failure should name the message"
  );
});
