package com.example.cpen321application

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.UUID

@Composable
internal fun CreateGroupForm(busy: Boolean, error: String?, onSubmit: (String, String, String, String) -> Unit) {
    var name by rememberSaveable { mutableStateOf("") }
    var description by rememberSaveable { mutableStateOf("") }
    var currency by rememberSaveable { mutableStateOf("CAD") }
    val requestId = rememberSaveable { UUID.randomUUID().toString() }
    OutlinedTextField(name, { name = it.take(60) }, label = { Text(t("Group name *")) }, enabled = !busy,
        singleLine = true, modifier = Modifier.fillMaxWidth())
    OutlinedTextField(description, { description = it.take(240) }, label = { Text(t("Description (optional)")) },
        enabled = !busy, minLines = 2, maxLines = 4, modifier = Modifier.fillMaxWidth())
    Text(t("Group currency"), style = MaterialTheme.typography.titleMedium)
    CurrencyMenu(currency, !busy) { currency = it }
    error?.let { Text(t(it), color = MaterialTheme.colorScheme.error) }
    PrimaryBarButton(onClick = { onSubmit(name.trim(), description.trim(), currency, requestId) }, enabled = !busy && name.trim().isNotEmpty(),
        modifier = Modifier.fillMaxWidth()) { Text(if (busy) t("Creating…") else t("Create group")) }
}

@Composable
internal fun InviteShareDialog(groupName: String, inviterName: String, invitation: GroupInvitationLink?, busy: Boolean,
                              error: String?, onRetry: () -> Unit, onClose: () -> Unit) {
    val context = LocalContext.current
    val link = invitation?.link
    val expiresAt = invitation?.expiresAt
    AlertDialog(onDismissRequest = { if (!busy) onClose() }, title = { Text(tf("Invite to %1\$s", groupName)) }, text = {
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
            error?.let { Text(t(it), color = MaterialTheme.colorScheme.error) }
            if (link != null) {
                Text(t("Share this invitation with the people you want to join."))
                OutlinedTextField(link, {}, readOnly = true, label = { Text(t("Invitation link")) }, modifier = Modifier.fillMaxWidth(), maxLines = 4)
                formatLocalizedDateTime(expiresAt)?.let { Text(tf("Expires %1\$s", it), style = MaterialTheme.typography.bodySmall) }
            }
        }
    }, confirmButton = {
        if (link != null) {
            BarButton(onClick = {
                (context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).setPrimaryClip(ClipData.newPlainText(t("Ledger invitation"), link))
                android.widget.Toast.makeText(context, t("Link copied"), android.widget.Toast.LENGTH_SHORT).show()
            }) { Text(t("Copy link")) }
            BarButton(onClick = {
                val share = Intent(Intent.ACTION_SEND).apply {
                    type = "text/plain"
                    putExtra(Intent.EXTRA_TEXT, tf("%1\$s invites you to %2\$s on Ledger.\n%3\$s\nCopy this link into the Ledger app (Group > Join group) to join.", inviterName, groupName, link))
                }
                context.startActivity(Intent.createChooser(share, t("Share invitation")))
            }) { Text(t("Share")) }
        } else if (!busy) BarButton(onClick = onRetry) { Text(t("Retry")) }
    }, dismissButton = { BarButton(onClick = onClose, enabled = !busy) { Text(t("Done")) } })
}
