package com.engram.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class SafePathsTest {
    private val root = File(System.getProperty("java.io.tmpdir"), "engram-safe-path-test")

    @Test fun acceptsNormalizedRelativePath() {
        assertEquals(File(root, "Wiki/概念/页面.md").canonicalFile, SafePaths.resolve(root, "Wiki\\概念/页面.md"))
    }

    @Test fun rejectsTraversalAndEmptySegments() {
        assertThrows(IllegalArgumentException::class.java) { SafePaths.resolve(root, "../secret") }
        assertThrows(IllegalArgumentException::class.java) { SafePaths.resolve(root, "Wiki//page.md") }
    }

    @Test fun detectsTransientAndHiddenPaths() {
        assertTrue(SafePaths.isTransientOrHidden(".trash/old.md"))
        assertTrue(SafePaths.isTransientOrHidden("Wiki/.hidden/page.md"))
        assertTrue(SafePaths.isTransientOrHidden("Wiki\\.DS_Store"))
        assertTrue(SafePaths.isTransientOrHidden("收集箱/.photo.jpg.uuid.tmp"))
        assertTrue(SafePaths.isTransientOrHidden("收集箱/doc.pdf.sync.tmp"))
        assertTrue(SafePaths.isTransientOrHidden("收集箱/DOC.PDF.SYNC.TMP"))
        assertTrue(SafePaths.isTransientOrHidden("Wiki/draft.TMP"))
        assertTrue(SafePaths.isTransientOrHidden("收集箱/video.part"))
        assertTrue(SafePaths.isTransientOrHidden("收集箱/download.CRDOWNLOAD"))
        assertTrue(SafePaths.isTransientOrHidden("Wiki/note.md.swp"))

        assertFalse(SafePaths.isTransientOrHidden(""))
        assertFalse(SafePaths.isTransientOrHidden("Wiki/概念/页面.md"))
        assertFalse(SafePaths.isTransientOrHidden("原始资料/文档/report.v1.2.pdf"))
        assertFalse(SafePaths.isTransientOrHidden("收集箱/照片.jpg"))
    }
}
