package com.example.cpen321application

import org.json.JSONArray
import org.json.JSONObject

/** A single receipt item unit. Each unit has exactly one claimant or is unassigned. */
internal data class SplitItemUnit(
    val unitId: String,
    val description: String,
    val amountCents: Long,
    val ownerId: String?,
)

/** Authoritative session state returned by the Let's Go Dutch REST API. */
internal data class GroupSplitSession(
    val id: String,
    val groupId: String,
    val description: String,
    val amountCents: Long,
    val currency: String,
    val paidBy: String,
    val units: List<SplitItemUnit>,
    val status: String,
    val version: Int,
    val sequence: Long,
    val finalizedExpenseId: String?,
    val taxCents: Long = 0,
    val tipCents: Long = 0,
) {
    /** The items alone; tax and tip follow them when the split is finalized. */
    val subtotalCents: Long get() = amountCents - taxCents - tipCents
}

internal data class GroupSplitSnapshot(
    val groupId: String,
    val splitSessions: List<GroupSplitSession>,
)

internal data class SplitStartInput(
    val description: String,
    val paidBy: String,
    val units: List<SplitItemUnit>,
    val taxCents: Long = 0,
    val tipCents: Long = 0,
) {
    fun toJson(): JSONObject = JSONObject()
        .put("description", description)
        .put("paidBy", paidBy)
        .put("taxCents", taxCents)
        .put("tipCents", tipCents)
        .put("units", JSONArray(units.map { unit ->
            JSONObject().put("unitId", unit.unitId).put("description", unit.description).put("amountCents", unit.amountCents)
        }))
}

/**
 * REST client for Let's Go Dutch. Mutations are HTTP requests; Socket.IO delivers committed updates.
 */
internal object GroupLiveSplitApi {
    fun snapshot(token: String, groupId: String): GroupSplitSnapshot {
        val json = AccountApi.request("GET", "/api/groups/$groupId/snapshot", token = token)
        val sessions = json.optJSONArray("splitSessions") ?: JSONArray()
        return GroupSplitSnapshot(
            groupId = json.getString("groupId"),
            splitSessions = List(sessions.length()) { parseSession(sessions.getJSONObject(it)) },
        )
    }

    fun start(token: String, groupId: String, start: SplitStartInput, requestId: String): GroupSplitSession {
        val units = start.units
        require(units.isNotEmpty()) { "Add at least one receipt item unit." }
        val amountCents = units.sumOf { it.amountCents } + start.taxCents + start.tipCents
        val body = start.toJson().put("reviewed", true).put("requestId", requestId).put("amountCents", amountCents)
        return parseSession(AccountApi.request("POST", "/api/groups/$groupId/split-sessions", body, token)
            .getJSONObject("session"))
    }

    fun claim(token: String, sessionId: String, unitId: String, action: String): GroupSplitSession {
        val body = JSONObject().put("unitId", unitId).put("action", action)
        return parseSession(AccountApi.request("POST", "/api/split-sessions/$sessionId/claims", body, token)
            .getJSONObject("session"))
    }

    fun finalize(token: String, sessionId: String): GroupSplitSession =
        parseSession(AccountApi.request("POST", "/api/split-sessions/$sessionId/finalize", JSONObject(), token)
            .getJSONObject("session"))

    fun parseSession(json: JSONObject): GroupSplitSession {
        val units = json.getJSONArray("units")
        return GroupSplitSession(
            id = json.getString("id"),
            groupId = json.getString("groupId"),
            description = json.getString("description"),
            amountCents = json.getLong("amountCents"),
            currency = json.getString("currency"),
            paidBy = json.getString("paidBy"),
            units = List(units.length()) { index ->
                val unit = units.getJSONObject(index)
                SplitItemUnit(
                    unitId = unit.getString("unitId"),
                    description = unit.getString("description"),
                    amountCents = unit.getLong("amountCents"),
                    ownerId = unit.optString("ownerId").takeIf { it.isNotBlank() && it != "null" },
                )
            },
            status = json.getString("status"),
            version = json.getInt("version"),
            sequence = json.getLong("sequence"),
            finalizedExpenseId = json.optString("finalizedExpenseId").takeIf { it.isNotBlank() && it != "null" },
            taxCents = json.optLong("taxCents"),
            tipCents = json.optLong("tipCents"),
        )
    }
}

/** Each member's items with their share of tax and tip. Unclaimed items keep their share until someone claims them. */
internal fun splitAllocations(split: GroupSplitSession): Map<String, Long> {
    val items = split.units.groupBy { it.ownerId.orEmpty() }.mapValues { (_, units) -> units.sumOf { it.amountCents } }
    return proportionalShares(items, split.taxCents + split.tipCents)
}
