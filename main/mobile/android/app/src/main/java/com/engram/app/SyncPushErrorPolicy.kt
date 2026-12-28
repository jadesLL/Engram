package com.engram.app

/** 中枢 HTTP 非 2xx 响应的强类型异常，供拉取/推送按状态码精准区分 404/4xx/5xx。 */
internal class HttpStatusException(
    val code: Int,
    val bodySnippet: String = "",
) : IllegalStateException("中枢返回 $code：$bodySnippet")

/**
 * 推送永久失败判定（纯逻辑，JVM 单测覆盖）。
 *
 * 与桌面/Docker 端 `server/src/sync/client.ts` 的 `isPermanentPushError` 同口径：
 *  - 本地超限拦截（>200MB）或中枢明确 4xx 拒绝（排除 401/403/408/429）→ 丢弃毒条目继续推送；
 *  - 401/403（可能重新配对恢复）、408/429（超时/限流）、5xx 与网络异常 → 保留队列退避重试。
 */
internal object SyncPushErrorPolicy {
    private val STATUS_PATTERN = Regex("""中枢返回\s*(\d{3})""")
    private val RETRYABLE_4XX = setOf(401, 403, 408, 429)

    fun isPermanent(error: Throwable): Boolean {
        httpStatus(error)?.let { status ->
            return status in 400..499 && status !in RETRYABLE_4XX
        }
        val message = error.message.orEmpty()
        if (message.contains("同步文件超过 200 MB 上限")) return true
        val status = STATUS_PATTERN.find(message)?.groupValues?.getOrNull(1)?.toIntOrNull() ?: return false
        return status in 400..499 && status !in RETRYABLE_4XX
    }

    /** 中枢明确返回 404 / 410（内容已不存在或已改名/删除） */
    fun isMissingHttp(error: Throwable): Boolean {
        val status = httpStatus(error) ?: return false
        return status == 404 || status == 410
    }

    /** 增量拉取遇到网络 IO / 5xx / 鉴权限流等暂时性故障：不得推进 sync_cursor，交由退避重试续拉 */
    fun isRetryablePullError(error: Throwable): Boolean {
        var cur: Throwable? = error
        while (cur != null) {
            when (cur) {
                is java.io.IOException -> return true
                is HttpStatusException -> return cur.code >= 500 || cur.code in RETRYABLE_4XX
            }
            cur = cur.cause
        }
        return false
    }

    private fun httpStatus(error: Throwable): Int? {
        var cur: Throwable? = error
        while (cur != null) {
            if (cur is HttpStatusException) return cur.code
            cur = cur.cause
        }
        return null
    }
}
