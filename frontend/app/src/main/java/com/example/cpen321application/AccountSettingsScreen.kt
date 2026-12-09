package com.example.cpen321application

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.credentials.CredentialManager
import androidx.credentials.exceptions.GetCredentialCancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONException
import org.json.JSONObject

internal data class SettingsProfile(val name: String, val email: String, val phone: String) {
    constructor(account: Account) : this(account.displayName, account.email, account.phoneNumber)
}

internal data class PasswordDraft(val password: String = "", val confirmation: String = "")
internal enum class IdentityCheck { None, Password, Google }

internal data class SettingsErrors(
    val name: String? = null, val email: String? = null, val phone: String? = null,
    val password: String? = null, val confirmation: String? = null, val identity: String? = null,
) {
    val hasErrors = listOfNotNull(name, email, phone, password, confirmation, identity).isNotEmpty()
}

internal class AccountSettingsChange(
    account: Account, private val profile: SettingsProfile, private val passwords: PasswordDraft?, private val currentPassword: String,
) {
    private val changedEmail = normalizeEmail(profile.email).takeUnless { it == account.email }
    val dirty = profile != SettingsProfile(account) || passwords != null
    val usesPassword = "password" in account.signInMethods
    val identity = when {
        changedEmail == null && passwords == null -> IdentityCheck.None
        usesPassword -> IdentityCheck.Password
        else -> IdentityCheck.Google
    }

    val errors = SettingsErrors(
        name = displayNameError(profile.name),
        email = profile.email.takeIf(String::isNotBlank)?.let(::emailError),
        phone = phoneNumberError(profile.phone),
        password = passwords?.let { passwordError(it.password) },
        confirmation = passwords?.let { confirmPasswordError(it.password, it.confirmation) },
        identity = if (identity == IdentityCheck.Password && currentPassword.isEmpty()) "Confirm your current password." else null,
    )

    suspend fun payload(googleIdToken: suspend () -> String): JSONObject {
        val fields = JSONObject().put("displayName", normalizeDisplayName(profile.name)).put("phoneNumber", profile.phone.trim())
            .putOpt("email", changedEmail).putOpt("newPassword", passwords?.password)
        when (identity) {
            IdentityCheck.Password -> fields.put("currentPassword", currentPassword)
            IdentityCheck.Google -> fields.put("googleIdToken", googleIdToken())
            IdentityCheck.None -> Unit
        }
        return fields
    }
}

private fun saveError(failure: Exception): String = when (failure) {
    is GetCredentialCancellationException -> "Identity confirmation cancelled. Your changes have not been saved."
    is JSONException -> "The server returned an unreadable response. Try again."
    else -> failure.message ?: "Could not save your changes. Try again."
}

@Composable
internal fun AccountSettingsScreen(session: Session, onSaved: (Account) -> Unit, onSessionExpired: () -> Unit, onBack: () -> Unit) {
    val account = session.account
    var name by rememberSaveable(account.id) { mutableStateOf(account.displayName) }
    var email by rememberSaveable(account.id) { mutableStateOf(account.email) }
    var phone by rememberSaveable(account.id) { mutableStateOf(account.phoneNumber) }
    // Credentials deliberately stay out of saved instance state and preferences.
    var currentPassword by remember(account.id) { mutableStateOf("") }
    var passwords by remember(account.id) { mutableStateOf(PasswordDraft()) }
    var changePassword by rememberSaveable(account.id) { mutableStateOf(false) }
    var attempted by remember { mutableStateOf(false) }
    val request = remember(account.id) { RequestState() }
    var confirmDiscard by remember { mutableStateOf(false) }
    val context = LocalContext.current
    val focus = LocalFocusManager.current
    val credentials = remember(context) { CredentialManager.create(context) }
    val scope = rememberCoroutineScope()
    val change = AccountSettingsChange(account, SettingsProfile(name, email, phone), passwords.takeIf { changePassword }, currentPassword)
    val errors = if (attempted) change.errors else SettingsErrors()
    val goBack: () -> Unit = { if (change.dirty) confirmDiscard = true else onBack() }
    BackHandler { if (!request.working) goBack() }

    fun save() {
        focus.clearFocus(force = true)
        attempted = true
        if (change.errors.hasErrors) { request.error = "Check the highlighted fields before saving."; return }
        scope.launch {
            request.run(onSessionExpired, onFailure = { request.error = saveError(it) }) {
                val payload = change.payload { requestGoogleIdToken(context, credentials) }
                val updated = withContext(Dispatchers.IO) { AccountApi.updateAccount(session.token, payload) }
                currentPassword = ""; passwords = PasswordDraft()
                onSaved(updated)
            }
        }
    }

    BackBar("Back", onClick = goBack, enabled = !request.working)
    Text(t("Account settings"), style = MaterialTheme.typography.headlineMedium)
    if (request.working) LinearProgressIndicator(Modifier.fillMaxWidth())
    request.error?.let { Text(t(it), color = MaterialTheme.colorScheme.error) }
    SettingsField("Full name", name, { name = it }, request.working, errors.name, tag = "account-name")
    Text(t("Username") + ": " + account.username)
    SettingsField("Email address (optional)", email, { email = it }, request.working, errors.email, KeyboardType.Email, "account-email")
    SettingsField("Phone number (optional)", phone, { phone = it }, request.working, errors.phone, KeyboardType.Phone, "account-phone")
    PasswordSettingsEditor(change.usesPassword, changePassword, request.working, errors, passwords,
        onToggle = { changePassword = !changePassword; passwords = PasswordDraft() }, onPasswords = { passwords = it })
    if (change.identity != IdentityCheck.None) {
        if (change.identity == IdentityCheck.Password) SettingsField("Current password", currentPassword, { currentPassword = it },
            request.working, errors.identity, KeyboardType.Password)
        else Text(t("Saving an email or password change will ask you to confirm your linked Google account."), style = MaterialTheme.typography.bodyMedium)
        Text(t("Changing your email or password signs out your other Ledger sessions."), style = MaterialTheme.typography.bodyMedium)
    }
    PrimaryBarButton(onClick = { save() }, enabled = !request.working && change.dirty, modifier = Modifier.fillMaxWidth().testTag("save-account")) {
        Text(if (request.working) t("Saving…") else t("Save changes"))
    }
    if (confirmDiscard) ConfirmDialog(
        title = t("Discard changes?"), text = t("Your account changes have not been saved."),
        confirmLabel = t("Discard"), onConfirm = onBack, onDismiss = { confirmDiscard = false }, dismissLabel = t("Keep editing"),
    )
}

@Composable
private fun SettingsField(label: String, value: String, onChange: (String) -> Unit, busy: Boolean, error: String?,
    keyboard: KeyboardType = KeyboardType.Text, tag: String = label) {
    OutlinedTextField(value, onChange, enabled = !busy, label = { Text(t(label)) }, singleLine = true, isError = error != null,
        visualTransformation = if (keyboard == KeyboardType.Password) PasswordVisualTransformation() else VisualTransformation.None,
        supportingText = error?.let { { Text(t(it)) } }, keyboardOptions = KeyboardOptions(keyboardType = keyboard),
        modifier = Modifier.fillMaxWidth().testTag(tag))
}

@Composable
private fun PasswordSettingsEditor(hasPassword: Boolean, changing: Boolean, busy: Boolean, errors: SettingsErrors,
    draft: PasswordDraft, onToggle: () -> Unit, onPasswords: (PasswordDraft) -> Unit) {
    Panel(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(t("Password"), style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.primary)
            Text(if (hasPassword) "••••••••" else t("You sign in with Google. You can add a Ledger password."))
            BarButton(onClick = onToggle, enabled = !busy) {
                Text(if (changing) t("Cancel password change") else if (hasPassword) t("Change password") else t("Add password"))
            }
            if (changing) {
                SettingsField("New password", draft.password, { onPasswords(draft.copy(password = it)) }, busy, errors.password, KeyboardType.Password)
                SettingsField("Confirm new password", draft.confirmation, { onPasswords(draft.copy(confirmation = it)) }, busy, errors.confirmation, KeyboardType.Password)
            }
        }
    }
}
