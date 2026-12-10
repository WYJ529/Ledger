package com.example.cpen321application.e2e

import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.test.platform.app.InstrumentationRegistry
import com.example.cpen321application.MainActivity
import com.example.cpen321application.AccountApi
import com.example.cpen321application.BuildConfig
import com.example.cpen321application.Session
import com.example.cpen321application.SessionStorage
import com.example.cpen321application.integration.BackendAccount
import com.example.cpen321application.integration.FullStackBackend
import java.util.UUID
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.rules.ExternalResource
import org.junit.rules.RuleChain

internal data class TestAccount(
    val name: String = "fs" + UUID.randomUUID().toString().take(8),
    val password: String = UUID.randomUUID().toString(),
)

internal abstract class FullStackE2eTest {
    protected val compose = createAndroidComposeRule<MainActivity>()
    protected val ui = FullStackUi(compose)
    protected val owner = TestAccount()
    protected val member = TestAccount()

    private val storage get() = SessionStorage(InstrumentationRegistry.getInstrumentation().targetContext)
    private val accounts = object : ExternalResource() {
        private var previous: Session? = null
        override fun before() {
            assumeTrue("Start the isolated backend and enable ledgerFullStack",
                InstrumentationRegistry.getArguments().getString("ledgerFullStack") == "true")
            check(BuildConfig.API_BASE_URL.trimEnd('/') == "http://10.0.2.2:3000")
            previous = storage.load()
            storage.clear()
        }
        override fun after() {
            try { endTestSession() } finally { previous?.let(storage::save) ?: storage.clear() }
        }
    }
    @get:Rule val rules: RuleChain = RuleChain.outerRule(accounts).around(compose)

    private fun endTestSession() {
        val session = storage.load() ?: return
        try { AccountApi.logout(session.token) } finally { storage.clear() }
    }

    // Each person signs in through the real form on a fresh guest screen.
    private fun switchToGuest() {
        compose.onNodeWithTag("section-Expenses").performClick()
        endTestSession()
        compose.activityRule.scenario.recreate()
    }

    protected fun signIn(account: TestAccount) {
        switchToGuest()
        ui.signIn(account.name, account.password)
    }

    protected fun createGroupWithMember(group: String) {
        ui.register(owner)
        ui.openGroupsTab()
        ui.button("Create group").performClick()
        ui.waitFor("Group name *")
        compose.onNodeWithText("Group name *").performTextInput(group)
        ui.button("Create group").performClick()
        ui.waitFor("Share this invitation")
        val link = compose.onNode(hasText("Invitation link"))
            .fetchSemanticsNode().config[SemanticsProperties.EditableText].text
        ui.button("Done").performClick()
        ui.waitFor("Group created. You are the owner.")

        switchToGuest()
        ui.register(member)
        ui.openGroupsTab()
        ui.button("Join group").performClick()
        compose.onNodeWithText("Invitation link").performTextInput(link)
        ui.button("Continue").performClick()
        ui.waitFor("invites you to $group")
        ui.button("Accept").performClick()
        ui.waitFor(owner.name)

        signIn(owner)
        ui.openGroup(group)
        ui.waitFor(member.name)
    }
}

internal abstract class SignedInE2eTest {
    protected val compose = createAndroidComposeRule<MainActivity>()
    protected val ui = FullStackUi(compose)
    protected val backend = FullStackBackend()
    protected val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private val storage get() = SessionStorage(context)
    private var previous: Session? = null
    protected lateinit var actor: BackendAccount
    protected lateinit var session: Session

    protected open fun setUpFixture() = Unit
    protected open fun tearDownFixture() = Unit

    private val fixture = object : ExternalResource() {
        override fun before() {
            FullStackBackend.assumeEnabled()
            check(BuildConfig.API_BASE_URL.trimEnd('/') == "http://10.0.2.2:3000")
            previous = storage.load()
            actor = backend.register()
            session = AccountApi.login(actor.name, actor.password)
            setUpFixture()
            storage.save(session)
        }
        override fun after() {
            try {
                tearDownFixture()
            } finally {
                previous?.let(storage::save) ?: storage.clear()
                try { AccountApi.logout(session.token) } finally { backend.close() }
            }
        }
    }
    @get:Rule val rules: RuleChain = RuleChain.outerRule(fixture).around(compose)
}
