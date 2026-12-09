package com.example.cpen321application.e2e

import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.test.platform.app.InstrumentationRegistry
import com.example.cpen321application.*
import com.example.cpen321application.integration.BackendAccount
import com.example.cpen321application.integration.FullStackBackend
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.ExternalResource
import org.junit.rules.RuleChain
import java.util.UUID

internal class EditGroupExpenseE2eTest {
    private val compose = createAndroidComposeRule<MainActivity>()
    private val ui = FullStackUi(compose)
    private val backend = FullStackBackend()
    private val storage get() = SessionStorage(InstrumentationRegistry.getInstrumentation().targetContext)
    private val group = "Dinner " + UUID.randomUUID().toString().take(8)
    private lateinit var groupId: String
    private lateinit var actor: BackendAccount
    private lateinit var peer: BackendAccount
    private lateinit var session: Session
    private var previous: Session? = null

    private val fixture = object : ExternalResource() {
        override fun before() {
            FullStackBackend.assumeEnabled()
            check(BuildConfig.API_BASE_URL.trimEnd('/') == "http://10.0.2.2:3000")
            actor = backend.register()
            peer = backend.otherDevice()
            session = AccountApi.login(actor.name, actor.password)
            previous = storage.load()
            storage.save(session)
        }

        override fun after() {
            previous?.let(storage::save) ?: storage.clear()
            try { AccountApi.logout(session.token) } finally { backend.close() }
        }
    }
    @get:Rule val rules: RuleChain = RuleChain.outerRule(fixture).around(compose)

    private fun createGroup(owner: BackendAccount, member: BackendAccount) {
        groupId = backend.createGroup(owner, group)
        backend.join(owner, member, groupId)
    }

    private fun seedBill(creator: BackendAccount) {
        val shares = listOf(BillShare(actor.id, 1500), BillShare(peer.id, 1500))
        GroupExpenseApi.addBill(creator.token, groupId,
            BillSubmission("Dinner bill", actor.id, "equal", shares, BillAmounts(3000)), UUID.randomUUID().toString())
    }

    private fun bill() = GroupExpenseApi.summary(session.token, groupId).expenses.single()

    private fun openBill(description: String) {
        ui.openGroup(group)
        ui.waitFor(description)
        ui.button("View split").assertIsDisplayed()
    }

    private fun edit() {
        ui.button("Edit expense").performClick()
        ui.waitFor("Edit expense · $group")
    }

    private fun field(label: String) = compose.onNode(hasText(label) and hasSetTextAction()).performScrollTo()

    private fun saved(description: String) {
        // Wait for the IME and its inset animation before scrolling the submit button into view.
        compose.runOnIdle {
            val window = compose.activity.window
            WindowInsetsControllerCompat(window, window.decorView).hide(WindowInsetsCompat.Type.ime())
        }
        compose.waitUntil(10_000) {
            compose.runOnIdle {
                ViewCompat.getRootWindowInsets(compose.activity.window.decorView)?.isVisible(WindowInsetsCompat.Type.ime()) != true
            }
        }
        compose.waitForIdle()
        ui.button("Save changes").assertIsDisplayed().assertIsEnabled().performClick()
        ui.waitFor("+ Add a bill")
        ui.waitFor(description)
    }

    @Test fun creatorCanSaveUnchangedThenChangeTheAmount() {
        createGroup(peer, actor)
        seedBill(actor)
        val original = bill()
        openBill(original.description)
        edit()
        saved(original.description)
        assertEquals(original, bill())
        edit()
        field("Final total (CAD)").performTextReplacement("36.00")
        saved(original.description)
        val updated = bill()
        assertEquals(original.id, updated.id)
        assertEquals(original.revision + 1, updated.revision)
        assertEquals(3600L, updated.amountCents)
        assertEquals(mapOf(actor.id to 1800L, peer.id to 1800L), updated.shares.associate { it.userId to it.amountCents })
    }

    @Test fun ownerCanEditButCannotOverwriteCreatorsNewerRevision() {
        createGroup(actor, peer)
        seedBill(peer)
        val original = bill()
        openBill(original.description)
        edit()
        field("Description").performTextReplacement("Owner edit")
        saved("Owner edit")
        val baseline = bill()
        assertEquals(original.copy(description = "Owner edit", revision = original.revision + 1), baseline)
        edit()
        field("Description").performTextReplacement("Stale owner draft")
        GroupExpenseApi.updateDescription(peer.token, groupId, baseline.id, "Creator update", baseline.revision)
        ui.button("Save changes").performClick()
        ui.waitFor("This expense has changed since you opened it. Go back and refresh the group before editing again.")
        assertEquals(baseline.copy(description = "Creator update", revision = baseline.revision + 1), bill())
    }

    private fun assertReadOnly(original: GroupBill, status: Int) {
        openBill(original.description)
        assertFalse(original.canEdit)
        compose.onNodeWithText("Edit expense").assertDoesNotExist()
        try {
            GroupExpenseApi.updateDescription(session.token, groupId, original.id, "Attempted edit", original.revision)
            fail("Expected HTTP $status")
        } catch (error: ApiException) { assertEquals(status, error.status) }
        assertEquals(original, bill())
    }

    @Test fun ordinaryMemberCannotEditAnotherMembersBill() {
        createGroup(peer, actor)
        val creator = backend.otherDevice()
        backend.join(peer, creator, groupId)
        seedBill(creator)
        assertReadOnly(bill(), 403)
    }

    @Test fun formerParticipantsArePreservedUntilReallocationToCurrentMembers() {
        createGroup(actor, peer)
        seedBill(actor)
        GroupManagementApi.leave(peer.token, groupId)
        val original = bill()
        assertTrue(original.shares.any { it.userId == peer.id })
        openBill(original.description)
        edit()
        field("Description").performTextReplacement("Historical dinner")
        saved("Historical dinner")
        val preserved = bill()
        assertEquals(original.copy(description = "Historical dinner", revision = original.revision + 1), preserved)
        edit()
        ui.button("Edit split").performClick()
        field("Final total (CAD)").performTextReplacement("40.00")
        ui.waitFor("A selected member has left. Review the split before saving.")
        ui.button("Save changes").assertIsNotEnabled()
        assertEquals(preserved, bill())
        ui.button("Remove former participants from draft").performClick()
        saved("Historical dinner")
        val updated = bill()
        assertEquals(original.id, updated.id)
        assertEquals(preserved.revision + 1, updated.revision)
        assertEquals(4000L, updated.amountCents)
        assertEquals(listOf(BillShare(actor.id, 4000)), updated.shares)
    }

    @Test fun finalizedDutchBillCannotBeEditedEvenByOwner() {
        createGroup(actor, peer)
        val start = SplitStartInput("Dutch meal", actor.id, listOf(SplitItemUnit("meal", "Meal", 2400, null)))
        val split = GroupLiveSplitApi.start(session.token, groupId, start, UUID.randomUUID().toString())
        GroupLiveSplitApi.claim(peer.token, split.id, "meal", "claim")
        val finalized = GroupLiveSplitApi.finalize(session.token, split.id)
        val posted = bill()
        assertEquals("finalized", finalized.status)
        assertEquals(finalized.finalizedExpenseId, posted.id)
        assertReadOnly(posted, 409)
    }
}
