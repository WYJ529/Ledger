package com.example.cpen321application

import org.json.JSONArray
import org.json.JSONObject

internal data class ExpenseGroup(val id: String, val name: String, val currency: String,
    val description: String = "", val ownerId: String = "", val memberCount: Int = 0)
internal data class GroupMember(val id: String, val displayName: String, val role: String = "member")
internal data class GroupBill(
    val id: String, val description: String, val amountCents: Long, val paidBy: String,
    val splitMode: String, val createdAt: String, val shares: List<BillShare>,
    val canEdit: Boolean = false, val revision: Int = 0,
    val subtotalCents: Long = amountCents, val taxCents: Long = 0, val tipCents: Long = 0,
    val customCalculation: MealCalculation? = null,
    val personalInput: LedgerInput? = null,
    val importedByMe: Boolean = false,
    val canDelete: Boolean = canEdit,
)
internal data class GroupExpenseSummary(
    val group: ExpenseGroup, val members: List<GroupMember>, val totalCents: Long,
    val expenseCount: Int, val memberShares: List<BillShare>, val expenses: List<GroupBill>,
)
internal data class BillAmounts(val totalCents: Long, val subtotalCents: Long = totalCents,
    val taxCents: Long = 0, val tipCents: Long = 0)
internal data class BillSubmission(val description: String, val paidBy: String, val splitMode: String,
    val shares: List<BillShare>, val amounts: BillAmounts, val meal: MealCalculation? = null,
    /** Decimal places of the group currency: 0 for JPY and KRW. */
    val digits: Int = 2)

internal interface GroupExpenseReader {
    fun groups(token: String): List<ExpenseGroup>
    fun summary(token: String, groupId: String): GroupExpenseSummary
    fun openSplits(token: String, groupId: String): List<GroupSplitSession> = emptyList()
}

internal object GroupExpenseApi : GroupExpenseReader {
    override fun groups(token: String): List<ExpenseGroup> {
        val items = AccountApi.request("GET", "/api/groups", token = token).getJSONArray("groups")
        return List(items.length()) { parseExpenseGroup(items.getJSONObject(it)) }
    }

    override fun summary(token: String, groupId: String): GroupExpenseSummary {
        return parseGroupSummary(AccountApi.request("GET", "/api/groups/$groupId/summary", token = token))
    }

    override fun openSplits(token: String, groupId: String): List<GroupSplitSession> =
        GroupLiveSplitApi.snapshot(token, groupId).splitSessions.filter { it.status != "finalized" }

    fun addBill(token: String, groupId: String, input: BillSubmission, requestId: String) {
        val body = billBody(input).put("requestId", requestId)
        AccountApi.request("POST", "/api/groups/$groupId/expenses", body, token)
    }

    fun updateDescription(token: String, groupId: String, billId: String, description: String, revision: Int) {
        val body = JSONObject().put("description", description).put("revision", revision)
        AccountApi.request("PUT", "/api/groups/$groupId/expenses/$billId", body, token)
    }

    fun updateBill(token: String, groupId: String, billId: String, input: BillSubmission, revision: Int) {
        val body = billBody(input).put("revision", revision)
        AccountApi.request("PUT", "/api/groups/$groupId/expenses/$billId", body, token)
    }

    /** Only the creator or group owner may delete; a stale [revision] returns 409. */
    fun deleteBill(token: String, groupId: String, billId: String, revision: Int) {
        AccountApi.request("DELETE", "/api/groups/$groupId/expenses/$billId?revision=$revision", token = token)
    }

    private fun billBody(input: BillSubmission): JSONObject {
        val amounts = input.amounts
        return JSONObject().put("description", input.description)
            .put("amount", Money.format(amounts.totalCents, input.digits))
            .put("customCalculation", input.meal?.toJson(input.digits) ?: JSONObject.NULL)
            .put("subtotal", Money.format(amounts.subtotalCents, input.digits))
            .put("tax", Money.format(amounts.taxCents, input.digits))
            .put("tip", Money.format(amounts.tipCents, input.digits))
            .put("paidBy", input.paidBy).put("splitMode", input.splitMode)
            .put("shares", JSONArray(input.shares.map { shareJson(it, input) }))
    }

    // Each mode sends only what the server recomputes the share from.
    private fun shareJson(share: BillShare, input: BillSubmission): JSONObject {
        val item = JSONObject().put("userId", share.userId)
        return when (input.splitMode) {
            "percentage" -> item.put("percentage", Money.format(requireNotNull(share.percentageBasisPoints).toLong()))
            "adjusted" -> {
                val adjustment = adjustmentText(requireNotNull(share.adjustmentCents), input.digits)
                item.put("adjustment", adjustment.ifEmpty { "0" })
            }
            else -> item.put("amount", Money.format(share.amountCents, input.digits))
        }
    }
}

private fun MealCalculation.toJson(digits: Int): JSONObject {
    val people = members.map {
        JSONObject().put("userId", it.userId).put("subtotal", Money.format(it.subtotalCents, digits))
            .put("tipRate", it.tipRate)
    }
    return JSONObject().put("members", JSONArray(people))
}

internal data class GroupInvitationLink(val link: String, val expiresAt: String)
internal data class CreatedGroup(val group: ExpenseGroup, val invitation: GroupInvitationLink)
internal data class InvitationPreview(val group: ExpenseGroup, val inviterName: String, val expiresAt: String, val alreadyMember: Boolean)

internal object GroupManagementApi {
    fun create(token: String, name: String, description: String, currency: String, requestId: String): CreatedGroup {
        val json = AccountApi.request("POST", "/api/groups", JSONObject().put("name", name).put("description", description)
            .put("currency", currency).put("requestId", requestId), token)
        return CreatedGroup(parseExpenseGroup(json.getJSONObject("group")), parseInvitation(json.getJSONObject("invitation")))
    }
    fun invite(token: String, groupId: String): GroupInvitationLink = parseInvitation(
        AccountApi.request("POST", "/api/groups/$groupId/invitations", token = token).getJSONObject("invitation"))
    fun rename(token: String, groupId: String, name: String) {
        AccountApi.request("PUT", "/api/groups/$groupId/name", JSONObject().put("name", name), token)
    }
    fun delete(token: String, groupId: String) { AccountApi.request("DELETE", "/api/groups/$groupId", token = token) }
    fun leave(token: String, groupId: String): Boolean =
        AccountApi.request("POST", "/api/groups/$groupId/leave", token = token).getBoolean("deleted")
    fun removeMember(token: String, groupId: String, memberId: String) {
        AccountApi.request("DELETE", "/api/groups/$groupId/members/$memberId", token = token)
    }
    fun preview(token: String, invitationToken: String): InvitationPreview {
        val json = AccountApi.request("GET", "/api/groups/invitations/$invitationToken", token = token)
        return InvitationPreview(parseExpenseGroup(json.getJSONObject("group")), json.getString("inviterName"),
            json.getString("expiresAt"), json.getBoolean("alreadyMember"))
    }
    fun accept(token: String, invitationToken: String): ExpenseGroup = parseExpenseGroup(
        AccountApi.request("POST", "/api/groups/invitations/$invitationToken/accept", token = token).getJSONObject("group"))
    private fun parseInvitation(json: JSONObject) = GroupInvitationLink(json.getString("link"), json.getString("expiresAt"))
}

internal fun parseExpenseGroup(json: JSONObject) = ExpenseGroup(json.getString("id"), json.getString("name"), json.getString("currency"),
    json.optString("description"), json.optString("ownerId"), json.optInt("memberCount"))

/** Reads `GET /api/groups/{groupId}/summary`; amounts in a custom meal use the group currency's decimals. */
internal fun parseGroupSummary(json: JSONObject): GroupExpenseSummary {
    val group = json.getJSONObject("group")
    val digits = Money.digits(group.getString("currency"))
    val members = group.getJSONArray("members")
    val expenses = json.getJSONArray("expenses")
    return GroupExpenseSummary(
        parseExpenseGroup(group),
        List(members.length()) { parseMember(members.getJSONObject(it)) },
        json.getLong("totalCents"), json.getInt("expenseCount"), parseShares(json.getJSONArray("memberShares")),
        List(expenses.length()) { parseBill(expenses.getJSONObject(it), digits) },
    )
}

private fun parseMember(json: JSONObject) =
    GroupMember(json.getString("id"), json.getString("displayName"), json.optString("role", "member"))

private fun parseBill(bill: JSONObject, digits: Int): GroupBill {
    val amountCents = bill.getLong("amountCents")
    return GroupBill(
        bill.getString("id"), bill.getString("description"), amountCents, bill.getString("paidBy"),
        bill.getString("splitMode"), bill.getString("createdAt"), parseShares(bill.getJSONArray("shares")),
        bill.optBoolean("canEdit"), bill.optInt("revision"),
        bill.optLong("subtotalCents", amountCents), bill.optLong("taxCents"), bill.optLong("tipCents"),
        parseMeal(bill.optJSONObject("customCalculation"), digits),
        bill.optJSONObject("personalEntry")?.optJSONObject("input")?.let(LedgerDatabase::inputFromJson),
        bill.optBoolean("importedByMe"), bill.optBoolean("canDelete", bill.optBoolean("canEdit")),
    )
}

private fun parseMeal(json: JSONObject?, digits: Int): MealCalculation? {
    if (json == null) return null
    val members = json.getJSONArray("members")
    // Preserve historical extra-tax bills as saved final shares until explicitly recalculated.
    if ((0 until members.length()).any { Money.parse(members.getJSONObject(it).optString("extraTaxRate", "0"), true) != 0L }) return null
    return MealCalculation(List(members.length()) { index ->
        val member = members.getJSONObject(index)
        val subtotal = Money.parse(member.getString("subtotal"), true, digits)!!
        MealMember(member.getString("userId"), subtotal, member.optString("tipRate", json.optString("tipRate", "0")))
    })
}

private fun parseShares(items: JSONArray) = List(items.length()) { parseShare(items.getJSONObject(it)) }

private fun parseShare(share: JSONObject) = BillShare(
    share.getString("userId"), share.getLong("amountCents"),
    share.optLongOrNull("percentageBasisPoints")?.toInt(), share.optLongOrNull("adjustmentCents"),
)

private fun JSONObject.optLongOrNull(key: String): Long? = if (isNull(key)) null else getLong(key)
