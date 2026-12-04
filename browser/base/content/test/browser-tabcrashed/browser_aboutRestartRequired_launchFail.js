/* Any copyright is dedicated to the Public Domain.
 * https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const kFailLaunchEnv = "MOZ_TEST_FAIL_CONTENT_PROCESS_LAUNCH";
const kLaunchFailedTopic = "test-content-process-launch-failed";
const START_PAGE = "https://example.com/";
const NEW_SITE_PAGE = "https://example.com.test/";
const OTHER_SITE_PAGE = "https://example.org/";

add_setup(async function () {
  await SpecialPowers.pushPrefEnv({
    set: [["dom.ipc.processPrelaunch.enabled", false]],
  });
});

/**
 * Runs aTask while new content processes fail to launch.
 *
 * @param {boolean} aBuildChanged
 *   Whether the installed build should look different from the running one.
 * @param {Function} aTask
 */
async function withFailingLaunches(aBuildChanged, aTask) {
  if (aBuildChanged) {
    setBuildidMismatchEnv();
  }
  Services.env.set(kFailLaunchEnv, "1");
  try {
    await aTask();
  } finally {
    Services.env.set(kFailLaunchEnv, "0");
    if (aBuildChanged) {
      unsetBuildidMismatchEnv();
    }
  }
}

/**
 * Tests that a navigation whose new content process fails to launch shows
 * about:restartrequired when the installed build has changed.
 */
add_task(async function test_launch_failure_after_update_navigation() {
  await BrowserTestUtils.withNewTab(START_PAGE, async browser => {
    let restartRequiredLoaded = BrowserTestUtils.waitForContentEvent(
      browser,
      "AboutRestartRequiredLoad",
      false,
      null,
      true
    );
    await withFailingLaunches(true, async () => {
      BrowserTestUtils.startLoadingURIString(browser, NEW_SITE_PAGE);
      await restartRequiredLoaded;
    });

    Assert.equal(
      TabCrashHandler.queuedCrashedBrowsers,
      0,
      "No crashed browsers should be queued."
    );
    let tab = gBrowser.getTabForBrowser(browser);
    Assert.ok(tab.hasAttribute("crashed"), "The tab is marked as crashed.");
  });
});

/**
 * Tests that a navigation from a parent process page whose new content process
 * fails to launch shows about:restartrequired when the installed build has
 * changed.
 */
add_task(async function test_launch_failure_after_update_from_parent_page() {
  await BrowserTestUtils.withNewTab("about:preferences", async browser => {
    Assert.ok(!browser.isRemoteBrowser, "The browser starts non-remote.");
    let restartRequiredLoaded = BrowserTestUtils.waitForContentEvent(
      browser,
      "AboutRestartRequiredLoad",
      false,
      null,
      true
    );
    await withFailingLaunches(true, async () => {
      BrowserTestUtils.startLoadingURIString(browser, NEW_SITE_PAGE);
      await restartRequiredLoaded;
    });

    let tab = gBrowser.getTabForBrowser(browser);
    Assert.ok(tab.hasAttribute("crashed"), "The tab is marked as crashed.");
  });
});

/**
 * Tests that a new tab whose content process fails to launch while its browser
 * is created shows about:restartrequired when the installed build has changed.
 */
add_task(async function test_launch_failure_after_update_new_tab() {
  let tab;
  await withFailingLaunches(true, async () => {
    tab = BrowserTestUtils.addTab(gBrowser, NEW_SITE_PAGE);
    gBrowser.selectedTab = tab;
    await BrowserTestUtils.waitForContentEvent(
      tab.linkedBrowser,
      "AboutRestartRequiredLoad",
      false,
      null,
      true
    );
  });

  Assert.ok(tab.hasAttribute("crashed"), "The tab is marked as crashed.");
  BrowserTestUtils.removeTab(tab);
});

/**
 * Tests that a background tab whose navigation fails to launch its content
 * process shows about:restartrequired once it is selected.
 */
add_task(async function test_launch_failure_after_update_background() {
  let originalTab = gBrowser.selectedTab;
  let tab = await BrowserTestUtils.openNewForegroundTab(gBrowser, START_PAGE);
  let browser = tab.linkedBrowser;
  await BrowserTestUtils.switchTab(gBrowser, originalTab);

  let mismatch = BrowserTestUtils.waitForEvent(
    browser,
    "oop-browser-buildid-mismatch"
  );
  await withFailingLaunches(true, async () => {
    BrowserTestUtils.startLoadingURIString(browser, NEW_SITE_PAGE);
    await mismatch;
  });

  let restartRequiredLoaded = BrowserTestUtils.waitForContentEvent(
    tab.linkedBrowser,
    "AboutRestartRequiredLoad",
    false,
    null,
    true
  );
  await BrowserTestUtils.switchTab(gBrowser, tab);
  await restartRequiredLoaded;
  Assert.ok(
    tab.linkedBrowser.documentURI.spec.startsWith("about:restartrequired"),
    "The selected tab shows about:restartrequired."
  );
  BrowserTestUtils.removeTab(tab);
});

/**
 * Tests that a failed launch doesn't show about:restartrequired when the
 * installed build is unchanged.
 */
add_task(async function test_launch_failure_without_update() {
  await BrowserTestUtils.withNewTab(START_PAGE, async browser => {
    let observedMismatch = false;
    let listener = () => (observedMismatch = true);
    browser.addEventListener("oop-browser-buildid-mismatch", listener);
    await withFailingLaunches(false, async () => {
      let launchFailed = TestUtils.topicObserved(kLaunchFailedTopic);
      BrowserTestUtils.startLoadingURIString(browser, NEW_SITE_PAGE);
      await launchFailed;
    });

    // The failed launch has been handled once a later navigation to another
    // site loads in its own new process.
    let loaded = BrowserTestUtils.browserLoaded(
      browser,
      false,
      OTHER_SITE_PAGE
    );
    BrowserTestUtils.startLoadingURIString(browser, OTHER_SITE_PAGE);
    await loaded;
    browser.removeEventListener("oop-browser-buildid-mismatch", listener);

    Assert.ok(!observedMismatch, "No restart-required notification was sent.");
    Assert.ok(
      !browser.documentURI.spec.startsWith("about:restartrequired"),
      "The browser isn't showing about:restartrequired."
    );
  });
});
