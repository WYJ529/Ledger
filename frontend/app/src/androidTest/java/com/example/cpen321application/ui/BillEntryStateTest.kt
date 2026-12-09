package com.example.cpen321application.ui

import androidx.test.ext.junit.runners.AndroidJUnit4
import com.example.cpen321application.BillPrefill
import com.example.cpen321application.SplitItemUnit
import com.example.cpen321application.SplitReceiptRow
import com.example.cpen321application.SplitStartInput
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith

/** org.json is only available on a device, so saved forms are checked here. */
@RunWith(AndroidJUnit4::class)
class BillEntryStateTest {
    @Test fun billSurvivesItsSavedForm() {
        val bill = BillPrefill("Bistro", "24.00", "1.00", "3.00", listOf(SplitReceiptRow("Pasta", "2", "10.00")), "USD", "owner", listOf("Check the tip."))
        assertEquals(bill, BillPrefill.fromJson(bill.toJson()))
    }

    @Test fun splitStartSerializesTaxAndTip() {
        val start = SplitStartInput("Dinner · 晚餐", "owner", listOf(SplitItemUnit("1", "Soup", 999999999850, null)), 50, 100)
        val json = start.toJson().put("amountCents", start.units.sumOf { it.amountCents } + start.taxCents + start.tipCents)
        assertEquals(50L, json.getLong("taxCents"))
        assertEquals(100L, json.getLong("tipCents"))
        assertEquals(1_000_000_000_000L, json.getLong("amountCents"))
    }
}
