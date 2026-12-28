package com.engram.app

/**
 * 增量补拉的裁剪规则（纯逻辑，JVM 单测）。
 *
 * 中枢回放按 op 逐条给，但同一份内容在一批里可能出现很多次（AIWorks 系统页几乎每条都变）：
 *  - compact 回放里的页面正文取的是**当前**内容，不是那条 op 当时的历史版本，所以同一路径
 *    只需应用最后一条；前面的只推进水位即可，省掉每条两次的正文 / 证据请求。
 *  - 文件 / 页面 op 带 hash：本机 hash 相同说明内容已经一致，不必再下载。
 *
 * 这两条都不改变最终状态：最后一条 op 的内容就是中枢当前状态，hash 相同则本地已是最新。
 */
object SyncReplayPolicy {
    /** 回放里只关心「哪条路径、什么类型、中枢给的 hash」，与 JSON 解耦，便于单测 */
    data class Op(val kind: String, val target: String, val hash: String = "", val oldPath: String = "")

    /**
     * 同一路径（page / file）在未被 delete/move 打断的连续区间内只认最后一条；
     * 遇到 delete / move 触摸到对应路径（含 move 的 oldPath）时立即断开追踪，绝不跨边界覆盖。
     * 返回需要跳过内容应用、仅推进水位的下标。
     */
    fun superseded(ops: List<Op>): Set<Int> {
        val last = HashMap<String, Int>()
        val out = HashSet<Int>()
        ops.forEachIndexed { index, op ->
            when {
                isContent(op.kind) -> {
                    val k = key(op)
                    val prev = last[k]
                    if (prev != null) out += prev
                    last[k] = index
                }
                op.kind == "delete" || op.kind == "move" -> {
                    invalidatePath(last, op.target)
                    if (op.kind == "move" && op.oldPath.isNotBlank()) {
                        invalidatePath(last, op.oldPath)
                    }
                }
            }
        }
        return out
    }

    /**
     * 将一批 op 切成并行预拉取分块：同一分块内绝不放入触摸同一路径（target 或 oldPath）的多条 op，
     * 避免并行预计算 localHashOf 时看到 delete/move 之前的旧磁盘状态而漏拉重建后的文件。
     */
    fun chunkIndices(ops: List<Op>, maxChunkSize: Int): List<List<Int>> {
        require(maxChunkSize > 0) { "maxChunkSize must be positive" }
        if (ops.isEmpty()) return emptyList()
        val chunks = ArrayList<List<Int>>()
        var current = ArrayList<Int>()
        val touched = HashSet<String>()
        ops.forEachIndexed { index, op ->
            val paths = ArrayList<String>(2)
            if (op.target.isNotBlank()) paths += op.target
            if (op.oldPath.isNotBlank()) paths += op.oldPath
            if (current.isNotEmpty() && (current.size >= maxChunkSize || paths.any { it in touched })) {
                chunks += current
                current = ArrayList()
                touched.clear()
            }
            current += index
            touched.addAll(paths)
        }
        if (current.isNotEmpty()) chunks += current
        return chunks
    }

    /** op 带 hash 且与本机一致：内容未变，跳过下载 / 应用 */
    fun unchanged(op: Op, localHash: String): Boolean =
        isContent(op.kind) && op.hash.isNotBlank() && op.hash == localHash

    private fun invalidatePath(last: MutableMap<String, Int>, path: String) {
        if (path.isBlank()) return
        last.remove("page:$path")
        last.remove("file:$path")
    }

    private fun isContent(kind: String) = kind == "page" || kind == "file"

    private fun key(op: Op) = op.kind + ":" + op.target
}
