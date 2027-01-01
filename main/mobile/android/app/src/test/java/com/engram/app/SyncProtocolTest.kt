package com.engram.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SyncProtocolTest {
    @Test
    fun advertisesOnlyMirroredKindsAndNegotiationVersion() {
        assertEquals(2, SyncProtocol.VERSION)
        assertEquals("protocol=2&kinds=page,file,delete,move,preference", SyncProtocol.query())
        assertTrue(SyncProtocol.supports("page"))
        assertTrue(SyncProtocol.supports("preference"))
        // 会话/看板/客户洞察在手机端走窄代理，不声明为本机同步类型（避免中枢广播无法镜像的 op）
        assertFalse(SyncProtocol.supports("session"))
        assertFalse(SyncProtocol.supports("board"))
        assertFalse(SyncProtocol.supports("research"))
    }
}
