package io.github.rahmanazhar.codepusher

import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okio.Buffer
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.file.Files
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

/** Stands in for the codepusher server's device routes. */
class FakeServer : AutoCloseable {
    private val server = MockWebServer()

    @Volatile var nextCheck: JSONObject = JSONObject().put("updateAvailable", false)
    @Volatile var lastQuery: Map<String, String> = emptyMap()
    val reports = CopyOnWriteArrayList<JSONObject>()
    private val packages = ConcurrentHashMap<String, ByteArray>()

    val url get() = server.url("/").toString().trimEnd('/')

    init {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val url = request.requestUrl!!
                val path = url.encodedPath
                return when {
                    path == "/v1/update-check" -> {
                        lastQuery = url.queryParameterNames.associateWith { url.queryParameter(it)!! }
                        MockResponse().setBody(nextCheck.toString())
                    }
                    path.startsWith("/v1/packages/") -> MockResponse().setBody(Buffer().write(packages.getValue(url.pathSegments.last())))
                    path == "/v1/report" -> {
                        reports += JSONObject(request.body.readUtf8())
                        MockResponse().setResponseCode(204)
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        server.start()
    }

    /** Makes the next update check offer a package with these files. */
    fun offer(label: String, files: Map<String, String>, mandatory: Boolean = false, fakeHash: String? = null): String {
        val bytes = ByteArrayOutputStream().also { out ->
            ZipOutputStream(out).use { zip ->
                files.forEach { (name, text) ->
                    zip.putNextEntry(ZipEntry(name))
                    zip.write(text.toByteArray())
                    zip.closeEntry()
                }
            }
        }.toByteArray()
        val hash = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
        packages[hash] = bytes
        nextCheck = JSONObject()
            .put("updateAvailable", true)
            .put("label", label)
            .put("packageHash", fakeHash ?: hash)
            .put("size", bytes.size)
            .put("description", "notes for $label")
            .put("mandatory", mandatory)
            .put("downloadUrl", "$url/v1/packages/$hash")
        return hash
    }

    fun waitForReports(count: Int) {
        repeat(100) { if (reports.size >= count) return@repeat else Thread.sleep(20) }
        assertEquals(count, reports.size)
    }

    override fun close() = server.shutdown()
}

class CodePusherTest {
    private lateinit var server: FakeServer
    private lateinit var storage: File

    /** What happens across an app restart: a fresh object reading the same storage. */
    private fun restart(appVersion: String = "1.0.0") =
        CodePusher("${server.url}/", "dep-key", appVersion, storage).also { it.launch() }

    private fun CodePusher.installAndConfirm(label: String, files: Map<String, String>): CodePusher {
        server.offer(label, files)
        download(checkForUpdate()!!)
        return restart().also { it.notifyAppReady() }
    }

    @Before
    fun setUp() {
        server = FakeServer()
        storage = Files.createTempDirectory("codepusher-test").toFile()
    }

    @After
    fun tearDown() {
        server.close()
        storage.deleteRecursively()
    }

    @Test
    fun freshInstallRunsTheBinaryAndKeepsAStableClientId() {
        val app = restart()
        assertNull(app.currentPackageDir)
        assertNull(app.checkForUpdate())
        val clientId = server.lastQuery.getValue("clientId")
        assertEquals(32, clientId.length)
        assertEquals("dep-key", server.lastQuery["deploymentKey"])
        assertEquals("1.0.0", server.lastQuery["appVersion"])
        assertFalse(server.lastQuery.containsKey("packageHash"))

        restart().checkForUpdate()
        assertEquals(clientId, server.lastQuery["clientId"])
    }

    @Test
    fun updateDownloadsNowAndActivatesOnNextLaunch() {
        val app = restart()
        val hash = server.offer("v1", mapOf("config/flags.json" to """{"newCheckout":true}"""), mandatory = true)
        val update = app.checkForUpdate()!!
        assertEquals("v1", update.label)
        assertTrue(update.mandatory)
        assertEquals("notes for v1", update.description)
        app.download(update)
        assertNull(app.currentPackageDir)

        val next = restart()
        assertEquals("v1", next.currentPackage?.label)
        assertEquals("""{"newCheckout":true}""", File(next.currentPackageDir, "config/flags.json").readText())
        next.notifyAppReady()
        server.waitForReports(2)
        assertEquals(listOf("downloaded", "installed"), server.reports.map { it.getString("status") })
        assertEquals("dep-key", server.reports.last().getString("deploymentKey"))

        server.nextCheck = JSONObject().put("updateAvailable", false)
        val third = restart()
        third.checkForUpdate()
        assertEquals(hash, server.lastQuery["packageHash"])
        assertEquals("v1", third.currentPackage?.label)
    }

    @Test
    fun unconfirmedPackageIsRolledBackAndNotOfferedAgain() {
        val app = restart()
        val hash = server.offer("v1", mapOf("a.txt" to "one"))
        app.download(app.checkForUpdate()!!)
        assertEquals("v1", restart().currentPackage?.label)

        // Started again without notifyAppReady, as if the app crashed.
        val recovered = restart()
        assertNull(recovered.currentPackageDir)
        server.waitForReports(2)
        assertTrue(server.reports.any { it.getString("status") == "failed" })
        assertFalse(File(storage, "codepusher/packages/$hash").exists())
        assertNull(recovered.checkForUpdate())
    }

    @Test
    fun failedUpdateGoesBackToLastConfirmedPackage() {
        val app = restart().installAndConfirm("v1", mapOf("a.txt" to "one"))
        server.offer("v2", mapOf("a.txt" to "two"))
        app.download(app.checkForUpdate()!!)
        assertEquals("v2", restart().currentPackage?.label)

        val recovered = restart()
        assertEquals("v1", recovered.currentPackage?.label)
        assertEquals("one", File(recovered.currentPackageDir, "a.txt").readText())
    }

    @Test
    fun applyPendingSwitchesWithoutRestart() {
        val app = restart()
        server.offer("v1", mapOf("a.txt" to "one"))
        app.download(app.checkForUpdate()!!)
        assertTrue(app.applyPending())
        assertEquals("v1", app.currentPackage?.label)
        assertFalse(app.applyPending())
    }

    @Test
    fun runBinaryVersionDropsTheInstalledPackage() {
        val app = restart().installAndConfirm("v1", mapOf("a.txt" to "one"))
        server.nextCheck = JSONObject().put("updateAvailable", false).put("runBinaryVersion", true)
        assertNull(app.checkForUpdate())
        assertNull(app.currentPackageDir)
        assertNull(restart().currentPackageDir)
    }

    @Test
    fun newBinaryVersionClearsOldPackages() {
        restart().installAndConfirm("v1", mapOf("a.txt" to "one"))
        val upgraded = restart(appVersion = "1.1.0")
        assertNull(upgraded.currentPackageDir)
        assertEquals(0, File(storage, "codepusher/packages").listFiles()!!.size)
    }

    @Test
    fun packageWithWrongHashIsRefused() {
        val app = restart()
        server.offer("v1", mapOf("a.txt" to "one"), fakeHash = "f".repeat(64))
        val update = app.checkForUpdate()!!
        assertThrows(CodePusherException::class.java) { app.download(update) }
        assertFalse(app.applyPending())
    }

    @Test
    fun packageThatWritesOutsideItsFolderIsRefused() {
        val app = restart()
        server.offer("v1", mapOf("../escape.txt" to "bad"))
        val update = app.checkForUpdate()!!
        assertThrows(CodePusherException::class.java) { app.download(update) }
        assertFalse(File(storage, "codepusher/packages/escape.txt").exists())
    }

    @Test
    fun everythingNeedsLaunchFirst() {
        val app = CodePusher(server.url, "dep-key", "1.0.0", storage)
        assertThrows(IllegalStateException::class.java) { app.currentPackageDir }
    }
}
