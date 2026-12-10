package com.example.cpen321application.e2e

import androidx.compose.ui.test.*
import com.example.cpen321application.*
import com.example.cpen321application.integration.BackendAccount
import java.util.UUID
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test

internal class LiveClaimE2eTest : SignedInE2eTest() {
    private val group = "Claims " + UUID.randomUUID().toString().take(8)
    private lateinit var peer: BackendAccount
    private lateinit var split: GroupSplitSession

    override fun setUpFixture() {
        peer = backend.otherDevice()
        val id = backend.createGroup(actor, group)
        backend.join(actor, peer, id)
        split = GroupLiveSplitApi.start(actor.token, id, SplitStartInput("Lunch", actor.id, listOf(
            SplitItemUnit("burger", "Burger", 1200, null), SplitItemUnit("fries", "Fries", 600, null)
        ), taxCents = 180, tipCents = 90), UUID.randomUUID().toString())
    }

    private val claim = hasText("Claim") and hasClickAction()
    private val claims get() = compose.onAllNodes(claim)

    private fun openReceipt() {
        compose.waitUntil(20_000) { compose.activity.hasWindowFocus() }
        ui.openGroup(group)
        ui.waitFor("Claim items · Lunch")
        ui.button("Claim items · Lunch").performClick()
        compose.waitUntil(20_000) { compose.onAllNodes(claim and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
        claims.assertCountEquals(2)
        ui.waitFor("Subtotal CAD 18.00 · Tax CAD 1.80 · Tip CAD 0.90")
        ui.waitFor("${peer.name}: CAD 0.00")
    }

    private fun peerClaimsBurger() = backend.claim(peer, split.id, "burger", split.version)

    private fun verifyPeerClaim() {
        ui.waitFor("Claimed by ${peer.name}")
        ui.waitFor("${peer.name}: CAD 13.80")
    }

    private fun claimFries() {
        compose.onNode(claim).performScrollTo().assertIsEnabled().performClick()
        ui.waitFor("Release")
        ui.waitFor("Claimed by ${session.account.displayName}")
        ui.waitFor("${session.account.displayName}: CAD 6.90")
        val saved = GroupLiveSplitApi.snapshot(peer.token, split.groupId).splitSessions.single()
        assertEquals(mapOf("burger" to peer.id, "fries" to session.account.id), saved.units.associate { it.unitId to it.ownerId })
    }

    @Test fun releasedItemBecomesAvailableLiveAndCanBeClaimedByObserver() {
        openReceipt()
        // Keep Fries assigned so the next Claim button can only belong to Burger.
        peerClaimsBurger()
        verifyPeerClaim()
        claimFries()
        GroupLiveSplitApi.claim(peer.token, split.id, "burger", "unclaim")

        ui.waitFor("${peer.name}: CAD 0.00")
        ui.waitFor("${session.account.displayName}: CAD 6.90")
        compose.onNodeWithText("Claimed by ${peer.name}").assertDoesNotExist()
        compose.onNodeWithText("Unassigned").assertExists()
        compose.onNode(claim).performScrollTo().assertIsEnabled().performClick()

        ui.waitFor("${session.account.displayName}: CAD 20.70")
        val saved = GroupLiveSplitApi.snapshot(peer.token, split.groupId).splitSessions.single()
        assertEquals(session.account.id, saved.units.single { it.unitId == "burger" }.ownerId)
    }

    @Test fun onlyTheClaimantCanReleaseAnItem() {
        openReceipt()
        peerClaimsBurger()
        verifyPeerClaim()
        ui.waitFor("Taken")
        compose.onNodeWithText("Release").assertDoesNotExist()
        val before = GroupLiveSplitApi.snapshot(session.token, split.groupId).splitSessions.single()
        try {
            GroupLiveSplitApi.claim(session.token, split.id, "burger", "unclaim")
            org.junit.Assert.fail("Expected the backend to reject release by a different member")
        } catch (error: ApiException) {
            assertEquals(403, error.status)
        }
        assertEquals(before, GroupLiveSplitApi.snapshot(peer.token, split.groupId).splitSessions.single())

        claimFries()
        ui.button("Release").assertIsEnabled().performClick()
        verifyPeerClaim()
        ui.waitFor("${session.account.displayName}: CAD 0.00")
        compose.onNodeWithText("Release").assertDoesNotExist()
        val saved = GroupLiveSplitApi.snapshot(peer.token, split.groupId).splitSessions.single()
        assertEquals(mapOf("burger" to peer.id, "fries" to null), saved.units.associate { it.unitId to it.ownerId })
    }

    private fun control(action: String) =
        AccountApi.request("PUT", "/test/live-claims/$action", JSONObject(), session.token)

    @Test fun competingClaimShowsWinnerAndAllowsAnotherItem() {
        openReceipt()
        control("arm")
        try {
            // The receipt was seeded in Burger, Fries order. Both claims target Burger.
            claims[0].performScrollTo().performClick()
            compose.waitUntil(5_000) { control("status").getBoolean("pending") }
            peerClaimsBurger()
            control("release")
            compose.waitUntil(5_000) { control("status").getInt("status") == 409 }
            verifyPeerClaim()
            claimFries()
        } finally { control("clear") }
    }

    @Test fun disconnectedReceiptPausesClaimsAndRecoversOnReconnect() {
        openReceipt()
        val outage = control("offline")
        try {
            check(outage.getInt("dropped") > 0) { "No live socket was dropped" }
            ui.waitFor("Connection lost. Claims are paused until it reconnects.")
            claims[0].assertIsNotEnabled()
            claims[1].assertIsNotEnabled()
            peerClaimsBurger()
        } finally { control("online") }
        verifyPeerClaim()
        claimFries()
    }
}
