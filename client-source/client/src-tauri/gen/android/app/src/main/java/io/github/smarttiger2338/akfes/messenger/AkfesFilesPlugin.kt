package io.github.smarttiger2338.akfes.messenger

import android.app.Activity
import android.content.ContentResolver
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import android.util.Base64
import androidx.activity.result.ActivityResult
import androidx.appcompat.app.AppCompatActivity
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.OutputStream
import java.util.concurrent.Executors

@TauriPlugin
class AkfesFilesPlugin(private val host: Activity) : Plugin(host) {
    private companion object {
        const val MAX_FILE_BYTES = 25 * 1024 * 1024
        const val CHUNK_BYTES = 512 * 1024
        const val MAX_ENCODED_CHUNK = ((CHUNK_BYTES + 2) / 3) * 4
    }

    private data class PendingDocument(
        val uri: Uri,
        val output: OutputStream,
        var bytesWritten: Int = 0,
    )

    private val writes = Executors.newSingleThreadExecutor()
    private val resolver = host.applicationContext.contentResolver
    // The picker belongs to the UI thread. The document stream belongs to the writer.
    private var picker: Invoke? = null
    private var document: PendingDocument? = null

    @Command
    fun beginSave(invoke: Invoke) {
        val args = invoke.getArgs()
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = args.getString("mimeType")
            putExtra(Intent.EXTRA_TITLE, args.getString("fileName"))
            addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
        }
        host.runOnUiThread {
            if (picker != null || host.isFinishing || host.isDestroyed) {
                invoke.reject("파일 저장 화면을 열 수 없습니다.")
                return@runOnUiThread
            }
            picker = invoke
            try {
                startActivityForResult(invoke, intent, "documentCreated")
            } catch (_: Exception) {
                picker = null
                invoke.reject("파일 저장 화면을 열 수 없습니다.")
            }
        }
    }

    @ActivityCallback
    fun documentCreated(invoke: Invoke, result: ActivityResult) {
        if (picker?.id != invoke.id) return
        picker = null
        if (result.resultCode == Activity.RESULT_CANCELED) {
            invoke.resolve(JSObject().put("selected", false))
            return
        }
        val uri = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || uri == null || uri.scheme != ContentResolver.SCHEME_CONTENT) {
            invoke.reject("파일을 저장할 위치를 확인할 수 없습니다.")
            return
        }
        writes.execute {
            try {
                val output = resolver.openOutputStream(uri, "w") ?: error("No output stream")
                document = PendingDocument(uri, output)
                invoke.resolve(JSObject().put("selected", true))
            } catch (_: Exception) {
                deletePartial(uri)
                invoke.reject("선택한 위치에 파일을 만들 수 없습니다.")
            }
        }
    }

    @Command
    fun writeChunk(invoke: Invoke) = writes.execute {
        val pending = document
        if (pending == null) {
            invoke.reject("저장할 파일이 열려 있지 않습니다.")
            return@execute
        }
        try {
            val encoded = invoke.getArgs().getString("dataB64")
            require(encoded.length in 1..MAX_ENCODED_CHUNK)
            val bytes = Base64.decode(encoded, Base64.NO_WRAP)
            try {
                require(bytes.size in 1..CHUNK_BYTES && bytes.size <= MAX_FILE_BYTES - pending.bytesWritten)
                pending.output.write(bytes)
                pending.bytesWritten += bytes.size
            } finally {
                bytes.fill(0)
            }
            invoke.resolve()
        } catch (_: Exception) {
            discardDocument()
            invoke.reject("파일 내용을 저장할 수 없습니다.")
        }
    }

    @Command
    fun finishSave(invoke: Invoke) = writes.execute {
        val pending = document
        if (pending == null) {
            invoke.reject("저장할 파일이 열려 있지 않습니다.")
            return@execute
        }
        try {
            pending.output.close()
            document = null
            invoke.resolve()
        } catch (_: Exception) {
            discardDocument()
            invoke.reject("파일 저장을 마치지 못했습니다.")
        }
    }

    @Command
    fun abortSave(invoke: Invoke) = writes.execute {
        discardDocument()
        invoke.resolve()
    }

    override fun onDestroy(activity: AppCompatActivity) {
        picker?.reject("파일 저장이 중단되었습니다.")
        picker = null
        writes.execute { discardDocument() }
    }

    private fun discardDocument() {
        val pending = document ?: return
        document = null
        runCatching { pending.output.close() }
        deletePartial(pending.uri)
    }

    private fun deletePartial(uri: Uri) {
        // The system's create-document flow grants a newly created document.
        runCatching { DocumentsContract.deleteDocument(resolver, uri) }
    }
}
