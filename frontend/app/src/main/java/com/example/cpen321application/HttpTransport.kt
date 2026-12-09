package com.example.cpen321application

import org.json.JSONException
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URI
import java.net.URISyntaxException

private val successfulStatus = 200..299

internal data class HttpPolicy(
    val connectTimeoutMs: Int,
    val readTimeoutMs: Int,
    val successLimitBytes: Int? = null,
    val errorLimitBytes: Int? = null,
)

internal data class HttpResponse(val status: Int, val text: String) {
    val successful: Boolean get() = status in successfulStatus
    fun jsonOrEmpty(): JSONObject = try { JSONObject(text) } catch (_: JSONException) { JSONObject() }
}

internal class ResponseTooLargeException : IOException("The service response is too large.")

/** Shared transport only; callers retain their own response and error contracts. */
internal object HttpTransport {
    fun open(baseUrl: String, path: String): HttpURLConnection {
        val uri = try { URI(baseUrl.trimEnd('/') + path) }
        catch (e: URISyntaxException) { throw IllegalArgumentException("The backend address is not configured correctly.", e) }
        require(!uri.host.isNullOrBlank() && uri.userInfo == null &&
            (uri.scheme == "https" || (BuildConfig.DEBUG && uri.scheme == "http"))) {
            "Configure a valid HTTPS backend address."
        }
        return uri.toURL().openConnection() as HttpURLConnection
    }

    fun request(connection: HttpURLConnection, method: String, body: JSONObject?, token: String?, policy: HttpPolicy): HttpResponse {
        try {
            connection.connectTimeout = policy.connectTimeoutMs
            connection.readTimeout = policy.readTimeoutMs
            connection.instanceFollowRedirects = false
            connection.requestMethod = method
            connection.setRequestProperty("Accept", "application/json")
            if (token != null) connection.setRequestProperty("Authorization", "Bearer $token")
            if (body != null) {
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                val payload = body.toString().toByteArray(Charsets.UTF_8)
                connection.setFixedLengthStreamingMode(payload.size)
                connection.outputStream.use { it.write(payload) }
            }
            return connection.readHttpResponse(policy)
        } finally { connection.disconnect() }
    }
}

internal fun HttpURLConnection.readHttpResponse(policy: HttpPolicy): HttpResponse {
    val status = responseCode
    val text = if (status in successfulStatus) {
        inputStream?.use { it.readBody(policy.successLimitBytes, truncate = false) }
    } else {
        errorStream?.use { it.readBody(policy.errorLimitBytes, truncate = true) }
    }
    return HttpResponse(status, text.orEmpty())
}

private fun InputStream.readBody(limit: Int?, truncate: Boolean): String {
    val output = ByteArrayOutputStream()
    val buffer = ByteArray(8192)
    while (true) {
        val length = if (truncate && limit != null) minOf(buffer.size, limit - output.size()) else buffer.size
        if (length == 0) break
        val read = read(buffer, 0, length)
        if (read < 0) break
        if (limit != null && read > limit - output.size()) throw ResponseTooLargeException()
        output.write(buffer, 0, read)
    }
    return output.toString("UTF-8")
}

internal fun InputStream.copyBounded(output: OutputStream, maxBytes: Long, tooLargeMessage: String) {
    val buffer = ByteArray(8192)
    var total = 0L
    while (true) {
        val count = read(buffer)
        if (count < 0) break
        total += count
        require(total <= maxBytes) { tooLargeMessage }
        output.write(buffer, 0, count)
    }
}
