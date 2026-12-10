package com.example.cpen321application

import java.security.MessageDigest
import java.time.DateTimeException
import java.time.LocalDate

private val earliestLedgerDate = LocalDate.of(1999, 1, 4)
private val isoDatePattern = Regex("[0-9]{4}-[0-9]{2}-[0-9]{2}")

/** Strict ISO dates; business callers choose their upper and optional lower bounds. */
internal fun validLedgerDate(value: String, through: LocalDate, from: LocalDate = earliestLedgerDate): Boolean {
    if (!isoDatePattern.matches(value)) return false
    val date = try { LocalDate.parse(value) } catch (_: DateTimeException) { return false }
    return date in maxOf(from, earliestLedgerDate)..through
}

internal data class LedgerFilterSnapshot(
    val month: String?,
    val kind: String,
    val query: String,
    val baseCurrency: String,
) {
    fun applyTo(records: List<LedgerRecord>): Pair<List<LedgerRecord>, LedgerSummary> {
        val filtered = records.filter { matches(it.input) }
            .sortedWith(compareByDescending<LedgerRecord> { it.input.date }.thenByDescending { it.createdAt })
        return filtered to LedgerDomain.summary(filtered, baseCurrency)
    }

    private fun matches(input: LedgerInput): Boolean =
        (month == null || input.date.startsWith(month)) &&
            (kind == "all" || input.kind == kind) &&
            (query.isBlank() || listOf(input.merchant, input.category, input.notes).any { it.contains(query, ignoreCase = true) })
}

internal object LedgerRequestRules {
    fun validateRate(rate: LedgerRate, requestedDate: String) {
        val requested = LocalDate.parse(requestedDate)
        val validDate = validLedgerDate(rate.date, requested, requested.minusDays(7))
        val validSource = rate.source.isNotBlank() && rate.source.length <= 160
        if (!validDate || !validSource) {
            throw LedgerException("The exchange service returned invalid rate details.")
        }
    }

    fun requireValid(input: LedgerInput) {
        val errors = LedgerDomain.validate(input)
        if (errors.isNotEmpty()) throw LedgerException(errors.values.joinToString(" "))
    }

    fun validateRequestId(requestId: String) {
        if (!Regex("^[A-Za-z0-9_-]{16,80}$").matches(requestId)) {
            throw LedgerException("Invalid save identifier. Reopen the form and retry.")
        }
    }

    fun validateFileName(fileName: String) {
        val forbiddenCharacter = fileName.any { it.code < 32 || it in "/\\" }
        if (fileName.isBlank() || fileName.length > 180 || forbiddenCharacter) {
            throw LedgerException("Choose a file with a valid name of at most 180 characters.")
        }
    }

    fun nextRevision(revision: Int): Int = try { Math.addExact(revision, 1) }
        catch (_: ArithmeticException) { throw LedgerException("This transaction cannot be edited further.") }

    fun inputFingerprint(input: LedgerInput) = fingerprint(listOf(input.kind, input.amount, input.currency,
        input.date, input.merchant, input.category, input.notes))

    fun fingerprint(parts: List<String>): String = MessageDigest.getInstance("SHA-256")
        .digest(parts.joinToString("") { "${it.length}:$it" }.toByteArray(Charsets.UTF_8))
        .joinToString("") { "%02x".format(it) }
}
