/* Any copyright is dedicated to the Public Domain.
   http://creativecommons.org/publicdomain/zero/1.0/ */

// Permissions on parent domains only apply to hosts that necko would resolve,
// i.e. hosts of at most 253 characters (bug 1979735).

const TYPE = "test/subdomains-long-host";

function principal(origin) {
  return Services.scriptSecurityManager.createContentPrincipalFromOrigin(
    origin
  );
}

// Returns a host of exactly aLength characters ending in ".example.com".
function hostOfLength(aLength) {
  let suffix = ".example.com";
  let prefixLength = aLength - suffix.length;
  let labels = [];
  let length = -1;
  while (length + 2 <= prefixLength) {
    labels.push("a");
    length += 2;
  }
  labels[0] += "a".repeat(prefixLength - length);
  let host = labels.join(".") + suffix;
  Assert.equal(host.length, aLength);
  return host;
}

function testInherits(aParent, aHost, aExpected) {
  let pm = Services.perms;
  pm.addFromPrincipal(principal(aParent), TYPE, pm.ALLOW_ACTION);
  Assert.equal(
    pm.testPermissionFromPrincipal(principal(`https://${aHost}`), TYPE),
    aExpected ? pm.ALLOW_ACTION : pm.UNKNOWN_ACTION,
    `${aHost.length} character host should ${aExpected ? "" : "not "}inherit from ${aParent}`
  );
  pm.removeAll();
}

add_setup(function () {
  do_get_profile();
});

add_task(function test_dns_length_boundary() {
  testInherits("https://example.com", hostOfLength(253), true);
  testInherits("https://example.com", hostOfLength(254), false);
});

add_task(function test_very_long_host() {
  let host = "a.".repeat(5000) + "example.com";
  let pm = Services.perms;

  testInherits("https://example.com", host, false);

  pm.addFromPrincipal(principal(`https://${host}`), TYPE, pm.ALLOW_ACTION);
  Assert.equal(
    pm.testPermissionFromPrincipal(principal(`https://${host}`), TYPE),
    pm.ALLOW_ACTION,
    "Exact match still works for very long hosts"
  );
  pm.removeAll();
});
