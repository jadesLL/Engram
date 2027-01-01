package com.engram.app

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException

/**
 * 推送永久失败判定（与桌面/Docker 端 client.ts 的 isPermanentPushError 同口径）。
 */
class SyncPushErrorPolicyTest {
    @Test
    fun permanent4xxAndOversizeErrorsAreDropped() {
        assertTrue(SyncPushErrorPolicy.isPermanent(IllegalStateException("中枢返回 400：路径无效")))
        assertTrue(SyncPushErrorPolicy.isPermanent(IllegalStateException("中枢返回 404：not found")))
        assertTrue(SyncPushErrorPolicy.isPermanent(IllegalStateException("中枢返回 413：too large")))
        assertTrue(SyncPushErrorPolicy.isPermanent(IllegalStateException("中枢返回 422：bad payload")))
        assertTrue(SyncPushErrorPolicy.isPermanent(IllegalArgumentException("同步文件超过 200 MB 上限")))
    }

    @Test
    fun authAndRateLimit4xxRemainRetryable() {
        assertFalse(SyncPushErrorPolicy.isPermanent(IllegalStateException("中枢返回 401：unauthorized")))
        assertFalse(SyncPushErrorPolicy.isPermanent(IllegalStateException("中枢返回 403：forbidden")))
        assertFalse(SyncPushErrorPolicy.isPermanent(IllegalStateException("中枢返回 408：timeout")))
        assertFalse(SyncPushErrorPolicy.isPermanent(IllegalStateException("中枢返回 429：too many requests")))
    }

    @Test
    fun serverErrorsAndNetworkFailuresRemainRetryable() {
        assertFalse(SyncPushErrorPolicy.isPermanent(IllegalStateException("中枢返回 500：internal")))
        assertFalse(SyncPushErrorPolicy.isPermanent(IllegalStateException("中枢返回 502：bad gateway")))
        assertFalse(SyncPushErrorPolicy.isPermanent(IOException("Connection reset")))
    }

    @Test
    fun typedHttpStatusDistinguishesMissingAndRetryablePullErrors() {
        assertTrue(SyncPushErrorPolicy.isMissingHttp(HttpStatusException(404, "not found")))
        assertTrue(SyncPushErrorPolicy.isMissingHttp(HttpStatusException(410, "gone")))
        assertFalse(SyncPushErrorPolicy.isMissingHttp(HttpStatusException(500, "404 in body")))
        assertFalse(SyncPushErrorPolicy.isMissingHttp(IllegalStateException("file 404.png failed")))

        assertTrue(SyncPushErrorPolicy.isRetryablePullError(IOException("timeout")))
        assertTrue(SyncPushErrorPolicy.isRetryablePullError(HttpStatusException(500, "internal")))
        assertTrue(SyncPushErrorPolicy.isRetryablePullError(HttpStatusException(503, "unavailable")))
        assertTrue(SyncPushErrorPolicy.isRetryablePullError(HttpStatusException(401, "unauthorized")))
        assertTrue(SyncPushErrorPolicy.isRetryablePullError(HttpStatusException(429, "rate limit")))
        assertFalse(SyncPushErrorPolicy.isRetryablePullError(HttpStatusException(400, "bad path")))
        assertFalse(SyncPushErrorPolicy.isRetryablePullError(HttpStatusException(404, "not found")))
        assertFalse(SyncPushErrorPolicy.isRetryablePullError(IllegalArgumentException("路径无效")))

        assertTrue(SyncPushErrorPolicy.isPermanent(HttpStatusException(400, "bad request")))
        assertTrue(SyncPushErrorPolicy.isPermanent(HttpStatusException(413, "too large")))
        assertFalse(SyncPushErrorPolicy.isPermanent(HttpStatusException(502, "bad gateway")))
    }

    @Test
    fun hubUnsupportedKindIsNotPermanent() {
        // 旧中枢不认识新 SyncKind：不能当永久失败丢掉 outbox，必须保留等中枢升级后补推
        val unsupported = HttpStatusException(400, """{"error":"未知同步类型: preference","code":"hub-unsupported-kind"}""")
        assertTrue(SyncPushErrorPolicy.isHubUnsupportedKind(unsupported))
        assertFalse(SyncPushErrorPolicy.isPermanent(unsupported))
        assertFalse(SyncPushErrorPolicy.isPermanent(IllegalStateException("中枢返回 400：未知同步类型: preference")))
        assertTrue(SyncPushErrorPolicy.isPermanent(IllegalStateException("中枢返回 400：路径无效")))
        assertFalse(SyncPushErrorPolicy.isHubUnsupportedKind(IllegalStateException("中枢返回 400：路径无效")))
    }
}
