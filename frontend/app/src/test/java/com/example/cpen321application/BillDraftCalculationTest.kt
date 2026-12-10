package com.example.cpen321application

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Per-person results of the group bill editor for every split mode, including bills saved by older versions. */
class BillDraftCalculationTest {
    private val members = listOf(GroupMember("a", "Ann"), GroupMember("b", "Ben"), GroupMember("c", "Cat"))
    private val group = GroupExpenseSummary(ExpenseGroup("g", "Flat", "CAD"), members, 0, 0, emptyList(), emptyList())

    private fun newDraft(mode: String, amount: String = "10.00", setup: BillDraft.() -> Unit = {}) =
        BillDraft.from(group, null, "a", 2).apply {
            description = "Dinner"
            this.mode = mode
            this.amount = amount
            setup()
        }

    private fun BillCalculation.cents() = shares.associate { it.userId to it.amountCents }

    @Test fun equalSplitGivesRemainderCentsInAFixedOrder() {
        val calc = newDraft("equal").calculate(group, 2, null)
        assertTrue(calc.valid)
        assertEquals(mapOf("a" to 334L, "b" to 333L, "c" to 333L), calc.cents())
    }

    @Test fun equalSplitIgnoresTheInputsOfOtherModes() {
        val calc = newDraft("equal") {
            custom = mapOf("a" to "x")
            percentages = mapOf("a" to "x")
            adjustments = mapOf("a" to "x")
        }.calculate(group, 2, null)
        assertTrue(calc.valid)
        assertEquals(1000L, calc.shares.sumOf { it.amountCents })
    }

    @Test fun percentageSplitKeepsEachShareExact() {
        val calc = newDraft("percentage", "100.00") {
            percentages = mapOf("a" to "33.33", "b" to "33.33", "c" to "33.34")
        }.calculate(group, 2, null)
        assertTrue(calc.valid)
        assertTrue(calc.percentageComplete)
        assertEquals(mapOf("a" to 3333L, "b" to 3333L, "c" to 3334L), calc.cents())
    }

    @Test fun incompletePercentagesCannotBeSaved() {
        val calc = newDraft("percentage") {
            percentages = mapOf("a" to "50", "b" to "40", "c" to "")
        }.calculate(group, 2, null)
        assertFalse(calc.valid)
        assertFalse(calc.percentageComplete)
        assertEquals(9000, calc.percentageValues.sumOf { it.second })
        assertEquals(emptyList<BillShare>(), calc.shares)
    }

    @Test fun receiptTaxAndTipFollowEachPretaxAmount() {
        val calc = newDraft("custom", "24.00") {
            tax = "1.00"
            tip = "3.00"
            receiptSplit = true
            selected = listOf("a", "b")
            custom = mapOf("a" to "12.00", "b" to "8.00")
        }.calculate(group, 2, null)
        assertTrue(calc.valid)
        assertEquals(2000L, calc.assignedCents)
        assertEquals(BillAmounts(2400, 2000, 100, 300), calc.amounts)
        assertEquals(mapOf("a" to 1440L, "b" to 960L), calc.cents())
    }

    @Test fun receiptSplitNeedsPretaxAmountsThatMatchTheSubtotal() {
        val calc = newDraft("custom", "24.00") {
            tax = "1.00"
            tip = "3.00"
            receiptSplit = true
            selected = listOf("a", "b")
            custom = mapOf("a" to "12.00", "b" to "7.00")
        }.calculate(group, 2, null)
        assertFalse(calc.valid)
        assertEquals(emptyList<BillShare>(), calc.shares)
    }

    @Test fun mealSplitMatchesTheMealCalculation() {
        val calc = newDraft("custom", "") {
            selected = listOf("a", "b")
            custom = mapOf("a" to "20.00", "b" to "30.00")
            tipRates = mapOf("a" to "15", "b" to "10")
        }.calculate(group, 2, null)
        val meal = MealCalculation(listOf(MealMember("a", 2000, "15"), MealMember("b", 3000, "10")))
        val expected = requireNotNull(calculateMeal(meal))
        assertTrue(calc.valid)
        assertEquals(expected, calc.mealTotals)
        assertEquals(expected.shares, calc.shares)
        assertEquals(expected.total, calc.total)
    }

    @Test fun olderCustomBillReopensWithItsSavedShares() {
        val shares = listOf(BillShare("a", 1500), BillShare("b", 500))
        val bill = GroupBill("bill", "Groceries", 2000, "a", "custom", "", shares, revision = 3)
        val draft = BillDraft.from(group, bill, "a", 2)
        assertTrue(draft.legacy)
        assertEquals(mapOf("a" to "15.00", "b" to "5.00", "c" to ""), draft.custom)
        assertEquals(3, draft.expectedRevision)
        val calc = draft.calculate(group, 2, bill)
        assertTrue(calc.valid)
        assertEquals(mapOf("a" to 1500L, "b" to 500L), calc.cents())
    }

    @Test fun mealBillReopensWithItsRatesAndShares() {
        val meal = MealCalculation(listOf(MealMember("a", 2000, "15"), MealMember("b", 3000, "10")))
        val totals = requireNotNull(calculateMeal(meal))
        val bill = GroupBill("bill", "Dinner", totals.total, "a", "custom", "", totals.shares, customCalculation = meal)
        val draft = BillDraft.from(group, bill, "a", 2)
        assertFalse(draft.legacy)
        assertEquals(mapOf("a" to "20.00", "b" to "30.00", "c" to ""), draft.custom)
        assertEquals(mapOf("a" to "15", "b" to "10", "c" to "0"), draft.tipRates)
        val calc = draft.calculate(group, 2, bill)
        assertTrue(calc.valid)
        assertEquals(totals.shares, calc.shares)
    }

    @Test fun adjustedBillReopensButNewBillsCannotUseAdjustments() {
        val shares = listOf(BillShare("a", 1600, adjustmentCents = 800), BillShare("b", 600, adjustmentCents = -200),
            BillShare("c", 800, adjustmentCents = 0))
        val bill = GroupBill("bill", "Drinks", 3000, "a", "adjusted", "", shares)
        val calc = BillDraft.from(group, bill, "a", 2).calculate(group, 2, bill)
        assertTrue(calc.valid)
        assertTrue(calc.adjustedComplete)
        assertEquals(mapOf("a" to 1600L, "b" to 600L, "c" to 800L), calc.cents())
        assertFalse(newDraft("adjusted", "30.00").calculate(group, 2, null).valid)
    }

    @Test fun percentageBillReopensWithItsPercentages() {
        val shares = listOf(BillShare("a", 2500, 2500), BillShare("b", 7500, 7500))
        val bill = GroupBill("bill", "Rent", 10000, "b", "percentage", "", shares)
        val draft = BillDraft.from(group, bill, "a", 2)
        assertEquals(mapOf("a" to "25.00", "b" to "75.00", "c" to ""), draft.percentages)
        val calc = draft.calculate(group, 2, bill)
        assertTrue(calc.valid)
        assertEquals(mapOf("a" to 2500L, "b" to 7500L), calc.cents())
    }

    @Test fun billFromAReceiptStartsWithItsTotalsAndEveryMember() {
        val draft = BillDraft.from(group, null, "a", 2, BillPrefill("Bistro", "24.00", "1.00", "3.00"))
        assertEquals("Bistro", draft.description)
        assertEquals(listOf("24.00", "1.00", "3.00"), listOf(draft.amount, draft.tax, draft.tip))
        assertTrue(draft.receiptSplit)
        assertEquals("equal", draft.mode)
        assertEquals("a", draft.paidBy)
        assertEquals(listOf("a", "b", "c"), draft.selected)
    }

    @Test fun formerMemberKeepsTheSavedSplitWhenOnlyTheDescriptionChanges() {
        val shares = listOf(BillShare("a", 3000), BillShare("gone", 3000))
        val bill = GroupBill("bill", "Dinner", 6000, "gone", "equal", "", shares)
        val original = BillDraft.from(group, bill, "a", 2)
        val draft = BillDraft.from(group, bill, "a", 2).apply { description = "Team dinner" }
        assertTrue(draft.sameAllocation(original))
        val calc = draft.calculate(group, 2, bill)
        assertEquals(listOf("gone"), calc.missingParticipants)
        assertFalse(calc.valid)
        draft.selected = listOf("a")
        assertFalse(draft.sameAllocation(original))
    }

    @Test fun unknownSplitModeCannotBeSaved() {
        val calc = newDraft("weights").calculate(group, 2, null)
        assertFalse(calc.valid)
        assertEquals(1000L, calc.total)
    }
}
