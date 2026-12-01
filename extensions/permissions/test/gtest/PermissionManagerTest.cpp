/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "nsNetUtil.h"
#include "mozilla/BasePrincipal.h"
#include "mozilla/OriginAttributes.h"
#include "mozilla/PermissionManager.h"
#include "mozilla/RefPtr.h"
#include "gtest/gtest.h"
#include "gtest/MozGTestBench.h"

using namespace mozilla;

class PermissionManagerTester : public ::testing::Test {
 protected:
  PermissionManagerTester()
      : mNonExistentType("permissionTypeThatIsGuaranteedToNeverExist"_ns) {}
  void SetUp() override {
    mPermissionManager = PermissionManager::GetInstance();
    nsCOMPtr<nsIURI> uri;
    nsresult rv =
        NS_NewURI(getter_AddRefs(uri),
                  "https://test.origin.with.subdomains.example.com"_ns);
    MOZ_RELEASE_ASSERT(NS_SUCCEEDED(rv));
    mPrincipal =
        mozilla::BasePrincipal::CreateContentPrincipal(uri, OriginAttributes());
  }

  void TearDown() override {
    mPermissionManager = nullptr;
    mPrincipal = nullptr;
  }

  static const unsigned kNumIterations = 100000;

  nsLiteralCString mNonExistentType;
  RefPtr<PermissionManager> mPermissionManager;
  nsCOMPtr<nsIPrincipal> mPrincipal;
};

MOZ_GTEST_BENCH_F(PermissionManagerTester,
                  TestNonExistentPermissionFromPrincipal, [this] {
                    for (unsigned i = 0; i < kNumIterations; ++i) {
                      uint32_t result = 0;
                      (void)mPermissionManager->TestPermissionFromPrincipal(
                          mPrincipal, mNonExistentType, &result);
                    }
                  });

static nsCOMPtr<nsIPrincipal> PrincipalForHost(const nsACString& aHost) {
  nsCOMPtr<nsIURI> uri;
  nsresult rv = NS_NewURI(getter_AddRefs(uri), "https://"_ns + aHost);
  MOZ_RELEASE_ASSERT(NS_SUCCEEDED(rv));
  return BasePrincipal::CreateContentPrincipal(uri, OriginAttributes());
}

TEST(PermissionManager, GetAllKeysForPrincipalLongHost)
{
  // 121 one-letter labels plus ".example.com" is 253 characters.
  nsAutoCString labels;
  for (int i = 0; i < 121; ++i) {
    labels.AppendLiteral("a.");
  }
  nsAutoCString host = labels + "example.com"_ns;
  ASSERT_EQ(host.Length(), 253u);

  nsCOMPtr<nsIPrincipal> principal = PrincipalForHost(host);
  auto pairs = PermissionManager::GetAllKeysForPrincipal(principal);
  ASSERT_EQ(pairs.Length(), 122u);
  EXPECT_TRUE(pairs.LastElement().first.EqualsLiteral("https://example.com"));

  nsCOMPtr<nsIPrincipal> longPrincipal = PrincipalForHost("a"_ns + host);
  auto longPairs = PermissionManager::GetAllKeysForPrincipal(longPrincipal);
  EXPECT_EQ(longPairs.Length(), 1u);
}
