package io.github.rahmanazhar.codepusher

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.security.DigestInputStream
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.zip.ZipInputStream
import kotlin.concurrent.thread

/** An update offered by the server. */
data class Update(
    val label: String,
    val packageHash: String,
    val size: Long,
    val description: String,
    val mandatory: Boolean,
    val downloadUrl: String,
)

/** A package stored on the device. */
data class Package(val label: String, val hash: String)

class CodePusherException(message: String) : Exception(message)

/**
 * Downloads and installs packages from a codepusher server.
 *
 * Call [launch] once when the app starts, before reading anything from
 * [currentPackageDir]. Call [notifyAppReady] once the app has loaded the
 * package without trouble. If the app starts twice without that call, the
 * package is treated as broken and the previous one comes back.
 *
 * [checkForUpdate] and [download] block on network and disk, so call them
 * off the main thread.
 */
class CodePusher(
    serverUrl: String,
    val deploymentKey: String,
    /** The version of the installed binary, like 1.4.0. Releases target it. */
    val appVersion: String,
    storageDir: File,
) {
    /** Uses the app's versionName and internal storage. */
    constructor(context: Context, serverUrl: String, deploymentKey: String) : this(
        serverUrl,
        deploymentKey,
        @Suppress("DEPRECATION")
        context.packageManager.getPackageInfo(context.packageName, 0).versionName ?: "0.0.0",
        context.filesDir,
    )

    val serverUrl = serverUrl.trimEnd('/')
    private val root = File(storageDir, "codepusher")
    private val packagesDir = File(root, "packages")
    private val stateFile = File(root, "state.json")
    @Volatile private var state: State? = null

    /** Folder holding the active package, or null when the app should use what shipped in the binary. */
    val currentPackageDir: File?
        @Synchronized get() = requireState().current?.let { File(packagesDir, it.hash) }

    val currentPackage: Package?
        @Synchronized get() = requireState().current

    @Synchronized
    fun launch(): File? {
        if (state != null) return currentPackageDir
        var s = load()
        // A new binary from the store makes every downloaded package stale.
        if (s.binaryVersion != appVersion) s = State(s.clientId).also { it.binaryVersion = appVersion }
        state = s

        val bad = s.current
        if (s.unconfirmed && bad != null) {
            if (bad.hash !in s.failedHashes) s.failedHashes += bad.hash
            s.current = s.previous
            s.previous = null
            s.unconfirmed = false
            report(bad.label, "failed")
        }
        applyPendingLocked()
        save()
        packagesDir.listFiles()?.forEach { file ->
            if (file.name !in setOf(s.current?.hash, s.previous?.hash, s.pending?.hash)) file.deleteRecursively()
        }
        return currentPackageDir
    }

    /** Asks the server for an update. Returns null when there is nothing new. */
    fun checkForUpdate(): Update? {
        val (query, failed) = synchronized(this) {
            val s = requireState()
            val params = mutableMapOf("deploymentKey" to deploymentKey, "appVersion" to appVersion, "clientId" to s.clientId)
            s.current?.let { params["packageHash"] = it.hash }
            params.entries.joinToString("&") { "${it.key}=${URLEncoder.encode(it.value, "UTF-8")}" } to s.failedHashes.toSet()
        }
        val json = request(URL("$serverUrl/v1/update-check?$query")) { JSONObject(it.readBytes().toString(Charsets.UTF_8)) }

        if (json.optBoolean("runBinaryVersion")) {
            synchronized(this) {
                val s = requireState()
                s.current = null
                s.previous = null
                s.pending = null
                s.unconfirmed = false
                save()
            }
            return null
        }
        if (!json.optBoolean("updateAvailable")) return null
        val update = Update(
            label = json.getString("label"),
            packageHash = json.getString("packageHash"),
            size = json.getLong("size"),
            description = json.optString("description", ""),
            mandatory = json.optBoolean("mandatory"),
            downloadUrl = json.getString("downloadUrl"),
        )
        return if (update.packageHash in failed) null else update
    }

    /**
     * Downloads, checks and unpacks an update. It becomes active on the next
     * [launch], or right away if you call [applyPending].
     */
    fun download(update: Update) {
        requireState()
        val dir = File(packagesDir, update.packageHash)
        // A package folder only exists after its hash was checked, so it can be reused.
        if (!dir.exists()) {
            packagesDir.mkdirs()
            val zip = File(packagesDir, "${update.packageHash}.zip.tmp")
            val unpacked = File(packagesDir, "${update.packageHash}.tmp")
            try {
                val digest = MessageDigest.getInstance("SHA-256")
                request(URL(update.downloadUrl)) { input ->
                    zip.outputStream().use { DigestInputStream(input, digest).copyTo(it) }
                }
                if (digest.digest().toHex() != update.packageHash) {
                    throw CodePusherException("The downloaded package does not match its hash")
                }
                unpacked.deleteRecursively()
                unzip(zip, unpacked)
                if (!unpacked.renameTo(dir)) throw CodePusherException("Couldn't move the package into place")
            } finally {
                zip.delete()
                unpacked.deleteRecursively()
            }
        }
        synchronized(this) {
            requireState().pending = Package(update.label, update.packageHash)
            save()
        }
        report(update.label, "downloaded")
    }

    /**
     * Makes a downloaded update active now instead of on the next launch.
     * Only useful when the app can reload its content without restarting.
     */
    @Synchronized
    fun applyPending(): Boolean {
        requireState()
        return applyPendingLocked().also { if (it) save() }
    }

    /** Confirms the active package works. */
    fun notifyAppReady() {
        val label = synchronized(this) {
            val s = requireState()
            if (!s.unconfirmed) return
            s.unconfirmed = false
            s.previous = null
            save()
            s.current?.label
        } ?: return
        report(label, "installed")
    }

    private fun requireState() = state ?: throw IllegalStateException("Call launch() first")

    private fun applyPendingLocked(): Boolean {
        val s = requireState()
        val pending = s.pending ?: return false
        s.pending = null
        if (pending.hash in s.failedHashes) return false
        // Only a confirmed package is worth going back to.
        if (!s.unconfirmed) s.previous = s.current
        s.current = pending
        s.unconfirmed = true
        return true
    }

    private fun load(): State = try {
        State.fromJson(JSONObject(stateFile.readText()))
    } catch (e: Exception) {
        // No state yet, or a corrupt file: start over from the binary.
        val bytes = ByteArray(16).also { SecureRandom().nextBytes(it) }
        State(bytes.toHex())
    }

    private fun save() {
        root.mkdirs()
        val tmp = File(root, "state.json.tmp")
        tmp.writeText(requireState().toJson().toString())
        if (!tmp.renameTo(stateFile)) throw CodePusherException("Couldn't save state to $stateFile")
    }

    private fun unzip(zip: File, into: File) {
        into.mkdirs()
        val base = into.canonicalPath + File.separator
        ZipInputStream(zip.inputStream().buffered()).use { entries ->
            while (true) {
                val entry = entries.nextEntry ?: break
                val out = File(into, entry.name)
                if (!out.canonicalPath.startsWith(base)) {
                    throw CodePusherException("Package contains an unsafe path: ${entry.name}")
                }
                if (entry.isDirectory) {
                    out.mkdirs()
                } else {
                    out.parentFile?.mkdirs()
                    out.outputStream().use { entries.copyTo(it) }
                }
            }
        }
    }

    private fun <T> request(url: URL, body: String? = null, read: (java.io.InputStream) -> T): T {
        val conn = url.openConnection() as HttpURLConnection
        try {
            conn.connectTimeout = 15_000
            conn.readTimeout = 30_000
            if (body != null) {
                conn.requestMethod = "POST"
                conn.doOutput = true
                conn.setRequestProperty("content-type", "application/json")
                conn.outputStream.use { it.write(body.toByteArray()) }
            }
            if (conn.responseCode !in 200..299) {
                throw CodePusherException("Server answered ${conn.responseCode} for ${url.path}")
            }
            return conn.inputStream.use(read)
        } finally {
            conn.disconnect()
        }
    }

    // Reports only feed the release metrics, so failures are ignored.
    private fun report(label: String, status: String) {
        val body = JSONObject().put("deploymentKey", deploymentKey).put("label", label).put("status", status).toString()
        thread(isDaemon = true, name = "codepusher-report") {
            try {
                request(URL("$serverUrl/v1/report"), body) { }
            } catch (_: Exception) {
            }
        }
    }

    private class State(val clientId: String) {
        var binaryVersion: String? = null
        var current: Package? = null
        // The last package that was confirmed to work, kept so a bad update can be undone.
        var previous: Package? = null
        var pending: Package? = null
        var unconfirmed = false
        val failedHashes = mutableListOf<String>()

        fun toJson(): JSONObject = JSONObject()
            .put("clientId", clientId)
            .put("binaryVersion", binaryVersion)
            .put("current", current?.toJson())
            .put("previous", previous?.toJson())
            .put("pending", pending?.toJson())
            .put("unconfirmed", unconfirmed)
            .put("failedHashes", JSONArray(failedHashes))

        private fun Package.toJson() = JSONObject().put("label", label).put("hash", hash)

        companion object {
            fun fromJson(json: JSONObject) = State(json.getString("clientId")).apply {
                fun pkg(key: String) = json.optJSONObject(key)?.let { Package(it.getString("label"), it.getString("hash")) }
                binaryVersion = if (json.has("binaryVersion")) json.getString("binaryVersion") else null
                current = pkg("current")
                previous = pkg("previous")
                pending = pkg("pending")
                unconfirmed = json.optBoolean("unconfirmed")
                json.optJSONArray("failedHashes")?.let { list -> repeat(list.length()) { failedHashes += list.getString(it) } }
            }
        }
    }
}

private fun ByteArray.toHex() = joinToString("") { "%02x".format(it) }
