package com.example.cpen321application.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Scaffold
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.junit4.ComposeTestRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.unit.dp
import com.example.cpen321application.Account
import com.example.cpen321application.ExpenseGroup
import com.example.cpen321application.GroupExpenseReader
import com.example.cpen321application.GroupExpenseSummary
import com.example.cpen321application.Session
import com.example.cpen321application.ui.theme.CPEN321ApplicationTheme

@Composable
internal fun TestPage(content: @Composable ColumnScope.() -> Unit) {
    CPEN321ApplicationTheme {
        Scaffold { insets ->
            Column(
                Modifier.fillMaxSize().padding(insets).verticalScroll(rememberScrollState()).padding(24.dp),
                verticalArrangement = Arrangement.spacedBy(18.dp),
                content = content,
            )
        }
    }
}

internal fun ComposeTestRule.waitForText(text: String, timeoutMillis: Long = 10_000) {
    waitUntil(timeoutMillis) { onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty() }
}

internal fun fakeGroupExpenseReader(
    groupsProvider: (String) -> List<ExpenseGroup>,
    summaryProvider: (String, String) -> GroupExpenseSummary,
): GroupExpenseReader = object : GroupExpenseReader {
    override fun groups(token: String) = groupsProvider(token)
    override fun summary(token: String, groupId: String) = summaryProvider(token, groupId)
}

internal fun testSession(
    id: String = "a",
    displayName: String = "Joy",
    email: String = "joy@example.com",
    token: String = "unused-ui-test-token",
): Session = Session(token, Long.MAX_VALUE, Account(id, email, displayName, listOf("password"), "2026-10-18"))
