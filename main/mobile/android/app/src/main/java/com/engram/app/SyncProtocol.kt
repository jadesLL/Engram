package com.engram.app

/**
 * 同步协议协商常量（与 server/src/sync/protocol.ts 同口径）。
 *
 * 手机实际镜像/落盘的同步类型只有页面、文件、删除、改名与设置偏好；
 * 会话 / 看板 / 客户洞察在手机端走窄代理直接读中枢，不落本地副本。
 * 上报给中枢的 supportedKinds 就只声明这几类，避免中枢广播手机不认识的 op
 * （旧实现会把未知类型静默跳过并推进水位，内容无声缺失）。
 */
internal object SyncProtocol {
    const val VERSION = 2
    const val LEGACY_VERSION = 1
    val KINDS: List<String> = listOf("page", "file", "delete", "move", "preference")

    /** SSE / changes / hub-info 请求统一携带的协议协商查询串 */
    fun query(): String = "protocol=$VERSION&kinds=" + KINDS.joinToString(",")

    fun supports(kind: String): Boolean = KINDS.contains(kind)
}
