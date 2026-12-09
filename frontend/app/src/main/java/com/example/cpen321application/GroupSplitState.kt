package com.example.cpen321application

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue

/** Main-thread state transitions shared by REST snapshots and committed live events. */
internal class GroupSplitState(val groupId: String) {
    var summary by mutableStateOf<GroupExpenseSummary?>(null)
    var snapshot by mutableStateOf<GroupSplitSnapshot?>(null)
    var activeSplit by mutableStateOf<GroupSplitSession?>(null)
    var loading by mutableStateOf(true)
    var refreshing by mutableStateOf(false)
    var stale by mutableStateOf(true)
    var error by mutableStateOf<String?>(null)
    var notice by mutableStateOf<String?>(null)
    var working by mutableStateOf(false)
    var unavailable by mutableStateOf(false)
    var liveConnected by mutableStateOf(false)
    var wasConnected by mutableStateOf(false)
    var recoveringLive by mutableStateOf(false)
    val bufferedLive = GroupSplitEventBuffer(groupId)
    val liveReady: Boolean get() = liveConnected && !recoveringLive && !stale
    val canInteract: Boolean get() = liveReady && !working

    fun isOwner(userId: String): Boolean = summary?.group?.ownerId == userId ||
        summary?.members?.any { it.id == userId && it.role == "owner" } == true

    fun discardGroup() {
        unavailable = true
        summary = null
        snapshot = null
        activeSplit = null
        bufferedLive.clear()
    }

    fun merge(incoming: GroupSplitSession, select: Boolean = false) {
        if (incoming.groupId != groupId) return
        val latest = newestSplitSession(knownSession(incoming.id), incoming)
        snapshot = snapshot.including(groupId, latest)
        if (select || activeSplit?.id == latest.id || activeSplit == null) activeSplit = latest
    }

    fun install(incoming: GroupSplitSnapshot) {
        if (incoming.groupId != groupId) return
        val merged = incoming.reconcileWith(snapshot)
        snapshot = merged
        val current = activeSplit
        activeSplit = merged.splitSessions.firstOrNull { it.id == current?.id }
            ?: merged.splitSessions.firstOrNull { it.status == "open" }
            ?: current
    }

    fun disconnect() {
        liveConnected = false
        stale = true
    }
}

internal fun GroupSplitState.knownSession(id: String): GroupSplitSession? = listOfNotNull(
    snapshot?.splitSessions?.firstOrNull { it.id == id }, activeSplit?.takeIf { it.id == id },
).maxByOrNull { it.sequence }

internal fun newestSplitSession(known: GroupSplitSession?, incoming: GroupSplitSession): GroupSplitSession =
    if (known != null && !shouldReplaceSplitState(known.sequence, known.status, incoming.sequence, incoming.status)) {
        known
    } else incoming

internal fun GroupSplitSnapshot?.including(groupId: String, latest: GroupSplitSession): GroupSplitSnapshot {
    val sessions = this?.splitSessions.orEmpty()
    val merged = if (sessions.none { it.id == latest.id }) {
        listOf(latest) + sessions
    } else {
        sessions.map { if (it.id == latest.id) latest else it }
    }
    return GroupSplitSnapshot(groupId, merged)
}

internal fun GroupSplitSnapshot.reconcileWith(previous: GroupSplitSnapshot?): GroupSplitSnapshot {
    val known = previous?.splitSessions.orEmpty().associateBy { it.id }
    val merged = splitSessions.map { newestSplitSession(known[it.id], it) }
    val incomingIds = splitSessions.mapTo(mutableSetOf()) { it.id }
    return copy(splitSessions = merged + known.values.filterNot { it.id in incomingIds })
}
