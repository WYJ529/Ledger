package com.example.cpen321application

internal data class MealMember(val userId: String, val subtotalCents: Long, val tipRate: String = "0")
internal data class MealCalculation(val members: List<MealMember>)
internal data class MealTotals(val subtotal: Long, val tax: Long, val tip: Long, val shares: List<BillShare>) {
    val total get() = subtotal + tax + tip
}
internal fun calculateMeal(input: MealCalculation): MealTotals? {
    if (input.members.size !in 1..100 || input.members.map { it.userId }.distinct().size != input.members.size) return null
    var subtotal = 0L
    var tax = 0L
    var tip = 0L
    val shares = input.members.sortedBy { it.userId }.map { member ->
        val gst = tipCents(member.subtotalCents, "5") ?: return null
        val gratuity = tipCents(member.subtotalCents, member.tipRate) ?: return null
        subtotal += member.subtotalCents
        tax += gst
        tip += gratuity
        BillShare(member.userId, member.subtotalCents + gst + gratuity)
    }
    return MealTotals(subtotal, tax, tip, shares).takeIf { it.subtotal > 0 && it.total <= Money.MAX_MINOR }
}

/** Percentage text to hundredths of a percent; round the resulting tip half up to cents. */
internal fun tipCents(subtotalCents: Long, percent: String): Long? {
    val basisPoints = percentageBasisPoints(percent) ?: return null
    if (subtotalCents !in 0..Money.MAX_MINOR) return null
    return (subtotalCents * basisPoints + 5_000) / 10_000
}

/** Signed adjustment such as "8", "+8" or "-2.50" in cents; blank means none. Null when unreadable. */
internal fun adjustmentCents(text: String, digits: Int = 2): Long? {
    val trimmed = text.trim().replace('−', '-')
    if (trimmed.isEmpty()) return 0L
    if (!Regex("[+-]?[0-9]+(\\.[0-9]+)?").matches(trimmed)) return null
    val unsigned = if (trimmed.first() in "+-") trimmed.substring(1) else trimmed
    val cents = Money.parse(unsigned, allowZero = true, digits = digits) ?: return null
    return if (trimmed.startsWith("-")) -cents else cents
}

internal fun adjustmentText(cents: Long, digits: Int = 2): String =
    if (cents == 0L) "" else Money.format(cents, digits)

internal fun adjustedBillShares(totalCents: Long, adjustments: List<Pair<String, Long>>): List<BillShare>? {
    require(totalCents in 1..Money.MAX_MINOR)
    require(adjustments.size in 1..100)
    require(adjustments.map { it.first }.distinct().size == adjustments.size)
    val sorted = adjustments.sortedBy { it.first }
    val pool = totalCents - sorted.sumOf { it.second }
    if (pool < 0) return null
    val allocations = allocateBillCents(pool, sorted.associate { it.first to 1L })
    val shares = sorted.map { (id, adjustment) ->
        BillShare(id, allocations.getValue(id) + adjustment, adjustmentCents = adjustment)
    }
    return shares.takeIf { it.all { share -> share.amountCents >= 0 } }
}
