package com.example.cpen321application.integration

import com.example.cpen321application.parseSplitUpdate
import com.example.cpen321application.isGroupChange
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class GroupSplitProtocolTest {
    @Test fun groupChangesAcceptObjectsAndStringsButIgnoreMalformedOrUnrelatedEvents() {
        val event = JSONObject().put("groupId", "group-1").put("type", "expense-added")
        assertTrue(isGroupChange(event, "group-1"))
        assertTrue(isGroupChange(event.toString(), "group-1"))
        for (raw in listOf(null, 42, "{", JSONObject(), event.put("groupId", "other"))) {
            assertFalse(isGroupChange(raw, "group-1"))
        }
    }

    private fun envelope() = JSONObject("""{
        "event": {"groupId":"group-1","sessionId":"split-1","sequence":2},
        "session": {"id":"split-1","groupId":"group-1","description":"Dinner",
          "amountCents":100,"currency":"CAD","paidBy":"owner","units":[],
          "status":"open","version":1,"sequence":2,"finalizedExpenseId":null}
    }""")

    @Test fun parsesObjectAndStringEventsWithMatchingIdentityAndSequence() {
        val parsed = parseSplitUpdate(envelope(), "group-1")!!
        assertEquals("split-1", parsed.id)
        assertEquals(2L, parsed.sequence)
        assertEquals(parsed, parseSplitUpdate(envelope().toString(), "group-1"))
    }

    @Test fun ignoresMalformedAndUnrelatedEvents() {
        for (raw in listOf(null, 42, "{", JSONObject(), envelope().put("session", JSONObject()))) {
            assertNull(parseSplitUpdate(raw, "group-1"))
        }
        assertNull(parseSplitUpdate(envelope(), "other"))
        for ((field, value) in listOf("groupId" to "other", "sessionId" to "wrong", "sequence" to 3)) {
            val invalid = envelope()
            invalid.getJSONObject("event").put(field, value)
            assertNull(parseSplitUpdate(invalid, "group-1"))
        }
    }
}
