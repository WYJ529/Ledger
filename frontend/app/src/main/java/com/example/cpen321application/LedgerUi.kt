package com.example.cpen321application

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.platform.LocalAccessibilityManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Popup
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

// Shared controls in the style of the ESP32 monitor client: flat fills, small corners and a
// thick ink outline. Every button is a bordered bar; there are no bare text buttons.
internal val BarShape: Shape = RoundedCornerShape(6.dp)
internal val PanelShape: Shape = RoundedCornerShape(8.dp)
private val InkWidth = 2.dp

internal val TabContentPadding = 20.dp

@Composable
internal fun TabHeader(title: String, actions: @Composable RowScope.() -> Unit = {}) {
    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(title, modifier = Modifier.semantics { heading() }, style = MaterialTheme.typography.headlineMedium,
            fontWeight = FontWeight.Bold)
        actions()
    }
}

@Composable
internal fun ErrorDialog(message: String, onDismiss: () -> Unit) {
    AlertDialog(onDismissRequest = onDismiss, title = { Text(t("Error")) },
        text = { Text(t(message)) },
        confirmButton = { BarButton(onClick = onDismiss) { Text(t("OK")) } })
}

@Composable
internal fun ConfirmDialog(
    title: String,
    text: String,
    confirmLabel: String,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
    dismissLabel: String = t("Cancel"),
    working: Boolean = false,
    error: String? = null,
    destructive: Boolean = false,
) {
    AlertDialog(
        onDismissRequest = { if (!working) onDismiss() },
        title = { Text(title) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(text)
                if (working) LinearProgressIndicator(Modifier.fillMaxWidth())
                error?.let { Text(t(it), color = MaterialTheme.colorScheme.error) }
            }
        },
        confirmButton = {
            BarButton(enabled = !working, onClick = onConfirm) {
                if (destructive) Text(confirmLabel, color = MaterialTheme.colorScheme.error) else Text(confirmLabel)
            }
        },
        dismissButton = { BarButton(enabled = !working, onClick = onDismiss) { Text(dismissLabel) } },
    )
}

@Composable
internal fun TextInputDialog(
    title: String,
    label: String,
    value: String,
    onValueChange: (String) -> Unit,
    confirmLabel: String,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
    confirmEnabled: Boolean = true,
    working: Boolean = false,
    isError: Boolean = false,
    supportingText: String? = null,
    error: String? = null,
) {
    AlertDialog(
        onDismissRequest = { if (!working) onDismiss() },
        title = { Text(title) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(
                    value = value, onValueChange = onValueChange, label = { Text(label) }, singleLine = true,
                    isError = isError, supportingText = supportingText?.let { { Text(it) } }, enabled = !working,
                )
                error?.let { Text(t(it), color = MaterialTheme.colorScheme.error) }
            }
        },
        confirmButton = { BarButton(enabled = !working && confirmEnabled, onClick = onConfirm) { Text(confirmLabel) } },
        dismissButton = { BarButton(enabled = !working, onClick = onDismiss) { Text(t("Cancel")) } },
    )
}

@Composable
internal fun TaxTipFields(
    tax: String,
    onTaxChange: (String) -> Unit,
    tip: String,
    onTipChange: (String) -> Unit,
    enabled: Boolean,
    taxError: Boolean = false,
    tipError: Boolean = false,
) {
    Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        OutlinedTextField(tax, { onTaxChange(it.take(12)) }, label = { Text(t("Tax (optional)")) },
            isError = taxError, enabled = enabled, singleLine = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal), modifier = Modifier.weight(1f))
        OutlinedTextField(tip, { onTipChange(it.take(12)) }, label = { Text(t("Tip (optional)")) },
            isError = tipError, enabled = enabled, singleLine = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal), modifier = Modifier.weight(1f))
    }
}

internal fun formatLocalizedDateTime(iso: String?, zone: ZoneId = ZoneId.systemDefault()): String? = try {
    iso?.let {
        DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM, FormatStyle.SHORT)
            .withLocale(L10n.locale).withZone(zone).format(Instant.parse(it))
    }
} catch (_: Exception) { null }

@Composable
internal fun inkBorder(enabled: Boolean = true): BorderStroke =
    BorderStroke(InkWidth, MaterialTheme.colorScheme.outline.copy(alpha = if (enabled) 1f else 0.38f))

/** Secondary action: an outlined bar on the surface color. */
@Composable
internal fun BarButton(
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    colors: ButtonColors = ButtonDefaults.outlinedButtonColors(
        containerColor = MaterialTheme.colorScheme.surface,
        contentColor = MaterialTheme.colorScheme.onSurface,
    ),
    contentPadding: PaddingValues = ButtonDefaults.ContentPadding,
    content: @Composable RowScope.() -> Unit,
) {
    androidx.compose.material3.OutlinedButton(
        onClick = onClick, modifier = modifier, enabled = enabled, shape = BarShape,
        colors = colors, border = inkBorder(enabled), contentPadding = contentPadding, content = content,
    )
}

/** Main action: a bar filled with the theme's primary color. */
@Composable
internal fun PrimaryBarButton(
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    colors: ButtonColors = ButtonDefaults.buttonColors(),
    contentPadding: PaddingValues = ButtonDefaults.ContentPadding,
    content: @Composable RowScope.() -> Unit,
) {
    androidx.compose.material3.Button(
        onClick = onClick, modifier = modifier, enabled = enabled, shape = BarShape,
        colors = colors, border = inkBorder(enabled), contentPadding = contentPadding, content = content,
    )
}

/** Navigation back: a small square with only an arrow; [label] is read out by screen readers. */
@Composable
internal fun BackBar(label: String, onClick: () -> Unit, enabled: Boolean = true) {
    BarIconButton(onClick = onClick, enabled = enabled) { LedgerIcon(R.drawable.ic_arrow_back, t(label)) }
}

/** Icon-only action in a small outlined box, like the ESP32 card icons. */
@Composable
internal fun BarIconButton(onClick: () -> Unit, enabled: Boolean = true, content: @Composable () -> Unit) {
    androidx.compose.material3.OutlinedIconButton(onClick = onClick, enabled = enabled, shape = BarShape,
        border = inkBorder(enabled), content = content)
}

/** Card with the thick ink outline. Clickable when [onClick] is given. */
@Composable
internal fun Panel(
    modifier: Modifier = Modifier,
    onClick: (() -> Unit)? = null,
    enabled: Boolean = true,
    colors: CardColors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
    content: @Composable ColumnScope.() -> Unit,
) {
    if (onClick == null) {
        androidx.compose.material3.Card(modifier = modifier, shape = PanelShape, colors = colors,
            border = inkBorder(), content = content)
    } else {
        androidx.compose.material3.Card(onClick = onClick, modifier = modifier, enabled = enabled, shape = PanelShape,
            colors = colors, border = inkBorder(enabled), content = content)
    }
}

@Composable
internal fun LedgerIcon(resource: Int, description: String? = null, modifier: Modifier = Modifier) {
    androidx.compose.material3.Icon(androidx.compose.ui.res.painterResource(resource), description,
        modifier = modifier.then(Modifier.size(24.dp)))
}

@Composable
internal fun TransientNotice(message: String, onDismiss: () -> Unit) {
    val dismiss by rememberUpdatedState(onDismiss)
    val accessibility = LocalAccessibilityManager.current
    LaunchedEffect(message) {
        delay(accessibility?.calculateRecommendedTimeoutMillis(4000L, containsText = true, containsControls = true) ?: 4000L)
        dismiss()
    }
    Popup(alignment = Alignment.TopCenter) {
        Snackbar(modifier = Modifier.statusBarsPadding().padding(horizontal = 16.dp),
            action = { TextButton(onClick = onDismiss) { Text(t("Dismiss"), color = MaterialTheme.colorScheme.inversePrimary) } }) {
            Text(t(message))
        }
    }
}

private const val LIVE_STATUS_DELAY_MS = 400L

@Composable
internal fun LiveStatusLine(working: String?, problem: String?, modifier: Modifier = Modifier, onRetry: (() -> Unit)? = null,
                            retryLabel: String = "Retry") {
    var showWorking by remember { mutableStateOf(false) }
    LaunchedEffect(working != null) {
        showWorking = false
        if (working != null) {
            delay(LIVE_STATUS_DELAY_MS)
            showWorking = true
        }
    }
    Row(modifier.testTag("live-status"), verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        when {
            problem != null -> {
                Text(t(problem), color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium,
                    maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
                if (onRetry != null) BarButton(onClick = onRetry, contentPadding = PaddingValues(horizontal = 12.dp, vertical = 4.dp)) {
                    Text(t(retryLabel), style = MaterialTheme.typography.labelMedium)
                }
            }
            working != null && showWorking -> {
                CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
                Text(t(working), color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium, maxLines = 1)
            }
        }
    }
}

@Composable
internal fun rememberBillGroups(session: Session?): List<ExpenseGroup> {
    var groups by remember { mutableStateOf(emptyList<ExpenseGroup>()) }
    LaunchedEffect(session?.token) {
        session?.token?.let { token ->
            handleRequestFailures({}) { groups = withContext(Dispatchers.IO) { GroupExpenseApi.groups(token) } }
        }
    }
    return groups
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun BillTargetChips(model: LedgerViewModel, groups: List<ExpenseGroup>) {
    val chosen = model.bills.target
    val choices = if (chosen == null || groups.any { it.id == chosen.id }) groups else groups + chosen
    if (choices.isEmpty()) return
    Text(t("Who is this bill for?"), style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
    Spacer(Modifier.height(8.dp))
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        FilterChip(selected = chosen == null, enabled = !model.busy, onClick = { model.bills.choose(null) }, label = { Text(t("Just me")) })
        choices.forEach { group ->
            FilterChip(selected = chosen?.id == group.id, enabled = !model.busy, onClick = { model.bills.choose(group) }, label = { Text(group.name) })
        }
    }
}
