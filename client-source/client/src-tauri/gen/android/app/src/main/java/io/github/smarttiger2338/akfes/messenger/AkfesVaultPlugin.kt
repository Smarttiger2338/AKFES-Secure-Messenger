package io.github.smarttiger2338.akfes.messenger

import android.app.Activity
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import androidx.annotation.Keep
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.io.FileNotFoundException
import java.security.KeyStore
import java.util.concurrent.Executors
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

@Keep
@InvokeArg
class VaultReadArgs {
    lateinit var profileHash: String
}

@Keep
@InvokeArg
class VaultWriteArgs {
    lateinit var profileHash: String
    lateinit var identity: String
}

@Keep
@TauriPlugin
class AkfesVaultPlugin(activity: Activity) : Plugin(activity) {
    private val directory = File(activity.applicationContext.noBackupFilesDir, "akfes-device-state")

    @Command
    fun readIdentity(invoke: Invoke) = execute(invoke) {
        val profileHash = invoke.parseArgs(VaultReadArgs::class.java).profileHash
        val state = stateFile(profileHash)
        val response = JSObject()
        val payload = try {
            state.openRead().use { file ->
                check(file.channel.size() in MIN_ENVELOPE_BYTES.toLong()..MAX_ENVELOPE_BYTES.toLong())
                file.readBytes()
            }
        } catch (error: FileNotFoundException) {
            if (hasState(state)) throw error
            invoke.resolve(response)
            return@execute
        }
        check(payload[0] == FORMAT_VERSION)
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(
            Cipher.DECRYPT_MODE,
            keyFor(profileHash, canCreate = false),
            GCMParameterSpec(TAG_BITS, payload, 1, IV_BYTES),
        )
        cipher.updateAAD(profileHash.toByteArray(Charsets.UTF_8))
        val plaintext = cipher.doFinal(payload, HEADER_BYTES, payload.size - HEADER_BYTES)
        try {
            response.put("identity", plaintext.toString(Charsets.UTF_8))
            invoke.resolve(response)
        } finally {
            plaintext.fill(0)
        }
    }

    @Command
    fun writeIdentity(invoke: Invoke) = execute(invoke) {
        val args = invoke.parseArgs(VaultWriteArgs::class.java)
        val state = stateFile(args.profileHash)
        check(directory.isDirectory || directory.mkdirs())
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, keyFor(args.profileHash, canCreate = !hasState(state)))
        check(cipher.iv.size == IV_BYTES)
        cipher.updateAAD(args.profileHash.toByteArray(Charsets.UTF_8))
        val plaintext = args.identity.toByteArray(Charsets.UTF_8)
        val ciphertext = try {
            check(plaintext.isNotEmpty() && plaintext.size <= MAX_ENVELOPE_BYTES - MIN_ENVELOPE_BYTES)
            cipher.doFinal(plaintext)
        } finally {
            plaintext.fill(0)
        }

        val file = state.startWrite()
        try {
            file.write(FORMAT_VERSION.toInt())
            file.write(cipher.iv)
            file.write(ciphertext)
            state.finishWrite(file)
        } catch (error: Exception) {
            state.failWrite(file)
            throw error
        }
        invoke.resolve()
    }

    private fun execute(invoke: Invoke, action: () -> Unit) {
        executor.execute {
            try {
                action()
            } catch (_: Exception) {
                invoke.reject("Android device key storage is unavailable")
            }
        }
    }

    private fun stateFile(profileHash: String): AtomicFile {
        require(profileHash.matches(PROFILE_HASH))
        return AtomicFile(File(directory, "$profileHash.bin"))
    }

    private fun hasState(state: AtomicFile): Boolean =
        state.baseFile.exists() || File(state.baseFile.path + ".bak").exists()

    private fun keyFor(profileHash: String, canCreate: Boolean): SecretKey {
        val alias = "AKFES-device-state-v1-$profileHash"
        val store = KeyStore.getInstance(KEYSTORE).apply { load(null) }
        val existing = store.getKey(alias, null)
        if (existing != null) return existing as SecretKey
        // Never replace the key of an existing device state, including one
        // that cannot be opened after Android credentials were invalidated.
        check(canCreate && !store.containsAlias(alias))
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
        generator.init(
            KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setRandomizedEncryptionRequired(true)
                .build(),
        )
        return generator.generateKey()
    }

    private companion object {
        val executor = Executors.newSingleThreadExecutor()
        val PROFILE_HASH = Regex("[0-9a-f]{64}")
        const val KEYSTORE = "AndroidKeyStore"
        const val TRANSFORMATION = "AES/GCM/NoPadding"
        const val FORMAT_VERSION: Byte = 1
        const val IV_BYTES = 12
        const val TAG_BITS = 128
        const val HEADER_BYTES = 1 + IV_BYTES
        const val MIN_ENVELOPE_BYTES = HEADER_BYTES + TAG_BITS / 8
        const val MAX_ENVELOPE_BYTES = 32 * 1024 * 1024
    }
}
