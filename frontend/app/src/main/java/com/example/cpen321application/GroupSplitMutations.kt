package com.example.cpen321application

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.util.UUID

internal class GroupSplitMutations(
    private val session: Session,
    private val coordinator: GroupSplitCoordinator,
    private val form: GroupSplitForm,
) {
    private val state get() = coordinator.state

    suspend fun claim(split: GroupSplitSession, unit: SplitItemUnit, action: String) {
        if (!state.canInteract) return
        val message = if (action == "claim") "Item claimed." else "Item released."
        execute(
            send = { GroupLiveSplitApi.claim(session.token, split.id, unit.unitId, action) },
            accepted = { state.merge(it, select = true); state.notice = message },
        )
    }

    suspend fun finalize(split: GroupSplitSession) {
        if (!state.canInteract) return
        execute(
            send = { GroupLiveSplitApi.finalize(session.token, split.id) },
            accepted = { state.merge(it, select = true); state.notice = "Split finalized and added to group expenses." },
        )
    }

    suspend fun start() {
        if (!state.canInteract || !form.valid(state.summary?.members.orEmpty())) return
        val units = form.expandedUnits.map { it.copy(unitId = UUID.randomUUID().toString()) }
        val payload = SplitStartInput(form.description.trim(), form.payer, units, form.taxCents ?: 0, form.tipCents ?: 0)
        val requestId = UUID.randomUUID().toString()
        execute(
            send = { GroupLiveSplitApi.start(session.token, state.groupId, payload, requestId) },
            accepted = {
                state.merge(it, select = true)
                form.startingAnother = false
                state.notice = "Split session started. Members can claim or release item units."
            },
        )
    }

    private suspend fun execute(send: () -> GroupSplitSession, accepted: (GroupSplitSession) -> Unit) {
        state.working = true
        state.error = null
        state.notice = null
        try {
            handleRequestFailures({ failure ->
                if (failure is ApiException && failure.status in 400..499 && failure.status != 401) {
                    state.notice = failure.message
                } else {
                    coordinator.failed(failure)
                }
            }) {
                accepted(withContext(Dispatchers.IO) { send() })
            }
            handleRequestFailures(coordinator::failed) { coordinator.refreshSnapshot() }
        } finally { state.working = false }
    }
}
