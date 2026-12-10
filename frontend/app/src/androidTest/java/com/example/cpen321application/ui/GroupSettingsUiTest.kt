package com.example.cpen321application.ui

import com.example.cpen321application.*
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test

class GroupSettingsUiTest {
    @get:Rule val compose = createComposeRule()
    private val members = listOf(GroupMember("owner", "Owner", "owner"), GroupMember("member", "Member"))
    private val group = ExpenseGroup("group", "Roommates", "CAD", ownerId = "owner", memberCount = 2)
    private val summary = GroupExpenseSummary(group, members, 1000, 1,
        listOf(BillShare("owner", 500), BillShare("member", 500)), emptyList())

    @Test fun settingsIconOpensRosterAndBackReturnsToExpenses() {
        val session = testSession("owner", "Owner", "owner@example.com", "unused-settings-ui-token")
        val reader = fakeGroupExpenseReader({ listOf(group) }, { _, _ -> this@GroupSettingsUiTest.summary })
        compose.setContent { TestPage {
            GroupExpensesScreen(session, GroupScreenCallbacks({}, {}), GroupScreenEntry(group.id), GroupScreenServices(reader, liveConnection = { _, _, _ -> }))
        } }
        compose.waitUntil(10_000) { compose.onAllNodesWithContentDescription("Group settings").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithContentDescription("Group settings").performClick()
        compose.onNodeWithText("Group settings").assertExists()
        compose.onNodeWithText("Members (2)").assertExists()
        compose.onNodeWithTag("leave-group").performScrollTo().assertIsDisplayed()
        compose.onNodeWithContentDescription("Back to group expenses").performScrollTo().performClick()
        compose.onNodeWithText("Total group spending").assertExists()
        compose.onNodeWithTag("leave-group").assertDoesNotExist()
    }

    @Test fun ownerMustConfirmRemovalAndCannotRemoveThemselves() {
        var removed: String? = null
        compose.setContent { TestPage { GroupSettingsScreen(summary, "owner", false, null, GroupSettingsActions({ removed = it }, {})) } }
        compose.onNodeWithTag("remove-member-owner").assertDoesNotExist()
        compose.onNodeWithTag("remove-member-member").performScrollTo().performClick()
        compose.runOnIdle { assertNull(removed) }
        compose.onNodeWithText("Cancel").performClick()
        compose.runOnIdle { assertNull(removed) }
        compose.onNodeWithTag("remove-member-member").performClick()
        compose.onNodeWithText("Remove member").performClick()
        compose.runOnIdle { assertEquals("member", removed) }
    }

    @Test fun memberCanLeaveWithConfirmationButCannotRemoveAnyone() {
        var left = false
        compose.setContent { TestPage { GroupSettingsScreen(summary, "member", false, null, GroupSettingsActions({}, { left = true })) } }
        compose.onNodeWithText("Remove").assertDoesNotExist()
        compose.onNodeWithTag("leave-group").performScrollTo().performClick()
        compose.onNodeWithText("Leave Roommates?").assertIsDisplayed()
        compose.runOnIdle { assertFalse(left) }
        compose.onNodeWithText("Cancel").performClick()
        compose.runOnIdle { assertFalse(left) }
        compose.onNodeWithTag("leave-group").performClick()
        compose.onNodeWithText("Confirm leave").performClick()
        compose.runOnIdle { assertTrue(left) }
    }

    @Test fun ownerMustExplicitlyConfirmIrreversibleGroupDeletion() {
        var left = false
        compose.setContent { TestPage { GroupSettingsScreen(summary, "owner", false, null, GroupSettingsActions({}, { left = true })) } }
        compose.onNodeWithTag("leave-group").performScrollTo().performClick()
        compose.onNodeWithText("Delete group?").assertIsDisplayed()
        compose.onNodeWithText("No").assertIsDisplayed()
        compose.runOnIdle { assertFalse(left) }
        compose.onNode(hasText("Yes") and hasAnyAncestor(isDialog())).performClick()
        compose.runOnIdle { assertTrue(left) }
    }

    @Test fun pendingRequestsDisableMembershipActionsAndErrorsRemainVisible() {
        compose.setContent { TestPage { GroupSettingsScreen(summary, "owner", true, "Could not save. Try again.", GroupSettingsActions({}, {})) } }
        compose.onNodeWithTag("remove-member-member").performScrollTo().assertIsNotEnabled()
        compose.onNodeWithTag("leave-group").performScrollTo().assertIsNotEnabled()
        compose.onNodeWithText("Could not save. Try again.").assertExists()
    }

    @Test fun summaryStillShowsMoneyAllocatedToFormerMembers() {
        compose.setContent { TestPage { GroupSummaryContent(summary.copy(members = members.take(1)), "owner") } }
        compose.onNodeWithText("Former members (saved expenses)").performScrollTo().assertIsDisplayed()
        compose.onAllNodesWithText("CAD 5.00").assertCountEquals(2)
    }

    @Test fun unavailableGroupReturnsToTheGroupList() {
        val session = testSession("member", "Member", "member@example.com", "unused-settings-ui-token")
        val reader = fakeGroupExpenseReader({ emptyList() }, { _, _ -> throw ApiException(404, "Group not found.") })
        compose.setContent { TestPage { GroupExpensesScreen(session, GroupScreenCallbacks({}, {}), GroupScreenEntry(group.id),
            GroupScreenServices(reader, liveConnection = { _, _, _ -> })) } }
        compose.waitForText("No groups yet")
        compose.onNodeWithText("This group is no longer available.").assertExists()
        compose.onNodeWithText("Refresh groups").assertDoesNotExist()
    }

    @Test fun liveChangesRefreshHeadlineAndRosterWithoutDiscardingExpenseDraft() {
        val session = testSession("owner", "Owner", "owner@example.com", "unused-settings-ui-token")
        val latest = java.util.concurrent.atomic.AtomicReference(summary)
        var callbacks: SplitLiveCallbacks? = null
        val reader = fakeGroupExpenseReader({ listOf(latest.get().group) }, { _, _ -> latest.get() })
        compose.setContent { TestPage { GroupExpensesScreen(session, GroupScreenCallbacks({}, {}), GroupScreenEntry(group.id),
            GroupScreenServices(reader, liveConnection = { _, _, live -> androidx.compose.runtime.SideEffect { callbacks = live } })) } }
        compose.waitForText("Roommates")
        compose.onNodeWithText("Members").assertDoesNotExist()
        latest.set(summary.copy(group = group.copy(name = "Dinner", memberCount = 3),
            members = members + GroupMember("third", "Third")))
        compose.runOnIdle { callbacks!!.groupChanged() }
        compose.waitForText("Dinner")
        compose.onNodeWithText("+ Add a bill").performScrollTo().performClick()
        compose.onNodeWithText("Description").performScrollTo().performTextInput("Unsaved dinner")
        compose.onNodeWithText("Final total (CAD)").performScrollTo().performTextInput("23.45")
        latest.set(latest.get().copy(group = group.copy(name = "Dinner renamed", memberCount = 3)))
        compose.runOnIdle { callbacks!!.groupChanged() }
        compose.waitForText("New expense · Dinner renamed")
        compose.onNodeWithText("Unsaved dinner").assertExists()
        compose.onNodeWithText("23.45").assertExists()
        compose.onNodeWithContentDescription("Paid by Third").assertExists()
    }
}
