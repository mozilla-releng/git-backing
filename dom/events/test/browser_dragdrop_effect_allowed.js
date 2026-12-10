/* Any copyright is dedicated to the Public Domain.
   http://creativecommons.org/publicdomain/zero/1.0/ */

// Test that the effectAllowed set by the source page at dragstart is seen by
// the drop target in another process, and that it makes dropEffect follow it.

"use strict";

const { MockRegistrar } = ChromeUtils.importESModule(
  "resource://testing-common/MockRegistrar.sys.mjs"
);

const kTestPath = "/browser/dom/events/test/";
const kOuterURL =
  "https://example.org" + kTestPath + "file_dragdrop_effect_allowed_outer.html";
const kCrossSiteInnerURL =
  "https://example.com" + kTestPath + "file_dragdrop_effect_allowed_inner.html";

let gDragController;

add_setup(async function () {
  await SpecialPowers.pushPrefEnv({
    set: [["dom.events.dataTransfer.protected.enabled", true]],
  });

  const oldDragService = Cc["@mozilla.org/widget/dragservice;1"].getService(
    Ci.nsIDragService
  );
  gDragController = oldDragService.getMockDragController();
  const cid = MockRegistrar.register(
    "@mozilla.org/widget/dragservice;1",
    gDragController.mockDragService
  );
  ok(cid, "MockDragService was registered");
  // If the mock failed then don't continue or else we could trigger native
  // DND behavior.
  if (!cid) {
    SimpleTest.finish();
  }
  gDragController.mockDragService.neverAllowSessionIsSynthesizedForTests = true;
  registerCleanupFunction(() => MockRegistrar.unregister(cid));
});

async function dragIntoIframe(aInnerURL, aLabel) {
  const tab = await BrowserTestUtils.openNewForegroundTab({
    gBrowser,
    url: kOuterURL,
  });
  const topBC = tab.linkedBrowser.browsingContext;

  await SpecialPowers.spawn(topBC, [aInnerURL], async url => {
    const iframe = content.document.getElementById("iframe");
    const loaded = new Promise(resolve => {
      iframe.addEventListener("load", resolve, { once: true });
    });
    iframe.src = url;
    await loaded;
    const ds = SpecialPowers.Cc["@mozilla.org/widget/dragservice;1"].getService(
      SpecialPowers.Ci.nsIDragService
    );
    ds.neverAllowSessionIsSynthesizedForTests = true;
  });
  const frameBC = topBC.children[0];
  await SpecialPowers.spawn(frameBC, [], () => {
    const ds = SpecialPowers.Cc["@mozilla.org/widget/dragservice;1"].getService(
      SpecialPowers.Ci.nsIDragService
    );
    ds.neverAllowSessionIsSynthesizedForTests = true;
  });

  await EventUtils.synthesizeMockDragAndDrop({
    dragController: gDragController,
    srcElement: "dropSource",
    targetElement: "dropTarget",
    sourceBrowsingCxt: topBC,
    targetBrowsingCxt: frameBC,
    contextLabel: aLabel,
    info,
    record,
  });

  const seen = await SpecialPowers.spawn(frameBC, [], () =>
    JSON.parse(JSON.stringify(content.wrappedJSObject.seenEffects))
  );
  await BrowserTestUtils.removeTab(tab);
  return seen;
}

function checkEffects(aSeen, aLabel) {
  for (const type of ["dragover", "drop"]) {
    const events = aSeen.filter(e => e.type == type);
    ok(events.length, `${aLabel}: the target received ${type}`);
    for (const event of events) {
      is(
        event.effectAllowed,
        "copy",
        `${aLabel}: effectAllowed in ${type} is the one set at dragstart`
      );
      is(
        event.dropEffect,
        "copy",
        `${aLabel}: dropEffect in ${type} is allowed by effectAllowed`
      );
    }
  }
}

add_task(async function test_effectAllowed_cross_site_iframe() {
  const label = "top->cross-site iframe";
  checkEffects(await dragIntoIframe(kCrossSiteInnerURL, label), label);
});
