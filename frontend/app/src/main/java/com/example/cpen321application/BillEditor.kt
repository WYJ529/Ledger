package com.example.cpen321application

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Checkbox
import androidx.compose.material3.FilterChip
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.UUID

/** An expense being created or edited. It survives recreation, and member inputs are keyed by member ID. */
@Stable
internal class BillDraft {
    var description by mutableStateOf("")
    var amount by mutableStateOf("")
    var tax by mutableStateOf("")
    var tip by mutableStateOf("")
    var mode by mutableStateOf("equal")
    var legacy by mutableStateOf(false)
    var paidBy by mutableStateOf("")
    var selected by mutableStateOf(emptyList<String>())
    var custom by mutableStateOf(emptyMap<String, String>())
    var tipRates by mutableStateOf(emptyMap<String, String>())
    var percentages by mutableStateOf(emptyMap<String, String>())
    var adjustments by mutableStateOf(emptyMap<String, String>())

    /** Custom amounts share the receipt's own tax and tip instead of calculating them from rates. */
    var receiptSplit by mutableStateOf(false)

    val usesFinalTotal: Boolean get() = mode != "custom" || legacy || receiptSplit

    /** The revision originally opened, kept even if a rotation reloads a newer summary. */
    var expectedRevision = 0

    /** Kept across rotation and uncertain network results so retrying cannot duplicate a bill. */
    var requestId = UUID.randomUUID().toString()

    /** True when every input that decides who pays what is unchanged; the description may differ. */
    fun sameAllocation(other: BillDraft): Boolean = allocation() == other.allocation()

    private fun allocation(): List<Any> = listOf(
        amount, tax, tip, mode, legacy, receiptSplit, paidBy, selected, custom,
        tipRates, percentages, adjustments,
    )

    // An existing bill wins over a receipt prefill; a new bill without either starts empty.
    private fun fillAmounts(bill: GroupBill?, prefill: BillPrefill?, digits: Int) {
        description = bill?.description ?: prefill?.description.orEmpty()
        amount = positiveText(bill?.amountCents, digits) ?: prefill?.total.orEmpty()
        tax = positiveText(bill?.taxCents, digits) ?: prefill?.tax.orEmpty()
        tip = positiveText(bill?.tipCents, digits) ?: prefill?.tip.orEmpty()
    }

    private fun positiveText(cents: Long?, digits: Int): String? =
        cents?.takeIf { it > 0 }?.let { Money.format(it, digits) }

    // A custom bill without its meal calculation was saved by an older version and keeps its final shares.
    private fun fillSplit(summary: GroupExpenseSummary, bill: GroupBill?, prefill: BillPrefill?, selfId: String) {
        receiptSplit = prefill?.hasReceiptDetail == true
        mode = bill?.splitMode ?: "equal"
        legacy = bill?.splitMode == "custom" && bill.customCalculation == null
        paidBy = bill?.paidBy ?: prefill?.paidBy?.ifBlank { null } ?: selfId
        selected = bill?.shares?.map { it.userId } ?: summary.members.map { it.id }
    }

    // Every current member gets an input for each mode, so switching modes keeps what was typed.
    private fun fillMemberInputs(members: List<GroupMember>, bill: GroupBill?, digits: Int) {
        val meal = bill?.customCalculation?.members.orEmpty().associateBy { it.userId }
        val shares = bill?.shares.orEmpty().associateBy { it.userId }
        custom = members.associate { it.id to customText(meal[it.id], shares[it.id], digits) }
        tipRates = members.associate { it.id to (meal[it.id]?.tipRate ?: "0") }
        percentages = members.associate { member ->
            member.id to shares[member.id]?.percentageBasisPoints?.let { Money.format(it.toLong()) }.orEmpty()
        }
        adjustments = members.associate { member ->
            member.id to shares[member.id]?.adjustmentCents?.let { adjustmentText(it, digits) }.orEmpty()
        }
    }

    // A saved meal shows each pretax amount; a bill from an older version shows its final shares.
    private fun customText(meal: MealMember?, share: BillShare?, digits: Int): String {
        val cents = meal?.subtotalCents ?: share?.amountCents?.takeIf { legacy }
        return cents?.let { Money.format(it, digits) }.orEmpty()
    }

    companion object {
        fun from(
            summary: GroupExpenseSummary, bill: GroupBill?, selfId: String, digits: Int, prefill: BillPrefill? = null,
        ): BillDraft {
            val draft = BillDraft()
            draft.fillAmounts(bill, prefill, digits)
            draft.fillSplit(summary, bill, prefill, selfId)
            draft.fillMemberInputs(summary.members, bill, digits)
            draft.expectedRevision = bill?.revision ?: 0
            return draft
        }

        val Saver: Saver<BillDraft, Any> = listSaver(
            save = { listOf(it.description, it.amount, it.mode, it.legacy, it.paidBy, ArrayList(it.selected),
                HashMap(it.custom), HashMap(it.tipRates), HashMap(it.percentages),
                HashMap(it.adjustments), it.expectedRevision, it.requestId, it.tax, it.tip, it.receiptSplit) },
            restore = { values -> BillDraft().apply {
                description = values[0] as String
                amount = values[1] as String
                mode = values[2] as String
                legacy = values[3] as Boolean
                paidBy = values[4] as String
                selected = values[5] as List<String>
                custom = values[6] as Map<String, String>
                tipRates = values[7] as Map<String, String>
                percentages = values[8] as Map<String, String>
                adjustments = values[9] as Map<String, String>
                expectedRevision = values[10] as Int
                requestId = values[11] as String
                tax = values[12] as String
                tip = values[13] as String
                receiptSplit = values[14] as Boolean
            } },
        )
    }
}

@Composable
internal fun BillEditor(summary: GroupExpenseSummary, session: Session, onSessionExpired: () -> Unit,
                        onSaved: () -> Unit, bill: GroupBill? = null, prefill: BillPrefill? = null,
                        onByItem: ((BillPrefill) -> Unit)? = null) {
    val currency = summary.group.currency
    // Amount fields use the group currency's decimals; tip and tax rates always use two.
    val digits = Money.digits(currency)
    val draft = rememberSaveable(saver = BillDraft.Saver) { BillDraft.from(summary, bill, session.account.id, digits, prefill) }
    val original = if (bill != null) rememberSaveable(bill.id, saver = BillDraft.Saver) {
        BillDraft.from(summary, bill, session.account.id, digits, prefill)
    } else null
    val descriptionOnly = original != null && draft.sameAllocation(original)
    val request = remember { RequestState() }
    val busy = request.working
    val scope = rememberCoroutineScope()
    val calc = draft.calculate(summary, digits, bill)
    Text("${if (bill == null) t("New expense") else t("Edit expense")} · ${summary.group.name}", style = MaterialTheme.typography.titleLarge)
    prefill?.let { BillPrefillNotes(it, currency) }
    OutlinedTextField(draft.description, { draft.description = it.take(100) }, label = { Text(t("Description")) },
        enabled = !busy, singleLine = true, modifier = Modifier.fillMaxWidth())
    var editSplit by rememberSaveable { mutableStateOf(false) }
    val historical = calc.missingParticipants.isNotEmpty() || summary.members.none { it.id == draft.paidBy }
    val preserveHistoricalSplit = historical && descriptionOnly
    if (bill != null && preserveHistoricalSplit && !editSplit) {
        BillCard(bill, summary)
        BarButton(onClick = { editSplit = true }, enabled = !busy) { Text(t("Edit split")) }
    } else {
        BillModeChips(draft, busy, summary.group.ownerId == session.account.id, onByItem?.let { open ->
            { open((prefill ?: BillPrefill()).copy(description = draft.description, total = draft.amount, tax = draft.tax, tip = draft.tip,
                paidBy = draft.paidBy, warnings = emptyList())) }
        })
        BillAmountFields(draft, calc, currency, busy)
        BillPayerPicker(draft, summary.members, busy)
        BillParticipants(draft, calc, summary, digits, busy)
        BillTotals(draft, calc, currency)
    }
    request.error?.let { Text(t(it), color = MaterialTheme.colorScheme.error) }
    if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
    PrimaryBarButton(enabled = !busy && (calc.valid || (descriptionOnly && draft.description.trim().length in 1..100)), modifier = Modifier.fillMaxWidth(), onClick = {
        scope.launch {
            request.run(onSessionExpired, onFailure = {
                request.error = it.message ?: "Unable to save expense. Retry to check this submission."
            }) {
                withContext(Dispatchers.IO) {
                    if (bill != null && descriptionOnly) {
                        GroupExpenseApi.updateDescription(session.token, summary.group.id, bill.id, draft.description.trim(), draft.expectedRevision)
                    } else {
                        submitBill(session.token, summary.group.id, bill, draft, calc, digits)
                    }
                }
                onSaved()
            }
        }
    }) { Text(if (busy) t("Saving…") else if (bill == null) t("Save expense") else t("Save changes")) }
}

internal fun submitBill(token: String, groupId: String, bill: GroupBill?, draft: BillDraft, calc: BillCalculation, digits: Int) {
    val input = BillSubmission(draft.description.trim(), draft.paidBy, draft.mode, calc.shares, requireNotNull(calc.amounts), calc.meal, digits)
    if (bill == null) GroupExpenseApi.addBill(token, groupId, input, draft.requestId)
    else GroupExpenseApi.updateBill(token, groupId, bill.id, input, draft.expectedRevision)
}

// onByItem is null when editing a saved expense, which cannot become a Let's Go Dutch split.
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun BillModeChips(draft: BillDraft, busy: Boolean, canSplitByItem: Boolean, onByItem: (() -> Unit)?) {
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        FilterChip(selected = draft.mode == "equal", onClick = { draft.mode = "equal" }, label = { Text(t("Equal split")) }, enabled = !busy)
        FilterChip(selected = draft.mode == "custom", onClick = { draft.mode = "custom" }, label = { Text(t("Custom amounts")) }, enabled = !busy)
        FilterChip(selected = draft.mode == "percentage", onClick = { draft.mode = "percentage" }, label = { Text(t("Percentage")) }, enabled = !busy)
    }
    if (onByItem != null) LetsGoDutchButton(busy, canSplitByItem, onByItem)
}

@Composable
private fun LetsGoDutchButton(busy: Boolean, canStart: Boolean, onClick: () -> Unit) {
    PrimaryBarButton(onClick = onClick, enabled = !busy && canStart, modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp)) {
        Text(t("Let’s Go Dutch"), style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
    }
    if (!canStart) Text(t("Only the group owner can start Let’s Go Dutch."), style = MaterialTheme.typography.bodyMedium)
}

@Composable
private fun BillAmountFields(draft: BillDraft, calc: BillCalculation, currency: String, busy: Boolean) {
    if (draft.mode == "custom" && !draft.legacy) {
        Row {
            Checkbox(checked = draft.receiptSplit, onCheckedChange = { draft.receiptSplit = it }, enabled = !busy)
            Text(t("Use the tax and tip on the receipt"), modifier = Modifier.padding(top = 12.dp))
        }
    }
    if (draft.usesFinalTotal) {
        OutlinedTextField(draft.amount, { draft.amount = it.take(12) }, label = { Text(tf("Final total (%1\$s)", currency)) },
            isError = draft.amount.isNotEmpty() && calc.total == null, enabled = !busy, singleLine = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal), modifier = Modifier.fillMaxWidth())
        BillTaxTipFields(draft, busy)
    }
    if (draft.mode == "custom" && draft.legacy) {
        Text(t("This older bill stores final shares. Its amounts are preserved; switch explicitly to recalculate from pretax amounts."))
        BarButton(enabled = !busy, onClick = { draft.legacy = false; draft.custom = emptyMap(); draft.tipRates = emptyMap() }) {
            Text(t("Recalculate from pretax amounts"))
        }
    }
    if (draft.mode == "adjusted") Text(t("Legacy adjustment bill. Its saved adjustments are preserved; new expenses use Equal, Custom or Percentage."))
    if (!draft.usesFinalTotal) Text(t("Meal split · GST 5% on each person's pretax amount."))
}

@Composable
private fun BillTaxTipFields(draft: BillDraft, busy: Boolean) {
    Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        OutlinedTextField(draft.tax, { draft.tax = it.take(12) }, label = { Text(t("Tax (optional)")) }, enabled = !busy, singleLine = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal), modifier = Modifier.weight(1f))
        OutlinedTextField(draft.tip, { draft.tip = it.take(12) }, label = { Text(t("Tip (optional)")) }, enabled = !busy, singleLine = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal), modifier = Modifier.weight(1f))
    }
}

@Composable
private fun BillTipFields(member: GroupMember, rate: String, busy: Boolean, onChange: (String) -> Unit) {
    Text(t("Tip rate · calculated before tax"))
    Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        listOf("0", "10", "15", "20").forEach { choice ->
            FilterChip(selected = Money.parse(rate, true) == Money.parse(choice, true), onClick = { onChange(choice) },
                enabled = !busy, label = { Text("$choice%") })
        }
    }
    OutlinedTextField(rate, { onChange(it.take(6)) }, label = { Text(tf("Tip percent · %1\$s", member.displayName)) },
        isError = tipCents(100, rate) == null, enabled = !busy, singleLine = true,
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal), modifier = Modifier.fillMaxWidth())
}

@Composable
private fun BillPayerPicker(draft: BillDraft, members: List<GroupMember>, busy: Boolean) {
    Text(t("Who paid?"), style = MaterialTheme.typography.titleMedium)
    members.forEach { member ->
        Row {
            RadioButton(selected = draft.paidBy == member.id, onClick = { draft.paidBy = member.id }, enabled = !busy,
                modifier = Modifier.semantics { contentDescription = tf("Paid by %1\$s", member.displayName) })
            BarButton(onClick = { draft.paidBy = member.id }, enabled = !busy) { Text(member.displayName) }
        }
    }
}

@Composable
private fun BillParticipants(draft: BillDraft, calc: BillCalculation, summary: GroupExpenseSummary, digits: Int, busy: Boolean) {
    Text(t("Split between"), style = MaterialTheme.typography.titleMedium)
    if (calc.missingParticipants.isNotEmpty()) {
        Text(t("A selected member has left. Review the split before saving."), color = MaterialTheme.colorScheme.error)
        BarButton(onClick = { draft.selected = draft.selected.filterNot { it in calc.missingParticipants } }, enabled = !busy) {
            Text(t("Remove former participants from draft"))
        }
    }
    summary.members.forEach { member ->
        Row {
            Checkbox(checked = member.id in draft.selected, enabled = !busy,
                modifier = Modifier.semantics { contentDescription = tf("Include %1\$s in split", member.displayName) },
                onCheckedChange = { checked -> draft.selected = if (checked) draft.selected + member.id else draft.selected - member.id })
            Column(Modifier.weight(1f)) {
                Text(member.displayName, modifier = Modifier.padding(top = 12.dp))
                if (member.id in draft.selected) MemberShareFields(draft, member, calc, summary.group.currency, digits, busy)
            }
        }
    }
    if (draft.selected.isEmpty()) Text(t("Select at least one member."), color = MaterialTheme.colorScheme.error)
}

@Composable
private fun MemberShareFields(draft: BillDraft, member: GroupMember, calc: BillCalculation, currency: String, digits: Int, busy: Boolean) {
    val id = member.id
    when (draft.mode) {
        "custom" -> MemberMealFields(draft, member, currency, digits, busy)
        "percentage" -> OutlinedTextField(draft.percentages[id].orEmpty(), { text -> draft.percentages = draft.percentages + (id to text.take(12)) },
            label = { Text(t("Share (%)")) }, enabled = !busy, singleLine = true,
            isError = draft.percentages[id].orEmpty().isNotEmpty() && percentageBasisPoints(draft.percentages[id].orEmpty()) == null,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal), modifier = Modifier.fillMaxWidth())
        "adjusted" -> OutlinedTextField(draft.adjustments[id].orEmpty(), { text -> draft.adjustments = draft.adjustments + (id to text.take(12)) },
            label = { Text(tf("Adjustment (%1\$s)", currency)) }, placeholder = { Text("0") },
            supportingText = { Text(t("e.g. 8 for an extra drink, -2 to pay less")) },
            enabled = !busy, singleLine = true, isError = adjustmentCents(draft.adjustments[id].orEmpty(), digits) == null,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal), modifier = Modifier.fillMaxWidth())
    }
    calc.shares.find { it.userId == id }?.let { Text(tf("To pay: %1\$s", Money.display(it.amountCents, currency))) }
}

@Composable
private fun MemberMealFields(draft: BillDraft, member: GroupMember, currency: String, digits: Int, busy: Boolean) {
    val id = member.id
    val value = draft.custom[id].orEmpty()
    OutlinedTextField(value, { text -> draft.custom = draft.custom + (id to text.take(12)) },
        label = { Text(if (draft.legacy) tf("Saved final share (%1\$s)", currency) else tf("Pretax amount · %1\$s", member.displayName)) },
        enabled = !busy, singleLine = true, isError = value.isNotEmpty() && Money.parse(value, true, digits) == null,
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal), modifier = Modifier.fillMaxWidth())
    if (draft.legacy || draft.receiptSplit) return
    BillTipFields(member, draft.tipRates[id] ?: "0", busy) { draft.tipRates = draft.tipRates + (id to it) }
}

@Composable
private fun BillTotals(draft: BillDraft, calc: BillCalculation, currency: String) {
    val mealTotals = calc.mealTotals
    if (calc.total != null && calc.amounts == null) Text(t("Tax and tip must be valid and smaller than the total."), color = MaterialTheme.colorScheme.error)
    if (draft.mode == "custom" && !draft.legacy && draft.receiptSplit) calc.amounts?.let { amounts ->
        Text(tf("Assigned before tax: %1\$s of %2\$s", Money.display(calc.assignedCents, currency), Money.display(amounts.subtotalCents, currency)))
        Text(t("Tax and tip are shared in proportion to each person's amount."), style = MaterialTheme.typography.bodyMedium)
    }
    if (draft.mode == "custom" && !draft.legacy && mealTotals != null) {
        Text(tf("Subtotal: %1\$s", Money.display(mealTotals.subtotal, currency)))
        Text(tf("Tax: %1\$s · Tip: %2\$s", Money.display(mealTotals.tax, currency), Money.display(mealTotals.tip, currency)))
    }
    when (draft.mode) {
        "percentage" -> {
            Text(tf("Assigned: %1\$s%% / 100.00%%", Money.format((calc.percentageValues.sumOf { it.second }).toLong())))
            Text(t("Enter 0–100% per member, with up to two decimals. Extra cents go to the largest fractional shares; ties use a fixed member order."), style = MaterialTheme.typography.bodyMedium)
            if (!calc.percentageComplete) Text(t("Enter every selected member's percentage. The percentages must total 100%."), color = MaterialTheme.colorScheme.error)
        }
        "adjusted" -> AdjustmentNotes(draft, calc)
    }
    calc.total?.let { Text(tf("Total: %1\$s", Money.display(it, currency)), fontWeight = FontWeight.Bold) }
}

@Composable
private fun AdjustmentNotes(draft: BillDraft, calc: BillCalculation) {
    Text(t("Adjustments are set aside first; the rest of the bill is split equally, then each member's adjustment is added back."),
        style = MaterialTheme.typography.bodyMedium)
    val total = calc.total
    if (total == null || draft.selected.isEmpty() || calc.adjustedComplete) return
    val problem = when {
        calc.adjustmentValues.size != draft.selected.size -> "Enter adjustments as amounts such as 8, -2.50 or leave them blank."
        calc.adjustmentValues.sumOf { it.second } > total -> "The added amounts are larger than the bill total."
        else -> "A deduction is larger than that member's equal share. Reduce it so every share is at least 0."
    }
    Text(t(problem), color = MaterialTheme.colorScheme.error)
}
