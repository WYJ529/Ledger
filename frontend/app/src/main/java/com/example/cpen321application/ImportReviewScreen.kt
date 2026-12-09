package com.example.cpen321application

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp

@Composable
internal fun ImportReviewScreen(model: LedgerViewModel, session: Session? = null) {
    val groups = rememberBillGroups(session)
    val chooseFile = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) model.documents.chooseDocument(uri)
    }
    val camera = rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { success ->
        model.documents.cameraResult(success)
    }
    var startOver by remember { mutableStateOf(false) }
    LazyColumn(Modifier.fillMaxSize().testTag("ledger-import"), contentPadding = PaddingValues(20.dp), verticalArrangement = Arrangement.spacedBy(18.dp)) {
        val hasRows = model.importRows.isNotEmpty()
        if (hasRows) {
            item { Text(t("Review"), style = MaterialTheme.typography.headlineMedium, fontWeight = FontWeight.Bold) }
        } else {
            item { BillTargetChips(model, groups) }
            item {
                ImportSourceCard(model, chooseFile = {
                    try { chooseFile.launch(arrayOf("text/csv", "text/comma-separated-values", "application/csv", "application/vnd.ms-excel", "text/plain", "application/pdf", "image/jpeg", "image/png", "image/webp")) } catch (_: android.content.ActivityNotFoundException) { /* No document picker is available. */ }
                }, takePhoto = {
                    val uri = model.documents.prepareCamera()
                    if (uri != null) try { camera.launch(uri) } catch (_: android.content.ActivityNotFoundException) { model.documents.cameraUnavailable() }
                })
            }
        }
        model.documentName?.let { name ->
            item {
                ImportDocumentSummary(model, name) {
                    if (model.importRows.isNotEmpty()) startOver = true else model.imports.removeDocument()
                }
            }
        }
        if (hasRows) {
            item { ExtractedRowsHeader(model) }
            itemsIndexed(model.importReviews, key = { _, review -> review.row.rowId }) { index, review ->
                ImportRowCard(index, review, model)
            }
        }
    }
    if (startOver) DiscardReviewDialog(onKeep = { startOver = false }, onDiscard = { startOver = false; model.imports.removeDocument() })
}

@Composable
private fun ExtractedRowsHeader(model: LedgerViewModel) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Text(tf("%1\$d extracted transactions", model.importRows.size), style = MaterialTheme.typography.titleMedium,
            fontWeight = FontWeight.Bold, modifier = Modifier.weight(1f))
        if (model.reviewing) CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
    }
}

@Composable
private fun DiscardReviewDialog(onKeep: () -> Unit, onDiscard: () -> Unit) {
    ConfirmDialog(
        title = t("Discard this review?"),
        text = t("The reviewed transactions have not been saved. Starting a different import will discard these rows and your edits."),
        confirmLabel = t("Discard review"), onConfirm = onDiscard, onDismiss = onKeep, dismissLabel = t("Keep reviewing"),
    )
}

@Composable
private fun ImportSourceCard(model: LedgerViewModel, chooseFile: () -> Unit, takePhoto: () -> Unit) {
    Panel(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Text(t("Choose your source"), style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
            BarButton(enabled = !model.busy, onClick = chooseFile, modifier = Modifier.fillMaxWidth().heightIn(min = 50.dp)) { Text(t("Choose a file")) }
            BarButton(enabled = !model.busy, onClick = takePhoto, modifier = Modifier.fillMaxWidth().heightIn(min = 50.dp)) { Text(t("Take a photo")) }
            BarButton(enabled = !model.busy, onClick = model.bills::enterManually, modifier = Modifier.fillMaxWidth().heightIn(min = 50.dp)) { Text(t("Enter manually")) }
            Text(t("Files up to 20 MB"), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

@Composable
private fun ImportDocumentSummary(model: LedgerViewModel, name: String, onRemove: () -> Unit) {
    Surface(color = MaterialTheme.colorScheme.surfaceVariant, shape = PanelShape, border = inkBorder()) {
        Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(name, style = MaterialTheme.typography.titleSmall)
            BarButton(enabled = !model.busy, onClick = onRemove, modifier = Modifier.fillMaxWidth(), contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp)) { Text(if (model.importRows.isEmpty()) t("Remove document") else t("Start a different import")) }
        }
    }
}
