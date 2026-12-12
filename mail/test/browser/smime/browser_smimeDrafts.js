/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Tests that S/MIME encrypted drafts and templates are stored encrypted, and
 * get decrypted with the appropriate security properties when reopened.
 */

"use strict";

var { get_msg_source, open_compose_new_mail, setup_msg_contents } =
  ChromeUtils.importESModule(
    "resource://testing-common/mail/ComposeHelpers.sys.mjs"
  );
var { be_in_folder, get_about_3pane, right_click_on_row, select_click_row } =
  ChromeUtils.importESModule(
    "resource://testing-common/mail/FolderDisplayHelpers.sys.mjs"
  );
var { OpenPGPTestUtils } = ChromeUtils.importESModule(
  "resource://testing-common/mail/OpenPGPTestUtils.sys.mjs"
);
var { SmimeUtils } = ChromeUtils.importESModule(
  "resource://testing-common/mailnews/SmimeUtils.sys.mjs"
);
var { MailServices } = ChromeUtils.importESModule(
  "resource:///modules/MailServices.sys.mjs"
);

let aliceAcct;
let aliceIdentity;
let draftsFolder;
let templatesFolder;

async function waitForComposeWindow() {
  return BrowserTestUtils.domWindowOpened(null, async win => {
    await BrowserTestUtils.waitForEvent(win, "load");
    return (
      win.document.documentURI ===
      "chrome://messenger/content/messengercompose/messengercompose.xhtml"
    );
  });
}

function clearFolder(folder) {
  return new Promise(resolve => {
    const msgs = [...folder.msgDatabase.enumerateMessages()];
    folder.deleteMessages(
      msgs,
      false,
      true,
      false,
      { onStopCopy: resolve },
      false
    );
  });
}

add_setup(async function () {
  SmimeUtils.ensureNSS();
  SmimeUtils.loadPEMCertificate(
    new FileUtils.File(getTestFilePath("data/TestCA.pem")),
    Ci.nsIX509Cert.CA_CERT
  );
  SmimeUtils.loadCertificateAndKey(
    new FileUtils.File(getTestFilePath("data/Alice.p12")),
    "nss"
  );
  SmimeUtils.loadCertificateAndKey(
    new FileUtils.File(getTestFilePath("data/Bob.p12")),
    "nss"
  );

  const certDB = Cc["@mozilla.org/security/x509certdb;1"].getService(
    Ci.nsIX509CertDB
  );
  const aliceCert = (await certDB.getCerts()).find(
    c => c.commonName == "Alice"
  );
  Assert.ok(aliceCert, "Alice's certificate should be imported");

  aliceAcct = MailServices.accounts.createAccount();
  aliceAcct.incomingServer = MailServices.accounts.createIncomingServer(
    "alice",
    "example.com",
    "pop3"
  );
  aliceIdentity = MailServices.accounts.createIdentity();
  aliceIdentity.email = "alice@example.com";
  aliceAcct.addIdentity(aliceIdentity);

  for (const usage of ["signing", "encryption"]) {
    aliceIdentity.setUnicharAttribute(
      `${usage}_cert_name`,
      aliceCert.displayName
    );
    aliceIdentity.setCharAttribute(`${usage}_cert_dbkey`, aliceCert.dbKey);
  }

  draftsFolder = await aliceIdentity.getOrCreateDraftsFolderAsync();
  templatesFolder = await aliceIdentity.getOrCreateTemplatesFolderAsync();

  registerCleanupFunction(async function () {
    MailServices.accounts.removeAccount(aliceAcct, true);
    await SmimeUtils.removeCertificates(["NSS Test CA (RSA)", "Alice", "Bob"]);
  });
});

/**
 * Create a draft, make sure it's stored as it should, and that the security
 * properties are as they should be after opening it.
 */
add_task(async function testDraftSec() {
  await doTestSecState(true, false);
  await doTestSecState(true, true);
});

/**
 * Create a template, make sure it's stored as it should, and that the
 * security properties are as they should be after opening it.
 */
add_task(async function testTemplSec() {
  await doTestSecState(false, false);
  await doTestSecState(false, true);
});

/**
 * Test drafts and templates again, opened with the JS draft loader.
 */
add_task(async function testDraftLoader() {
  await SpecialPowers.pushPrefEnv({
    set: [["mail.compose.draftloader.enabled", true]],
  });
  for (const isDraft of [true, false]) {
    await doTestSecState(isDraft, false);
    await doTestSecState(isDraft, true);
  }
  await SpecialPowers.popPrefEnv();
});

/**
 * @param {boolean} isDraft - Save as draft if true, template otherwise.
 * @param {boolean} secure - Whether to enable S/MIME encryption.
 */
async function doTestSecState(isDraft, secure) {
  const inbox = aliceAcct.incomingServer.rootFolder.getFolderWithFlags(
    Ci.nsMsgFolderFlags.Inbox
  );
  await be_in_folder(inbox);

  const cwc = await open_compose_new_mail();
  const type = isDraft ? "draft" : "template";
  const theFolder = isDraft ? draftsFolder : templatesFolder;
  const subject = `test S/MIME ${type}; 🤐; secure=${secure}`;
  const body = `This is an S/MIME ${type}; secure=${secure}`;
  await setup_msg_contents(cwc, "bob@example.com", subject, body);
  info(`Testing ${type}; secure=${secure}`);

  Assert.ok(
    !cwc.gSelectedTechnologyIsPGP,
    "S/MIME should be the selected technology"
  );

  if (secure) {
    await OpenPGPTestUtils.toggleMessageEncryption(cwc);
    Assert.ok(cwc.gSendEncrypted, "encryption should be turned on");
  }

  if (isDraft) {
    cwc.SaveAsDraft();
  } else {
    cwc.SaveAsTemplate();
  }
  await TestUtils.waitForCondition(
    () => !cwc.gSaveOperationInProgress && !cwc.gWindowLock,
    "timeout waiting for saving to finish"
  );
  cwc.close();

  await be_in_folder(theFolder);
  const msgHdr = await select_click_row(0, AccessibilityUtils);
  const source = await get_msg_source(msgHdr);
  if (secure) {
    Assert.stringContains(
      source,
      "application/pkcs7-mime",
      `${type} should be stored S/MIME encrypted`
    );
    Assert.ok(
      !source.includes(body),
      `${type} body should not be stored in plain text`
    );
  } else {
    Assert.ok(
      !source.includes("application/pkcs7-mime"),
      `${type} should not be stored encrypted`
    );
    Assert.stringContains(source, body, `${type} body should be stored`);
  }

  const draftWindowPromise = waitForComposeWindow();
  await right_click_on_row(0);
  const about3Pane = get_about_3pane();
  const mailContext = about3Pane.document.getElementById("mailContext");
  mailContext.activateItem(
    about3Pane.document.getElementById(
      isDraft ? "mailContext-editDraftMsg" : "mailContext-newMsgFromTemplate"
    )
  );
  const draftWindow = await draftWindowPromise;

  Assert.equal(
    draftWindow.document.getElementById("msgSubject").value,
    subject,
    "subject should be restored"
  );
  await TestUtils.waitForCondition(
    () =>
      draftWindow.document
        .getElementById("messageEditor")
        .contentDocument.body?.textContent.includes(body),
    "body should be decrypted into the editor"
  );

  if (!secure) {
    // Wait some to make sure it won't (soon) be showing.
    // eslint-disable-next-line mozilla/no-arbitrary-setTimeout
    await new Promise(resolve => setTimeout(resolve, 100));
    Assert.ok(
      !draftWindow.document.getElementById("button-encryption").checked,
      "should not use encryption"
    );
  } else {
    await TestUtils.waitForCondition(
      () => draftWindow.document.getElementById("button-encryption").checked,
      "waited for encryption to get turned on"
    );
  }
  Assert.ok(
    !draftWindow.gSelectedTechnologyIsPGP,
    "S/MIME should still be the selected technology"
  );

  draftWindow.close();
  await clearFolder(theFolder);
}
