package com.example.cpen321application.e2e

import androidx.compose.ui.test.*
import com.example.cpen321application.*
import com.example.cpen321application.integration.BackendAccount
import org.junit.Assert.*
import org.junit.Test
import java.util.UUID

internal class LeaveExpenseGroupE2eTest : SignedInE2eTest() {
    private val name = "Trip " + UUID.randomUUID().toString().take(8)
    private lateinit var id: String
    private lateinit var peer: BackendAccount
    private lateinit var observer: BackendAccount

    override fun setUpFixture() {
        peer = backend.otherDevice()
        observer = backend.otherDevice()
    }

    private fun createTrip(owner: BackendAccount, member: BackendAccount): GroupBill {
        id = backend.createGroup(owner, name)
        backend.join(owner, member, id)
        backend.join(owner, observer, id)
        val accounts = listOf(owner, member, observer)
        val shares = accounts.map { BillShare(it.id, 1000) }
        GroupExpenseApi.addBill(owner.token, id,
            BillSubmission("Train tickets", owner.id, "equal", shares, BillAmounts(3000)), UUID.randomUUID().toString())
        for (account in accounts) assertEquals(id, backend.groupNamed(account, name))
        val bill = GroupExpenseApi.summary(owner.token, id).expenses.single()
        assertEquals(1000L, bill.shares.single { it.userId == member.id }.amountCents)
        return bill
    }

    private fun openSettings() {
        ui.openGroup(name)
        ui.waitFor("Train tickets")
        compose.onNodeWithContentDescription("Group settings").performScrollTo().performClick()
        ui.waitFor("Members (3)")
    }

    private fun confirm(label: String) =
        compose.onNode(hasAnyAncestor(isDialog()) and hasClickAction() and hasText(label)).performClick()

    private fun expectStatus(status: Int, action: () -> Unit) {
        try { action(); fail("Expected HTTP $status") }
        catch (error: ApiException) { assertEquals(status, error.status) }
    }

    private fun assertNoAccess(token: String) {
        assertFalse(GroupExpenseApi.groups(token).any { it.id == id })
        expectStatus(404) { GroupExpenseApi.summary(token, id) }
    }

    private fun backOnList(notice: String) {
        ui.waitFor(notice)
        ui.waitFor("Join group")
        compose.waitUntil(20_000) { compose.onAllNodesWithText(name).fetchSemanticsNodes().isEmpty() }
    }

    @Test fun memberLeavesAndRemainingAccountsKeepTheOriginalShares() {
        val original = createTrip(peer, actor)
        openSettings()
        compose.onNodeWithText("Delete group").assertDoesNotExist()
        expectStatus(403) { GroupManagementApi.delete(session.token, id) }
        ui.button("Leave group").performClick()
        ui.waitFor("Leave $name?")
        confirm("Confirm leave")
        backOnList("You left the group.")
        assertNoAccess(session.token)
        for (remaining in listOf(peer, observer)) {
            val summary = GroupExpenseApi.summary(remaining.token, id)
            assertEquals(setOf(peer.id, observer.id), summary.members.map { it.id }.toSet())
            val bill = summary.expenses.single()
            assertEquals(original.id, bill.id)
            assertEquals(original.shares, bill.shares)
            assertEquals(original.amountCents, bill.amountCents)
            assertEquals(1000L, summary.memberShares.single { it.userId == actor.id }.amountCents)
        }
    }

    @Test fun remainingMemberSeesDepartedMembersShareOnSavedBill() {
        createTrip(peer, actor)
        assertFalse(GroupManagementApi.leave(observer.token, id))
        ui.openGroup(name)
        ui.waitFor("$name")
        ui.waitFor("Former members (saved expenses)")
        ui.waitFor("Train tickets")
        ui.button("View split").performClick()
        compose.onNodeWithText("Former member: CAD 10.00").performScrollTo().assertIsDisplayed()
        val bill = GroupExpenseApi.summary(session.token, id).expenses.single()
        assertEquals(1000L, bill.shares.single { it.userId == observer.id }.amountCents)
    }

    @Test fun ownerLeavingDeletesGroupForEveryAccount() {
        val original = createTrip(actor, peer)
        val link = GroupManagementApi.invite(session.token, id)
        val token = requireNotNull(invitationTokenFromLink(link.link))
        assertEquals(id, GroupManagementApi.preview(peer.token, token).group.id)
        openSettings()
        ui.button("Delete group").performClick()
        ui.waitFor("Delete group?")
        confirm("No")
        assertEquals(original.id, GroupExpenseApi.summary(peer.token, id).expenses.single().id)
        ui.button("Delete group").performClick()
        ui.waitFor("Delete group?")
        confirm("Yes")
        backOnList("Group deleted for all members.")
        for (account in listOf(actor, peer, observer)) assertNoAccess(account.token)
        expectStatus(404) { GroupManagementApi.preview(peer.token, token) }
        expectStatus(404) { GroupManagementApi.accept(peer.token, token) }
    }

    private fun inviteToken(issuer: BackendAccount): String =
        requireNotNull(invitationTokenFromLink(GroupManagementApi.invite(issuer.token, id).link))

    @Test fun ownerRemovesMemberRevokingAccessAndInvitesButKeepingShares() {
        val original = createTrip(actor, peer)
        val visitor = backend.otherDevice()
        val memberInvite = inviteToken(peer)
        val ownerInvite = inviteToken(actor)
        assertEquals(id, GroupManagementApi.preview(visitor.token, memberInvite).group.id)
        openSettings()
        compose.onNodeWithTag("remove-member-${peer.id}").performScrollTo().performClick()
        confirm("Remove member")
        ui.waitFor("Members (2)")
        compose.onNodeWithTag("remove-member-${peer.id}").assertDoesNotExist()
        assertNoAccess(peer.token)
        expectStatus(404) { GroupManagementApi.preview(visitor.token, memberInvite) }
        expectStatus(404) { GroupManagementApi.accept(visitor.token, memberInvite) }
        assertNoAccess(visitor.token)
        assertEquals(id, GroupManagementApi.preview(visitor.token, ownerInvite).group.id)
        val summary = GroupExpenseApi.summary(observer.token, id)
        assertEquals(setOf(actor.id, observer.id), summary.members.map { it.id }.toSet())
        val saved = summary.expenses.single()
        assertEquals(original.id, saved.id)
        assertEquals(original.amountCents, saved.amountCents)
        assertEquals(original.shares, saved.shares)
        assertEquals(1000L, summary.memberShares.single { it.userId == peer.id }.amountCents)
        compose.onNodeWithContentDescription("Back to group expenses").performScrollTo().performClick()
        ui.waitFor("Former members (saved expenses)")
        ui.button("View split").performClick()
        compose.onNodeWithText("Former member: CAD 10.00").performScrollTo().assertIsDisplayed()
    }

    @Test fun ordinaryMemberCannotRemoveAnotherMember() {
        val original = createTrip(peer, actor)
        openSettings()
        compose.onNodeWithTag("remove-member-${observer.id}").assertDoesNotExist()
        expectStatus(403) { GroupManagementApi.removeMember(session.token, id, observer.id) }
        val summary = GroupExpenseApi.summary(observer.token, id)
        assertEquals(setOf(peer.id, actor.id, observer.id), summary.members.map { it.id }.toSet())
        assertEquals(original.id, summary.expenses.single().id)
    }
}
