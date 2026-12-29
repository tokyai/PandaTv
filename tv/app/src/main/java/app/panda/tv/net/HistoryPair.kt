package app.panda.tv.net

import android.content.Context
import android.util.Base64
import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/** 配对凭证单独保存在电视的应用私有目录，不随观看历史传输。 */
class HistoryPair(context: Context) {
    private val prefs = context.getSharedPreferences("history-pair", Context.MODE_PRIVATE)

    /** 关闭同步后才能从设置页修改授权。 */
    fun save(code: String?, paired: Boolean) {
        prefs.edit().putBoolean("paired", paired).putString("code", code).apply()
    }

    /** 显示与手机相同的配对编号，不显示配对码。 */
    fun label(): String {
        if (!prefs.getBoolean("paired", false)) return "局域网开放模式"
        val code = prefs.getString("code", null) ?: return "仅配对 · 未授权"
        val hash = MessageDigest.getInstance("SHA-256").digest(code.toByteArray())
        return "仅配对 · " + hash.take(5).joinToString("") { "%02x".format(it) }
    }

    /** 仅开放模式返回空值，缺失配对码直接拒绝请求。 */
    fun current(): String? {
        if (!prefs.getBoolean("paired", false)) return null
        return checkNotNull(prefs.getString("code", null))
    }

    // 与共享端使用相同的 AES-GCM 参数，时间戳和版本也纳入校验。
    private fun cipher(code: String, mode: Int, iv: ByteArray, header: String): Cipher {
        val bytes = code.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(mode, SecretKeySpec(bytes, "AES"), GCMParameterSpec(128, iv))
        cipher.updateAAD(header.toByteArray())
        return cipher
    }

    /** 每次发送都生成新的随机向量。 */
    fun seal(json: String, code: String): String {
        val iv = ByteArray(12)
        SecureRandom().nextBytes(iv)
        val header = "PWP1." + System.currentTimeMillis()
        val body = cipher(code, Cipher.ENCRYPT_MODE, iv, header).doFinal(json.toByteArray())
        return header + "." + Base64.encodeToString(iv + body, Base64.NO_WRAP)
    }

    /** 仅合并通过配对校验且时间有效的观看记录。 */
    fun open(raw: String, code: String): String {
        val parts = raw.split('.', limit = 3)
        require(parts.size == 3 && parts[0] == "PWP1" && parts[1].matches(Regex("[0-9]{13}")))
        require(kotlin.math.abs(System.currentTimeMillis() - parts[1].toLong()) <= 120_000L)
        val body = Base64.decode(parts[2], Base64.NO_WRAP)
        require(body.size >= 28)
        val cipher = cipher(code, Cipher.DECRYPT_MODE, body.copyOfRange(0, 12), "PWP1." + parts[1])
        return String(cipher.doFinal(body, 12, body.size - 12), Charsets.UTF_8)
    }
}
