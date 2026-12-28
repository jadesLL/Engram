package com.engram.app

import java.io.File

object SafePaths {
    private val TRANSIENT_SUFFIXES = listOf(".sync.tmp", ".tmp", ".part", ".crdownload", ".swp")

    fun resolve(base: File, relative: String): File {
        val clean = relative.replace('\\', '/').trimStart('/')
        require(clean.isNotEmpty() && clean.split('/').none { it == ".." || it.isEmpty() }) { "路径无效" }
        val root = base.canonicalFile
        val target = File(root, clean).canonicalFile
        require(target.path.startsWith(root.path + File.separator)) { "路径无效" }
        return target
    }

    /**
     * 临时/隐藏路径判定（与服务端 / 鸿蒙端同口径）：
     * - 任意路径段以 `.` 开头（如 `.trash`、`.DS_Store`、原子写 `.name.<uuid>.tmp`）
     * - 文件名以 `.sync.tmp` / `.tmp` / `.part` / `.crdownload` / `.swp` 结尾（不区分大小写）
     */
    fun isTransientOrHidden(rel: String): Boolean {
        val clean = rel.replace('\\', '/').trim('/')
        if (clean.isEmpty()) return false
        val segments = clean.split('/')
        if (segments.any { it.startsWith('.') }) return true
        val leaf = segments.last().lowercase()
        return TRANSIENT_SUFFIXES.any { leaf.endsWith(it) }
    }
}
