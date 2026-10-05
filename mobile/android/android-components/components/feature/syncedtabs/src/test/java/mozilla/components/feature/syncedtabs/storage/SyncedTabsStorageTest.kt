/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

package mozilla.components.feature.syncedtabs.storage

import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runTest
import mozilla.appservices.remotetabs.TabGroup
import mozilla.components.browser.storage.sync.RemoteTabsStorage
import mozilla.components.browser.storage.sync.SyncClient
import mozilla.components.browser.storage.sync.SyncedDeviceTabs
import mozilla.components.browser.storage.sync.Tab
import mozilla.components.browser.storage.sync.TabEntry
import mozilla.components.concept.sync.ConstellationState
import mozilla.components.concept.sync.Device
import mozilla.components.concept.sync.DeviceConstellation
import mozilla.components.concept.sync.DeviceType
import mozilla.components.concept.sync.OAuthAccount
import mozilla.components.concept.sync.SyncEngine
import mozilla.components.feature.tabdata.coordinator.data.Tab as CoordinatorTab
import mozilla.components.feature.tabdata.coordinator.data.TabGroup as CoordinatorTabGroup
import mozilla.components.feature.tabdata.coordinator.data.TabsSnapshot
import mozilla.components.feature.tabdata.coordinator.fakes.FakeTabDataCoordinator
import mozilla.components.service.fxa.manager.FxaAccountManager
import mozilla.components.service.fxa.sync.SyncReason
import mozilla.components.support.test.mock
import mozilla.components.support.test.whenever
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test
import org.mockito.Mockito.doReturn
import org.mockito.Mockito.spy
import org.mockito.Mockito.times
import org.mockito.Mockito.verify
import org.mockito.Mockito.verifyNoInteractions
import org.mockito.Mockito.verifyNoMoreInteractions

class SyncedTabsStorageTest {
    private lateinit var tabsStorage: RemoteTabsStorage
    private lateinit var accountManager: FxaAccountManager
    private lateinit var tabDataCoordinator: FakeTabDataCoordinator
    private var startedFeature: SyncedTabsStorage? = null
    private val testDispatcher = StandardTestDispatcher()

    @Before
    fun setup() {
        tabsStorage = mock()
        accountManager = mock()
        tabDataCoordinator = FakeTabDataCoordinator()
    }

    @After
    fun teardown() {
        startedFeature?.stop()
    }

    @Test
    fun `GIVEN the coordinator has not emitted a snapshot WHEN started THEN nothing is stored or synced`() =
        runTest(testDispatcher) {
            startFeature()

            verifyNoInteractions(tabsStorage)
            verifyNoInteractions(accountManager)
        }

    @Test
    fun `WHEN a snapshot is emitted THEN its normal tabs are stored and a tabs sync is requested`() =
        runTest(testDispatcher) {
            emitSnapshot(
                TabsSnapshot(
                    normalTabs =
                        listOf(
                            coordinatorTab(id = "1", lastAccess = 123L),
                            coordinatorTab(id = "2", lastAccess = 124L),
                        ),
                    privateTabs = listOf(coordinatorTab(id = "private", lastAccess = 125L, private = true)),
                )
            )
            startFeature()

            // The private tab is absent.
            verifyStored(syncTab(id = "1", lastUsed = 123L), syncTab(id = "2", lastUsed = 124L))
            verify(accountManager).syncNow(SyncReason.User, true, listOf(SyncEngine.Tabs))
        }

    @Test
    fun `WHEN a tab is inactive THEN it is stored once and marked as inactive`() =
        runTest(testDispatcher) {
            val inactiveTab = coordinatorTab(id = "2", lastAccess = 124L, inactive = true)
            // The coordinator lists inactive tabs both in normalTabs and in inactiveTabs.
            emitSnapshot(
                TabsSnapshot(
                    normalTabs = listOf(coordinatorTab(id = "1", lastAccess = 123L), inactiveTab),
                    inactiveTabs = listOf(inactiveTab),
                )
            )
            startFeature()

            verifyStored(syncTab(id = "1", lastUsed = 123L), syncTab(id = "2", lastUsed = 124L, inactive = true))
        }

    @Test
    fun `WHEN a tab is loading THEN it is not stored until it finishes loading`() =
        runTest(testDispatcher) {
            val snapshot =
                TabsSnapshot(
                    normalTabs =
                        listOf(
                            coordinatorTab(id = "1", lastAccess = 123L),
                            coordinatorTab(id = "2", lastAccess = 124L, loading = true),
                        )
                )
            emitSnapshot(snapshot)
            startFeature()

            verifyStored(syncTab(id = "1", lastUsed = 123L))

            emitSnapshot(snapshot.copy(normalTabs = snapshot.normalTabs.map { it.copy(loading = false) }))

            verifyStored(syncTab(id = "1", lastUsed = 123L), syncTab(id = "2", lastUsed = 124L))
        }

    @Test
    fun `WHEN tabs belong to tab groups THEN the tab group IDs and the tab groups are stored`() =
        runTest(testDispatcher) {
            emitSnapshot(
                TabsSnapshot(
                    normalTabs =
                        listOf(
                            coordinatorTab(id = "1", lastAccess = 123L, tabGroupId = "groupA"),
                            coordinatorTab(id = "2", lastAccess = 124L),
                            coordinatorTab(id = "3", lastAccess = 125L, tabGroupId = "groupB"),
                        ),
                    tabGroups =
                        listOf(
                            coordinatorTabGroup(id = "groupA", title = "Work", theme = "BLUE"),
                            coordinatorTabGroup(id = "groupB", title = "Trip", theme = "Green", closed = true),
                        ),
                )
            )
            startFeature()

            verifyStored(
                syncTab(id = "1", lastUsed = 123L, tabGroup = "groupA"),
                // An ungrouped tab is stored with an empty tab group ID.
                syncTab(id = "2", lastUsed = 124L),
                syncTab(id = "3", lastUsed = 125L, tabGroup = "groupB"),
                tabGroups =
                    mapOf(
                        "groupA" to TabGroup(id = "groupA", name = "Work", color = "blue", collapsed = false),
                        "groupB" to TabGroup(id = "groupB", name = "Trip", color = "green", collapsed = true),
                    ),
            )
        }

    @Test
    fun `WHEN a tab group has no synced tabs THEN it is not stored until one of its tabs is synced`() =
        runTest(testDispatcher) {
            val snapshot =
                TabsSnapshot(
                    normalTabs =
                        listOf(
                            coordinatorTab(id = "1", lastAccess = 123L, tabGroupId = "groupA"),
                            coordinatorTab(id = "2", lastAccess = 124L, tabGroupId = "loadingGroup", loading = true),
                        ),
                    tabGroups =
                        listOf(
                            coordinatorTabGroup(id = "groupA", title = "Work", theme = "BLUE"),
                            coordinatorTabGroup(id = "loadingGroup", title = "Trip", theme = "Green"),
                            coordinatorTabGroup(id = "emptyGroup", title = "Errands", theme = "Red"),
                        ),
                )
            emitSnapshot(snapshot)
            startFeature()

            val workGroup = "groupA" to TabGroup(id = "groupA", name = "Work", color = "blue", collapsed = false)
            verifyStored(syncTab(id = "1", lastUsed = 123L, tabGroup = "groupA"), tabGroups = mapOf(workGroup))

            emitSnapshot(snapshot.copy(normalTabs = snapshot.normalTabs.map { it.copy(loading = false) }))

            verifyStored(
                syncTab(id = "1", lastUsed = 123L, tabGroup = "groupA"),
                syncTab(id = "2", lastUsed = 124L, tabGroup = "loadingGroup"),
                tabGroups =
                    mapOf(
                        workGroup,
                        "loadingGroup" to
                            TabGroup(id = "loadingGroup", name = "Trip", color = "green", collapsed = false),
                    ),
            )
        }

    @Test
    fun `WHEN only a tab group changes THEN the tabs and tab groups are stored again`() =
        runTest(testDispatcher) {
            val snapshot =
                TabsSnapshot(
                    normalTabs = listOf(coordinatorTab(id = "1", lastAccess = 123L, tabGroupId = "groupA")),
                    tabGroups = listOf(coordinatorTabGroup(id = "groupA", title = "Work", theme = "BLUE")),
                )
            emitSnapshot(snapshot)
            startFeature()

            emitSnapshot(
                snapshot.copy(tabGroups = snapshot.tabGroups.map { it.copy(title = "Errands", closed = true) })
            )

            val storedTab = syncTab(id = "1", lastUsed = 123L, tabGroup = "groupA")
            verifyStored(
                storedTab,
                tabGroups =
                    mapOf("groupA" to TabGroup(id = "groupA", name = "Work", color = "blue", collapsed = false)),
            )
            verifyStored(
                storedTab,
                tabGroups =
                    mapOf("groupA" to TabGroup(id = "groupA", name = "Errands", color = "blue", collapsed = true)),
            )
            verify(accountManager, times(2)).syncNow(SyncReason.User, true, listOf(SyncEngine.Tabs))
        }

    @Test
    fun `WHEN a tab's last access changes THEN the tabs are stored again`() =
        runTest(testDispatcher) {
            val snapshot =
                TabsSnapshot(
                    normalTabs =
                        listOf(
                            coordinatorTab(id = "1", lastAccess = 123L),
                            coordinatorTab(id = "2", lastAccess = 124L),
                        )
                )
            emitSnapshot(snapshot)
            startFeature()

            emitSnapshot(
                snapshot.copy(
                    normalTabs = snapshot.normalTabs.map { if (it.id == "1") it.copy(lastAccess = 300L) else it }
                )
            )

            verifyStored(syncTab(id = "1", lastUsed = 123L), syncTab(id = "2", lastUsed = 124L))
            verifyStored(syncTab(id = "1", lastUsed = 300L), syncTab(id = "2", lastUsed = 124L))
        }

    @Test
    fun `WHEN a snapshot changes only in data that is not synced THEN the tabs are not stored again`() =
        runTest(testDispatcher) {
            val snapshot = TabsSnapshot(normalTabs = listOf(coordinatorTab(id = "1", lastAccess = 123L)))
            emitSnapshot(snapshot)
            startFeature()

            emitSnapshot(
                snapshot.copy(
                    normalTabs = snapshot.normalTabs.map { it.copy(isMediaActive = true) },
                    selectedTab = snapshot.normalTabs.first(),
                )
            )

            verifyStored(syncTab(id = "1", lastUsed = 123L))
            verifyNoMoreInteractions(tabsStorage)
        }

    @Test
    fun `WHEN stopped THEN snapshot changes are no longer stored`() =
        runTest(testDispatcher) {
            val snapshot = TabsSnapshot(normalTabs = listOf(coordinatorTab(id = "1", lastAccess = 123L)))
            emitSnapshot(snapshot)
            val feature = startFeature()

            verifyStored(syncTab(id = "1", lastUsed = 123L))

            feature.stop()
            emitSnapshot(snapshot.copy(normalTabs = snapshot.normalTabs.map { it.copy(lastAccess = 300L) }))

            verifyNoMoreInteractions(tabsStorage)
        }

    @Test
    fun `getSyncedTabs matches tabs with FxA devices`() =
        runTest(testDispatcher) {
            val feature = spy(createFeature())
            val device1 =
                Device(
                    id = "client1",
                    displayName = "Foo Client",
                    deviceType = DeviceType.DESKTOP,
                    isCurrentDevice = false,
                    lastAccessTime = null,
                    capabilities = listOf(),
                    subscriptionExpired = false,
                    subscription = null,
                )
            val device2 =
                Device(
                    id = "client2",
                    displayName = "Bar Client",
                    deviceType = DeviceType.MOBILE,
                    isCurrentDevice = false,
                    lastAccessTime = null,
                    capabilities = listOf(),
                    subscriptionExpired = false,
                    subscription = null,
                )
            doReturn(listOf(device1, device2)).`when`(feature).syncClients()
            val tabsClient1 = listOf(Tab(listOf(TabEntry("Foo", "https://foo.bar", null)), 0, 0, true))
            val tabsClient2 = listOf(Tab(listOf(TabEntry("Foo", "https://foo.bar", null)), 0, 0, true))
            whenever(tabsStorage.getAll())
                .thenReturn(
                    mapOf(
                        SyncClient("client1") to tabsClient1,
                        SyncClient("client2") to tabsClient2,
                        SyncClient("client-unknown") to
                            listOf(Tab(listOf(TabEntry("Foo", "https://foo.bar", null)), 0, 0, true)),
                    )
                )

            val result = feature.getSyncedDeviceTabs()
            assertEquals(device1, result[0].device)
            assertEquals(device2, result[1].device)
            assertEquals(tabsClient1, result[0].tabs)
            assertEquals(tabsClient2, result[1].tabs)
        }

    @Test
    fun `getSyncedTabs returns empty list if syncClients() is null`() =
        runTest(testDispatcher) {
            val feature = spy(createFeature())
            doReturn(null).`when`(feature).syncClients()
            assertEquals(emptyList<SyncedDeviceTabs>(), feature.getSyncedDeviceTabs())
        }

    @Test
    fun `syncClients returns clients if the account is set and constellation state is set too`() {
        val feature = spy(createFeature())
        val account: OAuthAccount = mock()
        val constellation: DeviceConstellation = mock()
        val state: ConstellationState = mock()
        whenever(accountManager.authenticatedAccount()).thenReturn(account)
        whenever(account.deviceConstellation()).thenReturn(constellation)
        whenever(constellation.state()).thenReturn(state)
        val otherDevices =
            listOf(
                Device(
                    id = "client2",
                    displayName = "Bar Client",
                    deviceType = DeviceType.MOBILE,
                    isCurrentDevice = false,
                    lastAccessTime = null,
                    capabilities = listOf(),
                    subscriptionExpired = false,
                    subscription = null,
                )
            )
        whenever(state.otherDevices).thenReturn(otherDevices)
        assertEquals(otherDevices, feature.syncClients())
    }

    @Test
    fun `syncClients returns null if the account is set but constellation state is null`() {
        val feature = spy(createFeature())
        val account: OAuthAccount = mock()
        val constellation: DeviceConstellation = mock()
        whenever(accountManager.authenticatedAccount()).thenReturn(account)
        whenever(account.deviceConstellation()).thenReturn(constellation)
        whenever(constellation.state()).thenReturn(null)
        assertEquals(null, feature.syncClients())
    }

    @Test
    fun `syncClients returns null if the account is null`() {
        val feature = spy(createFeature())
        whenever(accountManager.authenticatedAccount()).thenReturn(null)
        assertEquals(null, feature.syncClients())
    }

    private fun createFeature() =
        SyncedTabsStorage(
            accountManager = accountManager,
            tabsStorage = tabsStorage,
            tabDataCoordinator = tabDataCoordinator,
            debounceMillis = 0,
            dispatcher = testDispatcher,
        )

    /** Starts a feature, which is stopped after the test, and lets it collect the current snapshot. */
    private fun startFeature(): SyncedTabsStorage =
        createFeature().also {
            startedFeature = it
            it.start()
            testDispatcher.scheduler.advanceUntilIdle()
        }

    private fun emitSnapshot(snapshot: TabsSnapshot) {
        tabDataCoordinator.tabsSnapshot.value = snapshot
        testDispatcher.scheduler.advanceUntilIdle()
    }

    private suspend fun verifyStored(vararg tabs: Tab, tabGroups: Map<String, TabGroup> = emptyMap()) {
        verify(tabsStorage).store(tabs = tabs.toList(), tabGroups = tabGroups)
    }

    private fun coordinatorTab(
        id: String,
        lastAccess: Long,
        private: Boolean = false,
        inactive: Boolean = false,
        loading: Boolean = false,
        tabGroupId: String? = null,
    ) =
        CoordinatorTab(
            id = id,
            url = "https://www.mozilla.org/$id",
            title = "Tab $id",
            private = private,
            inactive = inactive,
            lastAccess = lastAccess,
            tabGroupId = tabGroupId,
            loading = loading,
        )

    private fun coordinatorTabGroup(id: String, title: String, theme: String, closed: Boolean = false) =
        CoordinatorTabGroup(
            id = id,
            title = title,
            theme = theme,
            closed = closed,
            lastModified = 0L,
            tabIds = emptyList(),
        )

    private fun syncTab(id: String, lastUsed: Long, inactive: Boolean = false, tabGroup: String = "") =
        Tab(
            history = listOf(TabEntry(title = "Tab $id", url = "https://www.mozilla.org/$id", iconUrl = null)),
            active = 0,
            lastUsed = lastUsed,
            inactive = inactive,
            tabGroup = tabGroup,
        )
}
