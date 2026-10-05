/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

package mozilla.components.feature.syncedtabs.storage

import androidx.annotation.VisibleForTesting
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.launchIn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.onEach
import mozilla.appservices.remotetabs.TabGroup
import mozilla.components.browser.storage.sync.RemoteTabsStorage
import mozilla.components.browser.storage.sync.SyncedDeviceTabs
import mozilla.components.browser.storage.sync.Tab
import mozilla.components.browser.storage.sync.TabEntry
import mozilla.components.concept.sync.Device
import mozilla.components.concept.sync.SyncEngine
import mozilla.components.feature.tabdata.coordinator.TabDataCoordinator
import mozilla.components.feature.tabdata.coordinator.data.TabsSnapshot
import mozilla.components.service.fxa.manager.FxaAccountManager
import mozilla.components.service.fxa.manager.ext.withConstellationIfExists
import mozilla.components.service.fxa.sync.SyncReason

/**
 * A storage that listens to the [TabDataCoordinator] tab snapshots to synchronize the local tabs and tab groups with
 * [RemoteTabsStorage] and then synchronize with [accountManager].
 *
 * @param accountManager Account manager used to retrieve synced tabs.
 * @param tabsStorage Storage layer for tabs to sync.
 * @param tabDataCoordinator Source of the local tabs and tab groups to sync.
 * @param debounceMillis Length to debounce rapid changes for storing and syncing.
 * @param dispatcher [CoroutineDispatcher] the tab snapshots are collected on.
 */
class SyncedTabsStorage(
    private val accountManager: FxaAccountManager,
    private val tabsStorage: RemoteTabsStorage,
    private val tabDataCoordinator: TabDataCoordinator,
    private val debounceMillis: Long = 1000L,
    private val dispatcher: CoroutineDispatcher = Dispatchers.Main,
) : SyncedTabsProvider {
    private var job: Job? = null

    /** Start listening to tab data changes. */
    @OptIn(FlowPreview::class)
    fun start() {
        job =
            tabDataCoordinator.tabsSnapshot
                .filterNotNull()
                .map { snapshot -> snapshot.toLocalSyncState() }
                .distinctUntilChanged()
                .debounce(debounceMillis)
                .onEach { state ->
                    tabsStorage.store(tabs = state.tabs, tabGroups = state.tabGroups)
                    accountManager.syncNow(
                        reason = SyncReason.User,
                        customEngineSubset = listOf(SyncEngine.Tabs),
                        debounce = true,
                    )
                }
                .launchIn(CoroutineScope(dispatcher))
    }

    /** Stop listening to tab data changes. */
    fun stop() {
        job?.cancel()
    }

    /** See [SyncedTabsProvider.getSyncedDeviceTabs]. */
    override suspend fun getSyncedDeviceTabs(): List<SyncedDeviceTabs> {
        val otherDevices = syncClients() ?: return emptyList()
        return tabsStorage
            .getAll()
            .mapNotNull { (client, tabs) ->
                val fxaDevice = otherDevices.find { it.id == client.id }

                fxaDevice?.let { SyncedDeviceTabs(fxaDevice, tabs.sortedByDescending { it.lastUsed }) }
            }
            .sortedByDescending {
                it.tabs.firstOrNull()?.lastUsed
            }
    }

    /** List of synced devices. */
    @VisibleForTesting
    internal fun syncClients(): List<Device>? {
        accountManager.withConstellationIfExists {
            return state()?.otherDevices
        }
        return null
    }

    /** The local tabs and tab groups to store, both read from the same [TabsSnapshot] so they stay consistent. */
    private data class LocalSyncState(
        val tabs: List<Tab>,
        val tabGroups: Map<String, TabGroup>,
    )

    private fun TabsSnapshot.toLocalSyncState(): LocalSyncState {
        // normalTabs holds every non-private tab, inactive ones included.
        val tabs =
            normalTabs
                .filter { !it.loading }
                .map { tab ->
                    Tab(
                        // TO-DO: https://bugzilla.mozilla.org/show_bug.cgi?id=1793192
                        history = listOf(TabEntry(title = tab.title, url = tab.url, iconUrl = null)),
                        active = 0,
                        lastUsed = tab.lastAccess,
                        inactive = tab.inactive,
                        tabGroup = tab.tabGroupId ?: "",
                    )
                }
        // As on desktop, only the tab groups that a synced tab belongs to are sent.
        val referencedTabGroupIds = tabs.mapTo(mutableSetOf()) { it.tabGroup }
        return LocalSyncState(
            tabs = tabs,
            tabGroups =
                tabGroups
                    .filter { it.id in referencedTabGroupIds }
                    .associate { group ->
                        group.id to
                            TabGroup(
                                id = group.id,
                                name = group.title,
                                color = group.theme.lowercase(),
                                collapsed = group.closed,
                            )
                    },
        )
    }
}
