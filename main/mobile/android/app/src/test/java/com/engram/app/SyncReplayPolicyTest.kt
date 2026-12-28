package com.engram.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 补积压时的裁剪规则：同一路径只应用最后一条、hash 一致就跳过。
 * 算错的表现是「少拉了一条新内容」或「明明已是最新还在反复下载」。
 */
class SyncReplayPolicyTest {
    private fun op(kind: String, target: String, hash: String = "", oldPath: String = "") =
        SyncReplayPolicy.Op(kind, target, hash, oldPath)

    @Test fun keepsOnlyTheLastPageOpPerTarget() {
        val ops = listOf(
            op("page", "AIWorks/log/log.md"),
            op("page", "AIWorks/index/index.md"),
            op("page", "AIWorks/log/log.md"),
            op("page", "AIWorks/log/log.md"),
        )
        assertEquals(setOf(0, 2), SyncReplayPolicy.superseded(ops))
    }

    @Test fun filesAndPagesAreTrackedIndependently() {
        val ops = listOf(
            op("file", "assets/a.png"),
            op("page", "assets/a.png"),
        )
        assertTrue(SyncReplayPolicy.superseded(ops).isEmpty())
    }

    @Test fun neverDropsMoveOrDeleteOps() {
        val ops = listOf(
            op("delete", "Wiki/旧.md"),
            op("move", "Wiki/新.md"),
            op("delete", "Wiki/旧.md"),
        )
        assertTrue(SyncReplayPolicy.superseded(ops).isEmpty())
    }

    @Test fun skipsUnchangedContentByHash() {
        assertTrue(SyncReplayPolicy.unchanged(op("file", "收集箱/a.html", "abc"), "abc"))
        assertTrue(SyncReplayPolicy.unchanged(op("page", "Wiki/甲.md", "abc"), "abc"))
    }

    @Test fun missingHashOrDifferentHashStillFetches() {
        assertFalse(SyncReplayPolicy.unchanged(op("page", "Wiki/甲.md"), ""))
        assertFalse(SyncReplayPolicy.unchanged(op("page", "Wiki/甲.md", "abc"), "def"))
        assertFalse(SyncReplayPolicy.unchanged(op("file", "收集箱/a.html", ""), ""))
    }

    @Test fun nonContentKindsAreNeverSkippedByHash() {
        assertFalse(SyncReplayPolicy.unchanged(op("board", "default", "abc"), "abc"))
        assertFalse(SyncReplayPolicy.unchanged(op("preference", "home_layout", "abc"), "abc"))
    }

    @Test fun neverSupersedesAcrossDeleteBoundary() {
        val ops = listOf(
            op("page", "Wiki/甲.md"),
            op("delete", "Wiki/甲.md"),
            op("page", "Wiki/甲.md"),
        )
        assertTrue(SyncReplayPolicy.superseded(ops).isEmpty())

        val multi = listOf(
            op("file", "收集箱/a.pdf"),
            op("file", "收集箱/a.pdf"),
            op("delete", "收集箱/a.pdf"),
            op("file", "收集箱/a.pdf"),
            op("file", "收集箱/a.pdf"),
        )
        assertEquals(setOf(0, 3), SyncReplayPolicy.superseded(multi))
    }

    @Test fun neverSupersedesAcrossMoveOldPathOrTargetBoundary() {
        val viaOldPath = listOf(
            op("page", "Wiki/旧.md"),
            op("move", "Wiki/新.md", oldPath = "Wiki/旧.md"),
            op("page", "Wiki/旧.md"),
        )
        assertTrue(SyncReplayPolicy.superseded(viaOldPath).isEmpty())

        val viaTarget = listOf(
            op("page", "Wiki/新.md"),
            op("move", "Wiki/新.md", oldPath = "Wiki/旧.md"),
            op("page", "Wiki/新.md"),
        )
        assertTrue(SyncReplayPolicy.superseded(viaTarget).isEmpty())
    }

    @Test fun chunkIndicesBreakOnPathCollisions() {
        val deleteThenRecreate = listOf(
            op("delete", "收集箱/a.pdf"),
            op("file", "收集箱/a.pdf", hash = "h1"),
        )
        assertEquals(listOf(listOf(0), listOf(1)), SyncReplayPolicy.chunkIndices(deleteThenRecreate, 4))

        val moveCollision = listOf(
            op("file", "收集箱/old.pdf"),
            op("move", "收集箱/new.pdf", oldPath = "收集箱/old.pdf"),
            op("file", "收集箱/old.pdf"),
            op("file", "收集箱/other.pdf"),
        )
        assertEquals(
            listOf(listOf(0), listOf(1), listOf(2, 3)),
            SyncReplayPolicy.chunkIndices(moveCollision, 4),
        )

        val disjoint = listOf(
            op("file", "收集箱/1.pdf"),
            op("file", "收集箱/2.pdf"),
            op("file", "收集箱/3.pdf"),
            op("file", "收集箱/4.pdf"),
            op("file", "收集箱/5.pdf"),
        )
        assertEquals(
            listOf(listOf(0, 1, 2, 3), listOf(4)),
            SyncReplayPolicy.chunkIndices(disjoint, 4),
        )
    }
}
