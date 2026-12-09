package com.example.cpen321application

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import java.io.IOException

private const val SPLIT_POLL_INTERVAL_MS = 3_000L
private const val SPLIT_LIVE_AUDIT_TICKS = 5

internal class GroupSplitCoordinator(
    private val session: Session,
    val state: GroupSplitState,
    private val form: GroupSplitForm,
    private val onSessionExpired: () -> Unit,
) {
    private var membershipRefreshRequested = false

    suspend fun receiveMembershipChange() {
        membershipRefreshRequested = true
        recoverLiveState()
    }

    suspend fun refreshSnapshot() {
        val loadedSummary = withContext(Dispatchers.IO) { GroupExpenseApi.summary(session.token, state.groupId) }
        state.summary = loadedSummary
        if (form.payer.isBlank() || loadedSummary.members.none { it.id == form.payer }) {
            form.payer = loadedSummary.group.ownerId.ifBlank { loadedSummary.members.firstOrNull()?.id.orEmpty() }
        }
        val snapshot = withContext(Dispatchers.IO) { GroupLiveSplitApi.snapshot(session.token, state.groupId) }
        state.install(snapshot)
    }

    fun failed(error: Exception) {
        state.stale = true
        if (error is ApiException && error.status in setOf(403, 404)) state.discardGroup()
        if (error is ApiException && error.status == 401) onSessionExpired()
        else state.error = "Can't refresh right now. The last server snapshot is shown; actions are paused."
    }

    suspend fun recoverLiveState() {
        if (state.recoveringLive) return
        state.recoveringLive = true
        state.stale = true
        try {
            do {
                membershipRefreshRequested = false
                handleRequestFailures(::failed) {
                    recoverCanonicalState()
                    state.stale = false
                    state.error = null
                }
            } while (membershipRefreshRequested)
        } finally { state.recoveringLive = false }
    }

    private suspend fun recoverCanonicalState() {
        for (attempt in 1..3) {
            refreshSnapshot()
            if (state.drainEvents()) return
        }
        throw IOException("A live update gap still needs recovery.")
    }

    suspend fun refresh() {
        state.refreshing = true
        try {
            if (state.liveReady) {
                handleRequestFailures(::failed) { refreshSnapshot(); state.error = null }
            } else {
                recoverLiveState()
            }
        } finally { state.refreshing = false }
    }

    suspend fun receive(update: GroupSplitSession) {
        if (state.recoveringLive) state.buffer(update)
        else if (!state.installUpdate(update)) {
            state.buffer(update)
            recoverLiveState()
        }
    }

    suspend fun loadAndPoll() {
        state.loading = true
        try { recoverLiveState() } finally { state.loading = false }
        var connectedPollTicks = 0
        while (true) {
            delay(SPLIT_POLL_INTERVAL_MS)
            if (state.recoveringLive || state.working) continue
            if (state.liveReady) {
                connectedPollTicks++
                if (connectedPollTicks < SPLIT_LIVE_AUDIT_TICKS) continue
            }
            connectedPollTicks = 0
            refresh()
        }
    }
}
