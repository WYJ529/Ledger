package com.example.cpen321application

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CancellationException
import org.json.JSONException
import java.io.IOException

/** The backend rejected a request; [message] is written for the user. */
internal class ApiException(val status: Int, message: String, val retryAfterSeconds: Int? = null) : Exception(message)

/** Account routes never use 404 for invalid credentials or an unknown account. */
internal fun apiErrorMessage(status: Int, path: String, serverMessage: String): String {
    val accountRoute = path in setOf(
        "/api/auth/register", "/api/auth/login", "/api/auth/google",
        "/api/auth/google/register", "/api/auth/google/link", "/api/auth/logout", "/api/users/me",
    )
    if (status == 404 && accountRoute) {
        return "Account sign-in and registration are unavailable on this server. Check the server address or restart the updated Ledger backend."
    }
    return serverMessage.ifBlank { tf("Request failed (HTTP %1\$d).", status) }
}

/**
 * Runs [block] and passes the failures a request is expected to have (an HTTP error, a lost connection,
 * a malformed response or rejected input) to [onFailure]. Cancellation and programming errors still propagate.
 */
internal inline fun handleRequestFailures(onFailure: (Exception) -> Unit, block: () -> Unit) {
    try { block() }
    catch (e: CancellationException) { throw e }
    catch (e: ApiException) { onFailure(e) }
    catch (e: IOException) { onFailure(e) }
    catch (e: JSONException) { onFailure(e) }
    catch (e: IllegalArgumentException) { onFailure(e) }
    catch (e: IllegalStateException) { onFailure(e) }
    catch (e: LedgerException) { onFailure(e) }
    catch (e: SecurityException) { onFailure(e) }
    catch (e: androidx.credentials.exceptions.GetCredentialException) { onFailure(e) }
    catch (e: com.google.android.libraries.identity.googleid.GoogleIdTokenParsingException) { onFailure(e) }
}

/** One UI action at a time. Cancellation propagates and always releases the busy state. */
internal class RequestState(initialError: String? = null) {
    var working by mutableStateOf(false)
        private set
    var error by mutableStateOf(initialError)

    suspend fun run(
        onExpired: (() -> Unit)? = null,
        onFailure: suspend (Exception) -> Unit = { error = it.message },
        action: suspend () -> Unit,
    ) {
        if (working) return
        working = true
        error = null
        try {
            handleRequestFailures({ failure ->
                if (failure is ApiException && failure.status == 401 && onExpired != null) onExpired()
                else onFailure(failure)
            }) { action() }
        } finally { working = false }
    }
}
