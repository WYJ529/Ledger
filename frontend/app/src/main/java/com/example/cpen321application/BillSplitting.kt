package com.example.cpen321application

import java.math.BigInteger

internal data class BillShare(val userId: String, val amountCents: Long, val percentageBasisPoints: Int? = null,
                              val adjustmentCents: Long? = null)

internal fun equalBillShares(totalCents: Long, memberIds: List<String>): List<BillShare> {
    require(totalCents in 1..Money.MAX_MINOR)
    require(memberIds.size in 1..100 && memberIds.distinct().size == memberIds.size)
    return allocateBillCents(totalCents, memberIds.sorted().associateWith { 1L }).map { (id, amount) -> BillShare(id, amount) }
}

/** Percentages have at most two decimals; 10,000 basis points represent 100%. */
internal fun percentageBasisPoints(text: String): Int? =
    Money.parse(text, allowZero = true)?.takeIf { it <= 10000 }?.toInt()

internal fun percentageBillShares(totalCents: Long, percentages: List<Pair<String, Int>>): List<BillShare> {
    require(totalCents in 1..Money.MAX_MINOR)
    require(percentages.size in 1..100)
    require(percentages.map { it.first }.distinct().size == percentages.size)
    require(percentages.all { it.second in 0..10000 } && percentages.sumOf { it.second } == 10000)
    val weights = percentages.sortedBy { it.first }.associate { it.first to it.second.toLong() }
    return allocateBillCents(totalCents, weights).map { (id, amount) -> BillShare(id, amount, weights.getValue(id).toInt()) }
}

/**
 * Mirrors the backend: adds tax and tip to each amount in proportion to it. Extra cents go to the largest
 * remainders; ties use ascending keys. A share of nothing leaves the amounts unchanged.
 */
internal fun proportionalShares(amounts: Map<String, Long>, extraCents: Long): Map<String, Long> {
    val extra = allocateBillCents(extraCents, amounts)
    return amounts.mapValues { (id, cents) -> cents + extra.getValue(id) }
}

internal fun allocateBillCents(total: Long, weights: Map<String, Long>): Map<String, Long> {
    // BigInteger keeps products exact even when two maximum-size amounts are multiplied.
    val denominator = weights.values.sum().toBigInteger()
    if (denominator == BigInteger.ZERO) return weights.mapValues { 0L }
    val products = weights.mapValues { (_, weight) -> total.toBigInteger() * weight.toBigInteger() }
    // Each quotient is at most total, already bounded by the amount policy.
    val shares = products.mapValues { (_, product) -> (product / denominator).toLong() }
    val remaining = (total - shares.values.sum()).toInt()
    val extra = products.entries.sortedWith(compareByDescending<Map.Entry<String, BigInteger>> { it.value % denominator }
        .thenBy { it.key }).take(remaining).map { it.key }.toSet()
    return shares.mapValues { (id, amount) -> amount + if (id in extra) 1 else 0 }
}

/** Amounts and shares derived from a [BillDraft]; [valid] says whether it can be saved. */
internal data class BillCalculation(
    val total: Long?, val amounts: BillAmounts?, val meal: MealCalculation?, val mealTotals: MealTotals?,
    val assignedCents: Long, val percentageValues: List<Pair<String, Int>>, val percentageComplete: Boolean,
    val adjustmentValues: List<Pair<String, Long>>, val adjustedComplete: Boolean,
    val missingParticipants: List<String>, val shares: List<BillShare>, val valid: Boolean,
)

internal data class ModeSplit(
    val total: Long?, val amounts: BillAmounts?, val shares: List<BillShare> = emptyList(),
    val savable: Boolean = true, val percentageComplete: Boolean = false, val adjustedComplete: Boolean = true,
    val meal: MealCalculation? = null, val mealTotals: MealTotals? = null, val assignedCents: Long = 0,
    val percentageValues: List<Pair<String, Int>> = emptyList(),
    val adjustmentValues: List<Pair<String, Long>> = emptyList(),
)

internal class SplitInput(val draft: BillDraft, val chosen: List<String>, val digits: Int, val bill: GroupBill?)

private val MODE_SPLITS: Map<String, (SplitInput) -> ModeSplit> = mapOf(
    "equal" to ::equalSplit,
    "percentage" to ::percentageSplit,
    "adjusted" to ::adjustedSplit,
    "custom" to ::customSplit,
)

internal fun BillDraft.calculate(summary: GroupExpenseSummary, digits: Int, bill: GroupBill?): BillCalculation {
    val memberIds = summary.members.map { it.id }
    val input = SplitInput(this, memberIds.filter { it in selected }, digits, bill)
    val split = MODE_SPLITS.getOrDefault(mode, ::unknownModeSplit)(input)
    val missing = selected.filter { it !in memberIds }
    return BillCalculation(
        split.total, split.amounts, split.meal, split.mealTotals, split.assignedCents,
        split.percentageValues, split.percentageComplete, split.adjustmentValues, split.adjustedComplete,
        missing, split.shares, isSavable(split, memberIds, missing),
    )
}

private fun BillDraft.isSavable(split: ModeSplit, memberIds: List<String>, missing: List<String>): Boolean = listOf(
    split.savable, split.amounts != null, description.trim().isNotEmpty(), paidBy in memberIds,
    selected.isNotEmpty(), missing.isEmpty(), split.shares.size == selected.size,
    split.shares.sumOf { it.amountCents } == split.total,
).all { it }

private fun unknownModeSplit(input: SplitInput): ModeSplit = finalTotalSplit(input).copy(savable = false)

internal fun finalTotalSplit(input: SplitInput): ModeSplit {
    val total = Money.parse(input.draft.amount, digits = input.digits)
    return ModeSplit(total, typedAmounts(input.draft, total, input.digits))
}

private fun typedAmounts(draft: BillDraft, total: Long?, digits: Int): BillAmounts? {
    val taxCents = Money.optional(draft.tax, digits)
    val tipCents = Money.optional(draft.tip, digits)
    if (total == null || taxCents == null || tipCents == null) return null
    return BillAmounts(total, total - taxCents - tipCents, taxCents, tipCents).takeIf { it.subtotalCents > 0 }
}

internal fun equalSplit(input: SplitInput): ModeSplit {
    val base = finalTotalSplit(input)
    val selected = input.draft.selected
    val shares = base.total?.takeIf { selected.isNotEmpty() }?.let { equalBillShares(it, selected) }
    return base.copy(shares = shares.orEmpty())
}

internal fun percentageSplit(input: SplitInput): ModeSplit {
    val draft = input.draft
    val base = finalTotalSplit(input)
    val values = input.chosen.withValues { percentageBasisPoints(draft.percentages[it].orEmpty()) }
    val complete = values.size == draft.selected.size && values.sumOf { it.second } == 10000
    val shares = base.total?.takeIf { complete }?.let { percentageBillShares(it, values) }
    return base.copy(shares = shares.orEmpty(), savable = complete, percentageComplete = complete, percentageValues = values)
}

internal fun adjustedSplit(input: SplitInput): ModeSplit {
    val draft = input.draft
    val base = finalTotalSplit(input)
    val values = input.chosen.withValues { adjustmentCents(draft.adjustments[it].orEmpty(), input.digits) }
    val everyoneTyped = values.isNotEmpty() && values.size == draft.selected.size
    val shares = base.total?.takeIf { everyoneTyped }?.let { adjustedBillShares(it, values) }
    val editingAdjustedBill = input.bill?.splitMode == "adjusted"
    return base.copy(shares = shares.orEmpty(), savable = shares != null && editingAdjustedBill,
        adjustedComplete = shares != null, adjustmentValues = values)
}

internal fun customSplit(input: SplitInput): ModeSplit {
    val draft = input.draft
    val members = input.chosen.withValues { Money.parse(draft.custom[it].orEmpty(), true, input.digits) }
        .map { (id, cents) -> MealMember(id, cents, draft.tipRates[id] ?: "0") }
    val assigned = members.sumOf { it.subtotalCents }
    if (!draft.usesFinalTotal) return mealSplit(draft, members).copy(assignedCents = assigned)
    val base = finalTotalSplit(input)
    val shares = if (draft.legacy) members.map { BillShare(it.userId, it.subtotalCents) } else receiptShares(members, base.amounts)
    return base.copy(shares = shares, assignedCents = assigned)
}

private fun mealSplit(draft: BillDraft, members: List<MealMember>): ModeSplit {
    val meal = MealCalculation(members).takeIf { members.size == draft.selected.size }
    val totals = meal?.let(::calculateMeal)
    return ModeSplit(totals?.total, totals?.amounts(), totals?.shares.orEmpty(), meal = meal, mealTotals = totals)
}

private fun MealTotals.amounts() = BillAmounts(total, subtotal, tax, tip)

private fun receiptShares(members: List<MealMember>, amounts: BillAmounts?): List<BillShare> {
    if (amounts == null || members.sumOf { it.subtotalCents } != amounts.subtotalCents) return emptyList()
    return proportionalShares(members.associate { it.userId to it.subtotalCents }, amounts.taxCents + amounts.tipCents)
        .map { (id, cents) -> BillShare(id, cents) }
}

internal fun <V : Any> List<String>.withValues(parse: (String) -> V?): List<Pair<String, V>> =
    mapNotNull { id -> parse(id)?.let { id to it } }
