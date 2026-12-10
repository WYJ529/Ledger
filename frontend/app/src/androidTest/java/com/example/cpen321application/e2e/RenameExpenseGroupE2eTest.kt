package com.example.cpen321application.e2e

import androidx.compose.ui.test.*
import com.example.cpen321application.*
import org.junit.Assert.assertEquals
import org.junit.Test
import java.util.UUID

internal class RenameExpenseGroupE2eTest : SignedInE2eTest() {
    @Test fun ordinaryMemberRenamesGroupAndSeesNewNameAfterReopening() {
        val owner = backend.otherDevice()
        val suffix = UUID.randomUUID().toString().take(8)
        val original = "Trip $suffix"
        val renamed = "Team dinner $suffix"
        val groupId = backend.createGroup(owner, original)
        val invitation = GroupManagementApi.invite(owner.token, groupId)
        GroupManagementApi.accept(session.token, requireNotNull(invitationTokenFromLink(invitation.link)))
        val before = GroupExpenseApi.summary(session.token, groupId)
        assertEquals(owner.id, before.group.ownerId)
        assertEquals("member", before.members.single { it.id == session.account.id }.role)

        ui.openGroup(original)
        ui.waitFor("$original")
        compose.onNodeWithContentDescription("Group settings").performScrollTo().performClick()
        ui.button("Rename group").performClick()
        val field = compose.onNode(hasText("Group name *") and hasSetTextAction())
        field.assertTextContains(original).performTextReplacement(renamed)
        ui.button("Save name").performClick()
        compose.waitUntil(20_000) { compose.onAllNodesWithText("Save name").fetchSemanticsNodes().isEmpty() }
        ui.waitFor(renamed)
        compose.onNodeWithContentDescription("Back to group expenses").performScrollTo().performClick()
        ui.waitFor("$renamed")
        compose.onNodeWithContentDescription("Back to groups").performScrollTo().performClick()
        ui.waitFor("Join group")
        ui.waitFor(renamed)
        compose.onNodeWithText(original).assertDoesNotExist()
        ui.button(renamed).performClick()
        ui.waitFor("+ Add a bill")
        compose.onNodeWithText("$renamed").assertExists()
        assertEquals(groupId, backend.groupNamed(owner, renamed))
        assertEquals(renamed, GroupExpenseApi.summary(owner.token, groupId).group.name)
    }
}
