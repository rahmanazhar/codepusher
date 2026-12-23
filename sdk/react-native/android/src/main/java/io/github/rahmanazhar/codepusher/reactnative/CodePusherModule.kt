package io.github.rahmanazhar.codepusher.reactnative

import android.content.Context
import android.content.Intent
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import io.github.rahmanazhar.codepusher.CodePusher
import io.github.rahmanazhar.codepusher.Update
import java.io.File
import kotlin.concurrent.thread

class CodePusherModule(private val context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
    override fun getName() = "CodePusherNative"

    @ReactMethod
    fun checkForUpdate(promise: Promise) = background(promise) {
        instance(context).checkForUpdate()?.let { update ->
            Arguments.createMap().apply {
                putString("label", update.label)
                putString("packageHash", update.packageHash)
                putDouble("size", update.size.toDouble())
                putString("description", update.description)
                putBoolean("mandatory", update.mandatory)
                putString("downloadUrl", update.downloadUrl)
            }
        }
    }

    @ReactMethod
    fun download(update: ReadableMap, promise: Promise) = background(promise) {
        instance(context).download(
            Update(
                label = update.getString("label")!!,
                packageHash = update.getString("packageHash")!!,
                size = update.getDouble("size").toLong(),
                description = update.getString("description") ?: "",
                mandatory = update.getBoolean("mandatory"),
                downloadUrl = update.getString("downloadUrl")!!,
            ),
        )
        null
    }

    @ReactMethod
    fun notifyAppReady(promise: Promise) = background(promise) {
        instance(context).notifyAppReady()
        null
    }

    @ReactMethod
    fun getCurrentPackage(promise: Promise) = background(promise) {
        instance(context).currentPackage?.let { pkg ->
            Arguments.createMap().apply {
                putString("label", pkg.label)
                putString("packageHash", pkg.hash)
            }
        }
    }

    // React Native fixes the bundle path when it starts, so the simplest
    // reliable way to load a new bundle is to start the app process again.
    @ReactMethod
    fun restart() {
        instance(context).applyPending()
        val intent = context.packageManager.getLaunchIntentForPackage(context.packageName) ?: return
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
        context.startActivity(intent)
        Runtime.getRuntime().exit(0)
    }

    private fun background(promise: Promise, work: () -> Any?) {
        thread(name = "codepusher") {
            try {
                promise.resolve(work())
            } catch (e: Exception) {
                promise.reject("codepusher", e.message, e)
            }
        }
    }

    companion object {
        private var codePusher: CodePusher? = null

        /** Reads codepusher_server_url and codepusher_deployment_key from res/values/strings.xml. */
        @JvmStatic
        @Synchronized
        fun instance(context: Context): CodePusher = codePusher ?: run {
            val res = context.resources
            fun string(name: String): String {
                val id = res.getIdentifier(name, "string", context.packageName)
                check(id != 0) { "Add a $name string to res/values/strings.xml" }
                return res.getString(id)
            }
            CodePusher(context.applicationContext, string("codepusher_server_url"), string("codepusher_deployment_key"))
                .also {
                    it.launch()
                    codePusher = it
                }
        }

        /** Return this from getJSBundleFile() in MainApplication. Null means use the bundle in the APK. */
        @JvmStatic
        fun bundleFile(context: Context): String? =
            instance(context).currentPackageDir
                ?.let { File(it, "index.android.bundle") }
                ?.takeIf { it.exists() }
                ?.absolutePath
    }
}
