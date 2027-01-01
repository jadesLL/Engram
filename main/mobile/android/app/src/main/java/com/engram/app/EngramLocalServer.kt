package com.engram.app

import android.content.Context
import android.os.Build
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.content.PartData
import io.ktor.http.content.forEachPart
import io.ktor.server.application.ApplicationCall
import io.ktor.server.application.install
import io.ktor.server.cio.CIO
import io.ktor.server.cio.CIOApplicationEngine
import io.ktor.server.engine.EmbeddedServer
import io.ktor.server.engine.EngineConnectorBuilder
import io.ktor.server.engine.embeddedServer
import io.ktor.server.plugins.statuspages.StatusPages
import io.ktor.server.plugins.statuspages.exception
import io.ktor.server.request.header
import io.ktor.server.request.receiveMultipart
import io.ktor.server.request.receiveText
import io.ktor.server.response.header
import io.ktor.server.response.respondOutputStream
import io.ktor.server.response.respondText
import io.ktor.server.routing.delete
import io.ktor.server.routing.get
import io.ktor.server.routing.patch
import io.ktor.server.routing.post
import io.ktor.server.routing.put
import io.ktor.server.routing.routing
import io.ktor.utils.io.jvm.javaio.toInputStream
import org.json.JSONArray
import org.json.JSONObject
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.io.InputStream
import java.nio.channels.Channels
import java.nio.channels.FileChannel
import java.nio.file.StandardOpenOption
import java.net.URLDecoder
import java.net.HttpURLConnection
import java.net.URL
import java.security.SecureRandom
import java.time.Instant
import java.util.UUID
import java.util.zip.ZipEntry
import java.util.zip.ZipInputStream
import java.util.zip.ZipOutputStream

/**
 * APK 内嵌的本地优先服务。只监听 loopback，WebView 与桌面版共用 REST 契约。
 * Android 永远是同步成员，不签发成员、不运行 dsh/MCP；内置 Agent 会话窄代理到绑定的 Docker 中枢。
 */
class EngramLocalServer private constructor(private val context: Context) {
    private val db = LocalDatabase(context)
    private val secrets = SecretStore(context)
    /** 本机网络状态：有没有 IPv6 出口 + 切换网络时通知同步引擎重探（见 DeviceNetwork.kt） */
    private val deviceNetwork = DeviceNetwork(context)
    private val sync = SyncEngine(db, secrets, deviceNetwork)
    private val agent = AgentBridge(db, secrets) { sync.currentActiveBase() }
    init {
        deviceNetwork.setListener { sync.onNetworkChanged() }
        // 后台宽限窗口开/关 → 后台同步前台服务（[SyncGraceService]）：窗口内不让系统冻结进程
        sync.onGraceChanged = { active -> if (active) startSyncGraceService() else stopSyncGraceService() }
    }
    /** 安卓端 OTA（APK 在线升级）：检查/下载在本地服务内跑，安装交给宿主的 Activity（见 AppUpdater） */
    private val appUpdate = AppUpdater(context, db, secrets)
    private val sessionToken: String = secrets.get("local_session_token") ?: randomToken().also {
        secrets.put("local_session_token", it)
    }
    private var engine: EmbeddedServer<CIOApplicationEngine, CIOApplicationEngine.Configuration>? = null

    @Synchronized
    fun start() {
        if (engine != null) return
        cleanupStaleArchives()
        // 网络在应用运行期间随时会换（Wi-Fi ↔ 蜂窝、VPN 开关）：监听默认网络变化，
        // 换网后清掉上一个网络学到的双栈状态并立即重探，不用等下一次手动同步
        deviceNetwork.register()
        engine = embeddedServer(CIO, configure = {
            connectors.add(EngineConnectorBuilder().apply {
                host = "127.0.0.1"
                port = PORT
            })
            // 只有单个 WebView 客户端；避免默认按 CPU 核数创建多组调度线程与缓冲区。
            connectionGroupSize = 1
            workerGroupSize = 1
            callGroupSize = 4
            connectionIdleTimeoutSeconds = 5
        }) {
            install(StatusPages) {
                exception<IllegalArgumentException> { call, error ->
                    call.json(JSONObject().put("error", error.message ?: "请求无效"), HttpStatusCode.BadRequest)
                }
                exception<Throwable> { call, error ->
                    val message = error.message.orEmpty()
                    // Ktor 3 的 multipart 超限原文是「Limit of N bytes exceeded while searching for "..."」，
                    // 直接透到界面上等于没说；统一成一句能读懂的话（阈值见 MultipartLimits）。
                    if (message.startsWith("Limit of ") && message.contains("bytes exceeded")) {
                        call.json(JSONObject().put("error", "上传内容超过单次上限，请压缩或分批上传后重试"), HttpStatusCode.PayloadTooLarge)
                    } else {
                        call.json(JSONObject().put("error", message.ifBlank { "本地服务错误" }), HttpStatusCode.InternalServerError)
                    }
                }
            }
            routing { routes() }
        }.start(wait = false)
    }

    fun onForeground() {
        // 回前台补一次网络核对：飞行模式、开合 VPN 等场景可能错过系统回调
        deviceNetwork.refresh()
        sync.onForeground()
        // 兜底：onUserLeaveHint 提前拉起过前台服务、但这一轮其实没有工作（没开宽限）时也要停掉
        stopSyncGraceService()
        // 启动/回前台自动检查更新（自动更新开着时发现新版直接后台下载），与网页侧的退避调度互补
        runCatching { appUpdate.onForeground() }
    }

    /**
     * 进入后台：交给同步引擎开宽限窗口；没开成（没有可继续的工作）就把提前拉起的前台服务收掉。
     */
    fun onBackground() {
        if (!sync.onBackground()) stopSyncGraceService()
    }

    /**
     * 用户按 Home / 切到别的 App（MainActivity.onUserLeaveHint）：趁进程还在前台把后台同步前台服务拉起来。
     *
     * Android 12+ 不允许从后台启动前台服务，等到 onStop 再拉会被系统拒绝；这里只在确实有工作时拉，
     * 没有工作就不留任何后台通知。
     */
    fun onUserLeaveHint() {
        if (!sync.hasBackgroundWork()) return
        startSyncGraceService()
    }

    /** 「申请后台同步权限」是否值得弹框：已绑定中枢且同步开着（没有后台同步时不要骚扰用户） */
    fun wantsBackgroundSyncPermissions(): Boolean =
        db.setting("sync_role") == "member" && db.setting("sync_enabled") == "1"

    private fun startSyncGraceService() {
        if (SyncGraceService.start(context)) {
            db.log(
                "info",
                "bg-sync-service",
                "后台同步服务已启动：退到后台后继续完成同步（最多 " + BackgroundSyncPolicy.GRACE_MINUTES + " 分钟）",
            )
        } else {
            db.log(
                "warn",
                "bg-sync-service-blocked",
                "系统不允许启动后台同步服务：本轮可能提前中断，回到前台会立即补一轮",
            )
        }
    }

    private fun stopSyncGraceService() = SyncGraceService.stop(context)
    fun requestSync(full: Boolean) = sync.request(full)
    /**
     * 系统分享落袋：单独一条网页链接当场抓 HTML 原件、按页面标题命名（与 Web 端「粘贴链接」
     * 同一口径，见 [SharedWebPage]）。
     *
     * 抓不到（离线、反爬验证页、正文靠脚本渲染）或分享里那行文字并不是网页标题（用户自己
     * 写的说明）时，回退成原来的 .txt 落袋，链接与用户文字都不丢。
     * B 站 / 抖音视频链接不在这里抓网页，仍走 [LocalDatabase.importSharedText] 的占位稿。
     */
    fun importSharedText(title: String?, text: String): String {
        val share = ShareLinks.webArticleShare(text)
        if (share != null) {
            val page = try {
                SharedWebPage.fetch(share.url)
            } catch (error: Exception) {
                db.log(
                    "warn",
                    "share-link-fallback",
                    "分享链接没能抓成网页，已按链接保存：" + (error.message ?: error.javaClass.simpleName),
                )
                null
            }
            if (page != null) {
                if (share.title.isEmpty() || ShareLinks.titleMatches(share.title, page.title)) {
                    return db.importSharedPage(page).also { sync.request(false) }
                }
                db.log(
                    "warn",
                    "share-link-title-mismatch",
                    "分享文字与网页标题不一致，保留原文按链接保存：" + share.title,
                )
            }
            val fallback = share.title.ifBlank { InboxFiles.linkStem(share.url) }
            return db.importSharedText(title, text, fallback).also { sync.request(false) }
        }
        return db.importSharedText(title, text).also { sync.request(false) }
    }
    fun importSharedFile(name: String, staged: File): String = db.installSharedFile(name, staged).also { sync.request(false) }

    /** 旧远程壳升级：只把旧地址预填为候选中枢，不启用同步、不覆盖本地库。 */
    fun migrateLegacyRemoteUrl() {
        if (!db.setting("sync_hub_url").isNullOrBlank()) return
        val legacy = context.getSharedPreferences("CapacitorStorage", Context.MODE_PRIVATE)
        val primary = legacy.getString("serverUrl", "").orEmpty().trim()
        val direct = legacy.getString("serverUrlDirect", "").orEmpty().trim()
        if (primary.startsWith("http://") || primary.startsWith("https://")) db.setSetting("sync_hub_url", primary.trimEnd('/'))
        if (direct.startsWith("http://") || direct.startsWith("https://")) db.setSetting("sync_direct_urls", JSONArray().put(direct.trimEnd('/')).toString())
    }

    private fun io.ktor.server.routing.Route.routes() {
        get("/health") { call.json(JSONObject().put("ok", true).put("runtime", "android-local")) }
        get("/api/runtime/capabilities") {
            val remoteAgent = agent.configured()
            call.json(JSONObject()
                .put("runtime", "android-local").put("localFirst", true)
                .put("agentMode", if (remoteAgent) "hub" else "unavailable")
                .put("nativeActions", JSONArray().put("share-text").put("share-file").put("file-picker"))
                .put("syncRoles", JSONArray().put("none").put("member"))
                .put("features", JSONObject()
                    // jobs：手机端没有任务队列，但 /api/jobs 桩会发「灵感提炼」状态（见该路由注释），
                    // 前端要靠这个能力位轮询它，否则侧栏的「提炼中 / 提炼失败」徽标永远不显示
                    .put("agent", remoteAgent).put("agentAdmin", false).put("agentAccess", false).put("jobs", true)
                    // v1.5.1：绑定了中枢的手机端也要能用「设置 → Agent 与自动化」（内置 Agent 摘要/控制台、
                    // 视频理解模型、自动整理、任务看板、工具与手册）。手机不跑 dsh、不存模型 Key：配置经
                    // 成员令牌窄代理读写中枢，Key 存在中枢且不回显，所以两枚能力位与「已绑定中枢」联动。
                    // agentAdmin（外部接入 / MCP Token）仍只在桌面/中枢：令牌不下发到手机。
                    .put("agentConsole", remoteAgent).put("videoConfig", remoteAgent)
                    .put("onlyOffice", false).put("serverUpdate", false).put("ddns", false)
                    // apkUpdate：手机端专属的「应用内在线更新」能力位（桌面/服务端形态为 false），
                    // 设置页「版本与更新 → 安卓端更新」与更新提示条都按它显隐
                    .put("apkUpdate", true)
                    .put("backup", true).put("fileExtraction", true)))
        }

        get("/api/auth/status") {
            call.json(JSONObject().put("initialized", db.authInitialized()).put("authed", call.isAuthed()))
        }
        post("/api/auth/setup") {
            if (db.authInitialized()) return@post call.error("已初始化", HttpStatusCode.BadRequest)
            db.setPassword(call.body().optString("password"))
            call.setSession(); call.json(JSONObject().put("ok", true))
        }
        post("/api/auth/login") {
            if (!db.checkPassword(call.body().optString("password"))) return@post call.error("密码错误", HttpStatusCode.Unauthorized)
            call.setSession(); call.json(JSONObject().put("ok", true))
        }
        post("/api/auth/logout") {
            call.response.header(HttpHeaders.SetCookie, "$SESSION_COOKIE=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0")
            call.json(JSONObject().put("ok", true))
        }
        post("/api/auth/password") {
            if (!call.authorize()) return@post
            val body = call.body()
            if (!db.checkPassword(body.optString("oldPassword"))) return@post call.error("原密码错误", HttpStatusCode.BadRequest)
            db.setPassword(body.optString("newPassword")); call.json(JSONObject().put("ok", true))
        }

        get("/api/pages/tree") { if (call.authorize()) call.json(JSONObject().put("tree", db.tree())) }
        get("/api/pages/list") {
            if (!call.authorize()) return@get
            var pages = db.pages()
            call.request.queryParameters["type"]?.let { type -> pages = pages.filter { it.optString("type") == type } }
            call.request.queryParameters["tag"]?.let { tag -> pages = pages.filter { it.optJSONArray("tags")?.contains(tag) == true } }
            call.json(JSONObject().put("guideVersion", 0).put("pages", pages))
        }
        get("/api/pages/tags") { if (call.authorize()) call.json(JSONObject().put("tags", db.tags())) }
        get("/api/pages/suggest") {
            if (call.authorize()) call.json(JSONObject().put("suggestions", db.suggest(call.request.queryParameters["q"].orEmpty())))
        }
        get("/api/pages/by-title/{title}") {
            if (!call.authorize()) return@get
            val page = db.pageByTitle(decoded(call.parameters["title"].orEmpty())) ?: return@get call.error("not found", HttpStatusCode.NotFound)
            call.json(JSONObject().put("id", page.getString("id")))
        }
        post("/api/pages") {
            if (!call.authorize()) return@post
            val body = call.body()
            call.json(JSONObject().put("meta", db.createPage(body.optStringOrNull("dir"), body.optStringOrNull("title"), body.optStringOrNull("type"))))
        }
        get("/api/pages/{id}/evidence") {
            if (!call.authorize()) return@get
            call.json(db.pageEvidence(call.parameters["id"].orEmpty()))
        }
        get("/api/pages/{id}/related") {
            if (!call.authorize()) return@get
            call.json(db.related(call.parameters["id"].orEmpty()))
        }
        get("/api/pages/{id}") {
            if (!call.authorize()) return@get
            val page = db.page(call.parameters["id"].orEmpty()) ?: return@get call.error("页面不存在", HttpStatusCode.NotFound)
            val content = page.optString("content"); page.remove("content")
            call.json(JSONObject().put("meta", page).put("content", content))
        }
        put("/api/pages/{id}") {
            if (!call.authorize()) return@put
            call.json(JSONObject().put("meta", db.updatePage(call.parameters["id"].orEmpty(), call.body())))
        }
        post("/api/pages/{id}/archive") { if (call.authorize()) { db.archive(call.parameters["id"].orEmpty()); call.ok() } }
        post("/api/pages/{id}/unarchive") { if (call.authorize()) { db.unarchive(call.parameters["id"].orEmpty()); call.ok() } }
        post("/api/pages/{id}/move") {
            if (!call.authorize()) return@post
            val body = call.body(); call.json(JSONObject().put("ok", true).put("meta", db.movePage(call.parameters["id"].orEmpty(), body.optStringOrNull("dir"), body.optStringOrNull("newTitle"))))
        }
        post("/api/pages/{id}/rename") {
            if (!call.authorize()) return@post
            db.renamePage(call.parameters["id"].orEmpty(), call.body().optString("newTitle")); call.ok()
        }
        delete("/api/pages/{id}") { if (call.authorize()) { db.deletePage(call.parameters["id"].orEmpty()); call.ok() } }
        post("/api/mkdir") { if (call.authorize()) call.ok() }

        get("/api/files/list") {
            if (!call.authorize()) return@get
            val section = call.request.queryParameters["section"]
            call.json(JSONObject().put("files", db.files(call.request.queryParameters["dir"], section)))
        }
        // 原始资料二级分类定义（与 server/src/lib/rawSections.ts 同口径）
        get("/api/files/sections") {
            if (!call.authorize()) return@get
            call.json(JSONObject()
                .put("sections", JSONArray().apply {
                    put(JSONObject().put("key", "doc").put("dir", "原始资料/文档").put("label", "文档")
                        .put("hint", "成文的完整文件：会议纪要、调研报告、复盘、年报、教程、攻略…"))
                    put(JSONObject().put("key", "chat").put("dir", "原始资料/对话").put("label", "对话")
                        .put("hint", "与 Agent 的对话沉积（save_chat 写入，可按项目分目录）"))
                    put(JSONObject().put("key", "idea").put("dir", "原始资料/灵感碎片").put("label", "灵感碎片")
                        .put("hint", "随手记：零散条目、想法、待办"))
                })
                .put("defaultDir", "原始资料/文档"))
        }
        post("/api/files/create") {
            if (!call.authorize()) return@post
            // 请求体只能读一次：读两遍会抛「Request body has already been consumed」，新建资料必 500
            val body = call.body()
            call.json(db.createRawFile(body.optString("name", "未命名.md"), body.optString("section").ifBlank { null }))
        }
        post("/api/files/upload") {
            if (!call.authorize()) return@post
            val incoming = mutableListOf<Pair<String, File>>()
            // 默认落「文档」二级目录（与 server routes/files.ts 同口径）
            var dir = "原始资料/文档"
            try {
                call.receiveMultipart(formFieldLimit = MAX_FILE_BYTES).forEachPart { part ->
                    when (part) {
                        is PartData.FormItem -> if (part.name == "dir") dir = part.value.trim('/').ifBlank { "原始资料/文档" }
                        is PartData.FileItem -> {
                            val name = sanitizeFileName(part.originalFileName ?: "file")
                            val staged = File(db.root, "upload-${UUID.randomUUID()}.tmp")
                            try {
                                part.provider().toInputStream().use { input -> staged.outputStream().use { copyLimited(input, it) } }
                                incoming += name to staged
                            } catch (error: Exception) {
                                staged.delete()
                                throw error
                            }
                        }
                        else -> Unit
                    }
                    part.dispose()
                }
            } catch (error: Exception) {
                incoming.forEach { it.second.delete() }
                throw error
            }
            // 与 server config.ts UPLOAD_DIRS 同口径（原始资料三个二级目录 + 一级目录 + assets 供编辑器贴图），改一处要同步另一处
            require(
                dir == "原始资料" || dir == "原始资料/文档" || dir == "原始资料/对话" || dir == "原始资料/灵感碎片" || dir == "assets"
            ) { "文件只能上传到「原始资料」的 文档 / 对话 / 灵感碎片 目录" }
            val saved = JSONArray(); val duplicates = JSONArray()
            incoming.forEach { (name, staged) ->
                try { saved.put(db.installImportedFile("$dir/$name", staged)) }
                catch (error: IllegalArgumentException) { duplicates.put(name) }
                finally { staged.delete() }
            }
            if (saved.length() == 0 && duplicates.length() > 0) return@post call.error("已存在同名文件，未重复导入", HttpStatusCode.Conflict)
            call.json(JSONObject().put("saved", saved).put("duplicates", duplicates))
        }
        // 编辑器贴图 / 侧栏拖图：图片是 md 父项的私有资产，落 brain/assets/<父项id>/（与 server routes/assets.ts 同规则）。
        // 父项 = 表单 parent 字段或 X-Engram-Parent 头，必须是已有页面；insert=append 时顺手写进正文。
        post("/api/assets/upload") {
            if (!call.authorize()) return@post
            var parent = call.request.header("X-Engram-Parent").orEmpty()
            var insert = ""
            val incoming = mutableListOf<Pair<String, ByteArray>>()
            call.receiveMultipart(formFieldLimit = MAX_ASSET_BYTES).forEachPart { part ->
                when (part) {
                    is PartData.FormItem -> when (part.name.orEmpty()) {
                        "parent" -> parent = part.value.trim()
                        "insert" -> insert = part.value.trim()
                    }
                    is PartData.FileItem -> {
                        val name = sanitizeFileName(part.originalFileName ?: "image")
                        val bytes = part.provider().toInputStream().use { input ->
                            val data = input.readBytes()
                            require(data.size <= MAX_ASSET_BYTES) { "单张图片超过 12 MB 上限" }
                            data
                        }
                        incoming += name to bytes
                    }
                    else -> Unit
                }
                part.dispose()
            }
            if (incoming.isEmpty()) return@post call.error("没有收到图片", HttpStatusCode.BadRequest)
            val pageId = parent.trim()
            if (!PARENT_ID_REGEX.matches(pageId) || pageId == "_unassigned" || db.page(pageId) == null) {
                return@post call.error("父项无效：图片只能插进已有页面", HttpStatusCode.BadRequest)
            }
            val saved = JSONArray(); val errors = JSONArray(); var appended = false
            for ((name, bytes) in incoming) {
                val extension = name.substringAfterLast('.', "").lowercase()
                if (extension !in ASSET_EXTENSIONS) { errors.put(name); continue }
                val asset = db.savePageAsset(pageId, name, bytes)
                saved.put(asset)
                if (insert == "append") {
                    val assetName = asset.getString("name")
                    val alt = assetName.substringAfter('-').substringBeforeLast('.', assetName)
                    if (db.appendPageMedia(pageId, assetName, alt.ifBlank { "图片" })) appended = true
                }
            }
            call.json(JSONObject().put("saved", saved).put("errors", errors).put("appended", appended))
        }

        // 「查看引用图片」抽屉：列某个父项的本地图片资产 / 删除单张 / 外链图本地化（Android 不外链抓图）
        get("/api/assets/orphans/list") {
            if (!call.authorize()) return@get
            call.json(db.orphanAssets())
        }
        get("/api/assets/{parentId}") {
            if (!call.authorize()) return@get
            val parentId = call.parameters["parentId"].orEmpty()
            if (!PARENT_ID_REGEX.matches(parentId)) return@get call.error("父项无效", HttpStatusCode.BadRequest)
            val title = if (parentId == "_unassigned") "未归属图片"
            else db.page(parentId)?.optString("title")?.takeIf { it.isNotBlank() }
                ?: return@get call.error("父项不存在", HttpStatusCode.NotFound)
            call.json(JSONObject()
                .put("parent", JSONObject().put("id", parentId).put("title", title))
                .put("assets", db.listPageAssets(parentId))
                .put("remoteImages", JSONArray()))
        }
        delete("/api/assets") {
            if (!call.authorize()) return@delete
            val body = call.body()
            val parentId = body.optString("parentId"); val name = body.optString("name")
            if (!PARENT_ID_REGEX.matches(parentId) || name.isBlank()) return@delete call.error("参数无效", HttpStatusCode.BadRequest)
            runCatching { db.deletePageAsset(parentId, name) }.onFailure { return@delete call.error("路径无效", HttpStatusCode.BadRequest) }
            call.ok()
        }
        post("/api/assets/localize") {
            if (!call.authorize()) return@post
            // Android 不外链抓图（没有服务端的抓取链路），正文里的外链图保持原样
            call.json(JSONObject().put("localized", 0).put("failed", JSONArray()))
        }
        // 「挂载到…」：把未归属散图移进目标页面的资产目录，并把引用追加到该页正文末尾。
        // 与 server routes/assets.ts 的 POST /api/assets/attach 同语义（移动 + 追加引用 + 返回 parentTitle）。
        post("/api/assets/attach") {
            if (!call.authorize()) return@post
            val body = call.body()
            val name = body.optString("name")
            val parentId = body.optString("parent")
            if (name.isBlank() || !PARENT_ID_REGEX.matches(parentId) || parentId == "_unassigned") {
                return@post call.error("目标父项无效", HttpStatusCode.BadRequest)
            }
            val page = db.page(parentId) ?: return@post call.error("目标父项无效", HttpStatusCode.BadRequest)
            val asset = try {
                db.attachOrphanAsset(name, parentId)
            } catch (error: Exception) {
                return@post call.error(error.message ?: "挂载失败", HttpStatusCode.BadRequest)
            }
            // 挂载后把引用补进正文，否则它立刻又变成「未被引用」的孤儿
            val assetName = asset.optString("name")
            val alt = assetName.substringAfter('-').substringBeforeLast('.', assetName).ifBlank { "图片" }
            val appended = runCatching { db.appendPageMedia(parentId, assetName, alt) }.getOrDefault(false)
            call.json(
                JSONObject().put("ok", true).put("asset", asset)
                    .put("parentTitle", page.optString("title")).put("appended", appended),
            )
        }

        get("/api/files/preview") {            if (!call.authorize()) return@get
            val path = call.request.queryParameters["path"] ?: return@get call.error("缺少 path", HttpStatusCode.BadRequest)
            val file = db.file(path); if (!file.isFile) return@get call.error("文件不存在", HttpStatusCode.NotFound)
            val ext = file.extension.lowercase()
            val response = when (ext) {
                "docx", "xlsx", "pptx" -> JSONObject().put("kind", "office").put("ext", ext).put("url", "/api/files/raw?path=${encoded(path)}")
                "pdf" -> JSONObject().put("kind", "pdf").put("ext", ext).put("url", "/api/files/content?path=${encoded(path)}").put("extraction", db.extraction(path) ?: JSONObject.NULL)
                "png", "jpg", "jpeg", "gif", "webp", "svg" -> JSONObject().put("kind", "image").put("url", "/api/files/content?path=${encoded(path)}").put("extraction", db.extraction(path) ?: JSONObject.NULL)
                "md", "markdown" -> JSONObject().put("kind", "markdown").put("text", db.rawPage(path).orEmpty().substringAfter("\n---\n", db.rawPage(path).orEmpty()).trim())
                "txt", "json", "log", "yaml", "yml", "csv" -> JSONObject().put("kind", "text").put("text", db.readTextPreview(file, 200_000))
                else -> JSONObject().put("kind", "unsupported").put("ext", ext)
            }
            call.json(response)
        }
        get("/api/files/content") { if (call.authorize()) call.sendFile(inline = true) }
        get("/api/files/raw") { if (call.authorize()) call.sendFile(inline = false) }
        get("/api/files/open") { if (call.authorize()) call.sendFile(inline = false) }
        // 侧栏/预览页的「下载」别名（与 content/raw 同一实现，只是下载语义更明确）
        get("/api/files/download") { if (call.authorize()) call.sendFile(inline = false) }
        get("/api/files/extraction") {
            if (!call.authorize()) return@get
            val path = call.request.queryParameters["path"] ?: return@get call.error("缺少 path", HttpStatusCode.BadRequest)
            val extraction = db.extraction(path) ?: return@get call.error("尚无文字提取记录", HttpStatusCode.NotFound)
            call.json(JSONObject().put("extraction", extraction))
        }
        post("/api/files/extract") {
            if (!call.authorize()) return@post
            val body = call.body(); val pages = body.optJSONArray("embedded_pages")
                ?: return@post call.error("Android 端不执行 OCR；请使用本地内嵌文字提取", HttpStatusCode.NotImplemented)
            call.json(JSONObject().put("ok", true).put("extraction", db.saveExtraction(body.optString("path"), pages)))
        }
        post("/api/files/export") {
            if (!call.authorize()) return@post
            val body = call.body(); val paths = body.optJSONArray("paths") ?: JSONArray()
            val temp = File(db.root, "export-${UUID.randomUUID()}.zip")
            ZipOutputStream(temp.outputStream().buffered()).use { zip ->
                for (i in 0 until paths.length()) addZipFile(zip, db.file(paths.optString(i)), paths.optString(i))
            }
            call.download(temp, "${sanitizeFileName(body.optString("name", "导出"))}-${Instant.now().toString().take(10)}.zip")
        }
        delete("/api/files") {
            if (!call.authorize()) return@delete
            db.deleteFile(call.body().optString("path")); call.ok()
        }

        // 页面图片资产直链：/media/<父项id>/<文件名> → brain/assets/<父项id>/<文件名>。
        // 正文里存的是根相对路径，图片在阅读视图与编辑器预览里由浏览器直接解析（与 server routes/media.ts 同规则）。
        get("/media/{parentId}/{name}") {
            if (!call.authorize()) return@get
            val parentId = call.parameters["parentId"].orEmpty()
            val name = call.parameters["name"].orEmpty()
            val extension = name.substringAfterLast('.', "").lowercase()
            if (!PARENT_ID_REGEX.matches(parentId) || extension !in ASSET_EXTENSIONS) {
                return@get call.error("图片不存在", HttpStatusCode.NotFound)
            }
            val assets = File(db.brain, "assets").canonicalFile
            val file = File(assets, "$parentId/$name").canonicalFile
            if (!file.path.startsWith(assets.path + File.separator) || !file.isFile) {
                return@get call.error("图片不存在", HttpStatusCode.NotFound)
            }
            // 文件名是内容寻址的（<sha1-8>-<原名>），可以安全长缓存
            call.response.header(HttpHeaders.CacheControl, "private, max-age=31536000, immutable")
            call.response.header("X-Content-Type-Options", "nosniff")
            if (extension == "svg") call.response.header("Content-Security-Policy", "sandbox")
            call.response.header(HttpHeaders.ContentLength, file.length().toString())
            call.respondOutputStream(mime(extension)) { file.inputStream().use { it.copyTo(this, 64 * 1024) } }
        }

        get("/api/search") {
            if (!call.authorize()) return@get
            val q = call.request.queryParameters["q"].orEmpty().trim()
            if (q.isEmpty()) {
                call.json(JSONObject().put("hits", JSONArray()).put("synonyms", JSONArray()).put("synonymSource", "none"))
                return@get
            }
            val limitParam = call.request.queryParameters["limit"]?.let { "&limit=${encoded(it)}" }.orEmpty()
            // 已绑定中枢且在线时优先走中枢检索（方案 C：AI 实时同义词扩展）；
            // 离线、未绑定或中枢异常时无缝回退本地检索 + 只读内置同义词兜底。
            if (agent.configured()) {
                val remote = runCatching {
                    withContext(Dispatchers.IO) { agent.request("GET", "/api/search?q=${encoded(q)}$limitParam", null) }
                }.getOrNull()
                if (remote != null && remote.status in 200..299 && remote.body.isNotEmpty()) {
                    val type = runCatching { ContentType.parse(remote.contentType) }.getOrDefault(ContentType.Application.Json)
                    call.response.header(HttpHeaders.CacheControl, "no-store")
                    call.response.header(HttpHeaders.ContentLength, remote.body.size.toString())
                    withContext(Dispatchers.IO) {
                        call.respondOutputStream(type, HttpStatusCode.OK) { write(remote.body) }
                    }
                    return@get
                }
            }
            call.json(db.searchWithMeta(q))
        }
        get("/api/graph") {
            if (!call.authorize()) return@get
            call.json(
                db.graph(
                    call.request.queryParameters["scope"],
                    call.request.queryParameters["id"],
                    call.request.queryParameters["depth"]?.toIntOrNull(),
                    call.request.queryParameters["limit"],
                ),
            )
        }
        get("/api/jobs") {
            if (!call.authorize()) return@get
            // 手机端没有任务队列，但侧栏的「提炼中 / 提炼失败」徽标读的是这里。灵感提炼的
            // 队列状态由同步轮从中枢带下来（sync_idea_distill_pending / _failed），按 web 端
            // 期望的 job 形状发出去：kind=idea_distill + status + payload.path，id 只要各不相同
            // 即可（web 端按 id 取某条路径上最新的一条任务）。
            val active = JSONArray()
            val recent = JSONArray()
            var id = 1L
            fun emit(paths: String, status: String, into: JSONArray) {
                val parsed = runCatching { JSONArray(db.setting(paths) ?: "[]") }.getOrDefault(JSONArray())
                for (i in 0 until parsed.length()) {
                    val p = parsed.optString(i)
                    if (p.isBlank()) continue
                    into.put(JSONObject()
                        .put("id", id++)
                        .put("kind", "idea_distill")
                        .put("status", status)
                        .put("stage", if (status == "failed") "提炼失败" else "提炼中")
                        .put("progress", 0)
                        .put("payload", JSONObject().put("path", p)))
                }
            }
            emit("sync_idea_distill_pending", "running", active)
            emit("sync_idea_distill_failed", "failed", recent)
            call.json(JSONObject().put("active", active).put("recent", recent).put("queue", JSONObject().put("running", active.length() > 0)))
        }

        // Docker 内置 Agent：Android 只代理交互面，模型配置、dsh 进程和长任务仍留在中枢。
        get("/api/assistant/status") { call.proxyAgent("GET", "/api/assistant/status") }
        // 模型/思考强度下拉：读中枢的模型目录（含全局记住的选择）；选择经 chat-preference 写到中枢（换会话、重启都记住）
        get("/api/assistant/models") { call.proxyAgent("GET", "/api/assistant/models") }
        put("/api/assistant/chat-preference") { call.proxyAgent("PUT", "/api/assistant/chat-preference", call.receiveText()) }
        get("/api/assistant/sessions") { call.proxyAgent("GET", "/api/assistant/sessions") }
        post("/api/assistant/sessions") { call.proxyAgent("POST", "/api/assistant/sessions", call.receiveText()) }
        // 会话归档：批量归档/恢复/删除与自动归档规则（手机菜单里的「已归档」「管理」都走这两条）
        post("/api/assistant/sessions/bulk") {
            call.proxyAgent("POST", "/api/assistant/sessions/bulk", call.receiveText())
        }
        put("/api/assistant/session-policy") {
            call.proxyAgent("PUT", "/api/assistant/session-policy", call.receiveText())
        }
        // 历史对话整理：自定义分组与拖动顺序（与桌面端读写的同一份中枢会话数据）
        get("/api/assistant/session-groups") { call.proxyAgent("GET", "/api/assistant/session-groups") }
        put("/api/assistant/session-groups") {
            call.proxyAgent("PUT", "/api/assistant/session-groups", call.receiveText())
        }
        post("/api/assistant/sessions/arrange") {
            call.proxyAgent("POST", "/api/assistant/sessions/arrange", call.receiveText())
        }
        get("/api/assistant/sessions/{id}") {
            call.proxyAgent("GET", "/api/assistant/sessions/${encoded(call.parameters["id"].orEmpty())}")
        }
        patch("/api/assistant/sessions/{id}") {
            call.proxyAgent("PATCH", "/api/assistant/sessions/${encoded(call.parameters["id"].orEmpty())}", call.receiveText())
        }
        delete("/api/assistant/sessions/{id}") {
            call.proxyAgent("DELETE", "/api/assistant/sessions/${encoded(call.parameters["id"].orEmpty())}")
        }
        post("/api/assistant/sessions/{id}/runs") {
            call.proxyAgent("POST", "/api/assistant/sessions/${encoded(call.parameters["id"].orEmpty())}/runs", call.receiveText())
        }
        get("/api/assistant/runs/active") { call.proxyAgent("GET", "/api/assistant/runs/active") }
        get("/api/assistant/runs/{id}/events") {
            call.proxyAgentEvents("/api/assistant/runs/${encoded(call.parameters["id"].orEmpty())}/events")
        }
        get("/api/assistant/runs/{id}") {
            call.proxyAgent("GET", "/api/assistant/runs/${encoded(call.parameters["id"].orEmpty())}")
        }
        post("/api/assistant/runs/{id}/cancel") {
            call.proxyAgent("POST", "/api/assistant/runs/${encoded(call.parameters["id"].orEmpty())}/cancel", "{}")
        }
        post("/api/assistant/runs/{id}/retry") {
            call.proxyAgent("POST", "/api/assistant/runs/${encoded(call.parameters["id"].orEmpty())}/retry", "{}")
        }
        post("/api/assistant/runs/{id}/ingest") {
            call.proxyAgent("POST", "/api/assistant/runs/${encoded(call.parameters["id"].orEmpty())}/ingest", "{}")
        }
        post("/api/assistant/questions/{id}/answer") {
            call.proxyAgent("POST", "/api/assistant/questions/${encoded(call.parameters["id"].orEmpty())}/answer", call.receiveText())
        }

        // v1.5.1「安卓端补齐 Agent 与自动化配置」：手机不跑 dsh、也不持有模型 Key，
        // 设置 → Agent 与自动化里的配置全部窄代理到已绑定的中枢（成员令牌鉴权），
        // 由中枢的 dsh 进程执行，API Key 只存中枢且接口只回显脱敏后的值。
        // 下面与 server/src/routes/agentConsole.ts（内置 Agent 控制台 BFF）一一对应：
        // 方法、路径、路径参数同名，路径参数一律 encoded(...) 后再拼进上游地址。
        get("/api/agent-console/status") { call.proxyAgent("GET", "/api/agent-console/status") }
        post("/api/agent-console/restart") { call.proxyAgent("POST", "/api/agent-console/restart", "{}") }
        post("/api/agent-console/stop") { call.proxyAgent("POST", "/api/agent-console/stop", "{}") }
        get("/api/agent-console/models") { call.proxyAgent("GET", "/api/agent-console/models") }
        put("/api/agent-console/models/default") { call.proxyAgent("PUT", "/api/agent-console/models/default", call.receiveText()) }
        put("/api/agent-console/models/official") { call.proxyAgent("PUT", "/api/agent-console/models/official", call.receiveText()) }
        put("/api/agent-console/models/providers/{id}") {
            call.proxyAgent("PUT", "/api/agent-console/models/providers/${encoded(call.parameters["id"].orEmpty())}", call.receiveText())
        }
        delete("/api/agent-console/models/providers/{id}") {
            call.proxyAgent("DELETE", "/api/agent-console/models/providers/${encoded(call.parameters["id"].orEmpty())}")
        }
        post("/api/agent-console/models/discover") { call.proxyAgent("POST", "/api/agent-console/models/discover", call.receiveText()) }
        post("/api/agent-console/models/resolve") { call.proxyAgent("POST", "/api/agent-console/models/resolve", call.receiveText()) }
        get("/api/agent-console/plugins") { call.proxyAgent("GET", "/api/agent-console/plugins") }
        patch("/api/agent-console/plugins/config/{cardKey}") {
            call.proxyAgent("PATCH", "/api/agent-console/plugins/config/${encoded(call.parameters["cardKey"].orEmpty())}", call.receiveText())
        }
        patch("/api/agent-console/plugins/toggle") { call.proxyAgent("PATCH", "/api/agent-console/plugins/toggle", call.receiveText()) }
        get("/api/agent-console/advanced") { call.proxyAgent("GET", "/api/agent-console/advanced") }
        put("/api/agent-console/advanced/session-log") { call.proxyAgent("PUT", "/api/agent-console/advanced/session-log", call.receiveText()) }
        get("/api/agent-console/settings/{ns}") {
            call.proxyAgent("GET", "/api/agent-console/settings/${encoded(call.parameters["ns"].orEmpty())}")
        }
        // 视频理解模型配置（v1.5.1 从通用 /api/settings 拆出的窄接口，见 server routes/videoConfig.ts）：
        // GET → { settings: { video_config }, status }，纯 JSON 透传（status 含 configured / model / missing 等，不含 API Key）；
        // PUT 只认 enabled（模型与 Key 在中枢的「内置 Agent 控制台 → 模型」里配，手机只读状态、改开关）。
        get("/api/settings/video-config") { call.proxyHub("GET", "/api/settings/video-config") }
        put("/api/settings/video-config") { call.proxyHub("PUT", "/api/settings/video-config", call.receiveText()) }
        // 编辑器「语音输入」：手机没有模型也没有 Key，状态、专用 ASR 配置与录音转写都窄代理到中枢
        //（转写在有 SenseVoice 本机模型 / 专用 ASR / 音频模型的那台设备上完成；录音只在请求里存在，
        // 不落手机存储、不进同步）。本机模型也下载到中枢，手机只转发准备/进度/取消；
        // 专用 ASR 配置存中枢的 speech_asr_config，接口只回显「已配置」，Key 不下发手机。
        get("/api/speech/status") { call.proxyHub("GET", "/api/speech/status") }
        get("/api/speech/asr-config") { call.proxyHub("GET", "/api/speech/asr-config") }
        put("/api/speech/asr-config") { call.proxyHub("PUT", "/api/speech/asr-config", call.receiveText()) }
        delete("/api/speech/asr-config") { call.proxyHub("DELETE", "/api/speech/asr-config") }
        get("/api/speech/local/status") { call.proxyHub("GET", "/api/speech/local/status") }
        post("/api/speech/local/prepare") { call.proxyHub("POST", "/api/speech/local/prepare", "{}") }
        post("/api/speech/local/cancel") { call.proxyHub("POST", "/api/speech/local/cancel", "{}") }
        post("/api/speech/transcribe") {
            call.proxyHubUpload("/api/speech/transcribe", defaultField = "audio", triggerSync = false)
        }
        // 自动整理（梦境思考）：状态 / 计划 / 立即运行 / 停止都由中枢的 dsh 执行，手机只转发操作。
        get("/api/assistant/dream") { call.proxyAgent("GET", "/api/assistant/dream") }
        put("/api/assistant/dream") { call.proxyAgent("PUT", "/api/assistant/dream", call.receiveText()) }
        post("/api/assistant/dream/run") { call.proxyAgent("POST", "/api/assistant/dream/run", "{}") }
        post("/api/assistant/dream/stop") { call.proxyAgent("POST", "/api/assistant/dream/stop", "{}") }
        // 工具与手册：直接读中枢的 /api/guide（与 MCP kb_guide / CLI engram guide 同源）
        get("/api/guide") { call.proxyAgent("GET", "/api/guide") }

        // 客户调研与 Agent 会话共用中枢；手机只转发任务操作，不持有模型凭据。
        get("/api/customer-research") { call.proxyAgent("GET", "/api/customer-research") }
        post("/api/customer-research") { call.proxyAgent("POST", "/api/customer-research", call.receiveText()) }
        put("/api/customer-research/rules") { call.proxyAgent("PUT", "/api/customer-research/rules", call.receiveText()) }
        post("/api/customer-research/stop") { call.proxyAgent("POST", "/api/customer-research/stop", call.receiveText()) }
        // 记录清除、覆盖/新版本选择与手动入库同样落中枢：手机只转发，知识库文件的增删仍由中枢执行。
        post("/api/customer-research/existing") { call.proxyAgent("POST", "/api/customer-research/existing", call.receiveText()) }
        post("/api/customer-research/delete") { call.proxyAgent("POST", "/api/customer-research/delete", call.receiveText()) }
        post("/api/customer-research/save") { call.proxyAgent("POST", "/api/customer-research/save", call.receiveText()) }

        // 任务看板：状态、重新生成与「自动提炼间隔」都落中枢（本机不跑 dsh），与上面几条一样窄代理。
        // 间隔也代理的原因：手机上看到的看板本来就来自中枢，到没到期由中枢按它自己的设置算，
        // 这个开关不代理就会出现「设置页能看不能改」。
        get("/api/tasks/board") { call.proxyAgent("GET", "/api/tasks/board") }
        post("/api/tasks/board/refresh") { call.proxyAgent("POST", "/api/tasks/board/refresh", "{}") }
        post("/api/tasks/board/complete") { call.proxyAgent("POST", "/api/tasks/board/complete", call.receiveText()) }
        get("/api/tasks/board/config") { call.proxyAgent("GET", "/api/tasks/board/config") }
        put("/api/tasks/board/config") { call.proxyAgent("PUT", "/api/tasks/board/config", call.receiveText()) }

        // 本机原件离线也可见；中枢在线时用「中枢成功响应 > 上次缓存 > 本地磁盘推导」合并状态。
        //
        // 关键（2026-11 用户报障「已整理（已入库/已转换）在其他端变回待整理」）：
        // 不能再用 `sync.connected` 一票否决——它进后台/任一轮失败都会 false，那会让已整理
        // 在冷启动、离线、同步瞬断时倒回待整理。失败时静默降级到缓存/本地推导，绝不下调状态。
        get("/api/inbox/items") {
            if (!call.authorize()) return@get
            val deleted = db.outbox().filter { it.optString("kind") == "delete" }.map { it.optString("target") }.toSet()
            var hubRows: JSONArray? = null
            var hubStatuses: List<InboxItemStatus>? = null
            if (agent.configured()) {
                runCatching { agent.request("GET", "/api/inbox/items") }
                    .onSuccess { remote ->
                        if (remote.status == 200) {
                            runCatching { JSONObject(String(remote.body, Charsets.UTF_8)).optJSONArray("items") }
                                .getOrNull()?.let { rows ->
                                    hubRows = rows
                                    val parsed = parseHubInboxStatuses(rows, System.currentTimeMillis())
                                    hubStatuses = parsed
                                    // 只有中枢成功响应才覆盖缓存：失败时保留上次已知状态（离线不回退）
                                    db.saveInboxStatusCache(parsed)
                                }
                        }
                    }
                    .onFailure { logInboxStatusFallback(it) }
            }
            val items = linkedMapOf<String, JSONObject>()
            db.inboxItems().forEach { items[it.getString("path")] = it }
            // 本机推导状态直接取自已构建的条目（避免再扫一遍 收集箱/转换结果 + 原始资料/文档）
            val localStatuses = items.values.map { statusOfLocalItem(it) }
            val merged = InboxStatusMerge.merge(localStatuses, db.inboxStatusCache(), hubStatuses)
            // 中枢行的展示字段（能力位/提示/转换任务/时间）优先用中枢那份；状态统一由 merged 决定
            hubRows?.let { rows ->
                for (i in 0 until rows.length()) {
                    val row = rows.optJSONObject(i) ?: continue
                    val path = row.optString("path")
                    if (!InboxFiles.contains(path) || SafePaths.isTransientOrHidden(path) || path in deleted) continue
                    val existing = items[path]
                    if (existing != null) copyHubDisplayFields(existing, row) else items[path] = row
                }
            }
            for ((path, item) in items) merged[path]?.let { applyInboxStatus(item, it) }
            val sorted = items.values.sortedByDescending { it.optLong("mtime") }
            val counts = JSONObject().put("all", sorted.size)
            for (status in listOf("pending", "converted", "adopted", "converting", "failed")) counts.put(status, sorted.count { it.optString("status") == status })
            call.json(JSONObject().put("items", JSONArray(sorted)).put("counts", counts))
        }
        post("/api/inbox/upload") { call.proxyHubUpload() }
        post("/api/inbox/fetch-url") { call.proxyHub("POST", "/api/inbox/fetch-url", call.receiveText()) }
        get("/api/inbox/download") {
            if (!call.authorize()) return@get
            val file = db.inboxFile(call.request.queryParameters["path"].orEmpty())
            if (file.isFile) {
                call.response.header(HttpHeaders.ContentDisposition, "attachment; filename*=UTF-8''${encoded(file.name)}")
                call.respondOutputStream(ContentType.Application.OctetStream) { file.inputStream().use { it.copyTo(this, 64 * 1024) } }
            } else call.proxyHubDownload()
        }
        delete("/api/inbox/items") {
            if (!call.authorize()) return@delete
            val body = call.body()
            val path = body.optString("path")
            if (db.inboxFile(path).isFile) {
                db.deleteFile(path)
                sync.request(false)
                call.json(JSONObject().put("ok", true))
            } else call.proxyHub("DELETE", "/api/inbox/items", body.toString())
        }
        get("/api/inbox/derived-path") {
            call.proxyHub("GET", "/api/inbox/derived-path?path=${encoded(call.request.queryParameters["path"].orEmpty())}")
        }
        get("/api/inbox/derived") {
            call.proxyHub("GET", "/api/inbox/derived?path=${encoded(call.request.queryParameters["path"].orEmpty())}")
        }
        // 查看原文（提炼结果卡的预览）：文本 / 媒体描述走 JSON 窄代理；内联内容单独支持 Range 流式转发
        get("/api/inbox/source") {
            call.proxyHub("GET", "/api/inbox/source?path=${encoded(call.request.queryParameters["path"].orEmpty())}")
        }
        get("/api/inbox/content") { call.proxyHubInlineContent() }
        post("/api/inbox/adopt") { call.proxyHub("POST", "/api/inbox/adopt", call.receiveText()) }
        post("/api/inbox/convert") { call.proxyHub("POST", "/api/inbox/convert", call.receiveText()) }
        // 视频理解模型：本机没有模型也没有浏览器，状态探测与连通性测试都窄代理到中枢
        get("/api/inbox/video-status") { call.proxyHub("GET", "/api/inbox/video-status") }
        post("/api/inbox/video-test") { call.proxyHub("POST", "/api/inbox/video-test", call.receiveText()) }
        // 收集箱提炼设置（独立提炼模型 + B站字幕/画面策略）：只存引用与选项，不含 Key，窄代理到中枢
        get("/api/inbox/config") { call.proxyHub("GET", "/api/inbox/config") }
        put("/api/inbox/config") { call.proxyHub("PUT", "/api/inbox/config", call.receiveText()) }
        // 收集箱行「让 Agent 总结并转换」：中枢建「收集箱处理」会话并立刻起一轮，由内置 Agent 读原件（窄代理，手机不跑 dsh）
        post("/api/inbox/agent-task") { call.proxyHub("POST", "/api/inbox/agent-task", call.receiveText()) }

        // 记一条灵感：标题由中枢的模型拟、落盘前再按知识库既有写法勘误并把正文整理精炼一遍，
        // 本机没有模型，预览与落盘两步都窄代理到中枢
        post("/api/ideas/preview") { call.proxyHub("POST", "/api/ideas/preview", call.receiveText()) }
        post("/api/ideas") { call.proxyHub("POST", "/api/ideas", call.receiveText()) }
        // 提炼状态与重试也要代理：手机记的灵感照样在中枢入队提炼，缺了这两条，手机上既不弹
        // 「提炼完成」通知、灵感页永远显示未提炼、重试按钮只会报「暂时没法重新提交」
        get("/api/ideas/{id}/distill") {
            val id = encoded(call.parameters["id"].orEmpty())
            call.proxyHub("GET", "/api/ideas/$id/distill")
        }
        post("/api/ideas/{id}/distill/retry") {
            val id = encoded(call.parameters["id"].orEmpty())
            call.proxyHub("POST", "/api/ideas/$id/distill/retry", call.receiveText())
        }

        get("/api/trash") { if (call.authorize()) call.json(db.trash()) }
        post("/api/trash/restore") { if (call.authorize()) call.json(db.restoreTrash(call.body().ids())) }
        delete("/api/trash") { if (call.authorize()) call.json(db.deleteTrash(call.body().ids())) }
        delete("/api/trash/all") { if (call.authorize()) call.json(db.emptyTrash()) }

        get("/api/settings") { if (call.authorize()) call.json(JSONObject().put("settings", db.publicSettings())) }
        put("/api/settings") {
            if (!call.authorize()) return@put
            val body = call.body()
            // 白名单与 server PUBLIC_SETTINGS 对齐；DDNS / 一键接入 token 在 Android 上没有意义，显式忽略。
            // home_layout = 首页自定义看板布局（JSON 字符串，前端 store 归一化）——手机端也要能存住，
            // 否则拖完模块一刷新就回默认布局。
            for (key in SyncPreferences.keys) if (body.has(key)) {
                val value = body.optString(key)
                if (db.setting(key) != value) {
                    db.setSetting(key, value)
                    SyncPreferences(db).stamp(key)
                    db.enqueue("preference", key)
                }
            }
            call.ok()
        }

        /*
         * 安卓端 OTA（APK 在线升级）：检查与下载都在后台线程跑，这些端点只负责触发 + 读状态，
         * 界面按固定间隔轮询 state（下载几十 MB 不能占着请求线程）；安装交给宿主的 Activity。
         */
        get("/api/app-update/state") { if (call.authorize()) call.json(appUpdate.stateJson()) }
        put("/api/app-update/config") {
            if (!call.authorize()) return@put
            appUpdate.saveConfig(call.body()); call.json(appUpdate.stateJson())
        }
        post("/api/app-update/check") {
            if (!call.authorize()) return@post
            appUpdate.requestCheck(); call.json(appUpdate.stateJson())
        }
        post("/api/app-update/download") {
            if (!call.authorize()) return@post
            appUpdate.requestDownload(); call.json(appUpdate.stateJson())
        }
        post("/api/app-update/install") {
            if (!call.authorize()) return@post
            // 权限没开 / 包没下完 / 不在前台：AppUpdater 抛 IllegalArgumentException，
            // 由 StatusPages 统一变成 400 + {error}，界面直接显示这句人话
            call.json(appUpdate.install())
        }
        post("/api/app-update/install-permission") {
            if (!call.authorize()) return@post
            appUpdate.openInstallSettings(); call.ok()
        }
        post("/api/app-update/notifications") {
            if (!call.authorize()) return@post
            call.json(JSONObject().put("ok", true).put("notificationsEnabled", appUpdate.requestNotifications()))
        }
        get("/api/settings/backup") {
            if (!call.authorize()) return@get
            val temp = createBackup(); call.download(temp, "engram-backup-${Instant.now().toString().take(10)}.zip")
        }
        post("/api/settings/restore") {
            if (!call.authorize()) return@post
            var password = ""; var archive: File? = null
            call.receiveMultipart(formFieldLimit = MAX_BACKUP_BYTES).forEachPart { part ->
                when (part) {
                    is PartData.FormItem -> if (part.name == "password") password = part.value
                    is PartData.FileItem -> {
                        val target = File(db.root, "restore-${UUID.randomUUID()}.zip")
                        try {
                            part.provider().toInputStream().use { input -> target.outputStream().use { copyLimited(input, it, MAX_BACKUP_BYTES) } }
                            archive = target
                        } catch (error: Exception) {
                            target.delete()
                            throw error
                        }
                    }
                    else -> Unit
                }
                part.dispose()
            }
            if (!db.checkPassword(password)) { archive?.delete(); return@post call.error("密码错误", HttpStatusCode.Unauthorized) }
            val result = restoreBackup(archive ?: return@post call.error("未选择备份文件", HttpStatusCode.BadRequest))
            call.json(JSONObject().put("ok", true).put("needsRestart", false).put("files", result))
        }
        post("/api/settings/wipe") {
            if (!call.authorize()) return@post
            if (!db.checkPassword(call.body().optString("password"))) return@post call.error("密码错误", HttpStatusCode.Unauthorized)
            val count = db.knowledgeFileCount(); db.wipe()
            call.json(JSONObject().put("ok", true).put("fileCount", count).put("reportCount", 0).put("cancelledJobs", 0))
        }
        // 清空 AI 整理日志（保留知识正文）：与 server 同语义，Android 无关系表故 relationCount 恒 0
        post("/api/settings/wipe-ai-logs") {
            if (!call.authorize()) return@post
            if (!db.checkPassword(call.body().optString("password"))) return@post call.error("密码错误", HttpStatusCode.Unauthorized)
            call.json(JSONObject().put("ok", true).put("fileCount", db.wipeAiLogs()).put("relationCount", 0).put("cancelledJobs", 0))
        }

        get("/api/sync/status") {
            if (!call.authorize()) return@get
            call.json(syncStatus())
        }
        // 同步详情抽屉：分页 / 筛选 / 清空都落在本机 sync_log 上。
        // 中枢的 /api/sync/log 只对 owner 开放，成员端（手机只有成员令牌）拿不到，所以本地实现。
        get("/api/sync/log") {
            if (!call.authorize()) return@get
            val params = call.request.queryParameters
            val limit = (params["limit"]?.toIntOrNull() ?: 200).coerceIn(1, 2000)
            val page = db.syncLogs(
                limit = limit,
                before = params["before"]?.toLongOrNull(),
                level = params["level"]?.takeIf { it == "info" || it == "warn" || it == "error" },
                q = params["q"]?.takeIf { it.isNotBlank() },
                // 「视角」「事件」筛选与桌面端同一套参数（此前被静默丢掉，点了不生效）
                scope = params["scope"]?.takeIf { it == "hub" || it == "member" || it == "app" },
                event = params["event"]?.takeIf { it.isNotBlank() },
            )
            page.put("status", syncStatus())
            call.json(page)
        }
        delete("/api/sync/log") {
            if (!call.authorize()) return@delete
            call.json(JSONObject().put("ok", true).put("cleared", db.clearSyncLog()))
        }
        post("/api/sync/config") {
            if (!call.authorize()) return@post
            val body = call.body()
            // 双栈参数独立于绑定信息：设置页只改阈值时不能把 role/enabled 当默认值处理（会误改角色）
            if (body.has("dual_stack")) saveDualStackConfig(body.optJSONObject("dual_stack") ?: JSONObject())
            // 「优先局域网」开关同理独立于绑定：设置页 / 侧栏胶囊只改它一个字段
            if (body.has("prefer_lan")) sync.setPreferLan(body.optBoolean("prefer_lan"))
            if (body.has("categories")) {
                SyncPreferences(db).saveCategories(body.optJSONObject("categories") ?: error("同步分类配置无效"))
                requestSync(true)
            }
            val touchesBinding = body.has("role") || body.has("hub_url") || body.has("hub_token") || body.has("enabled")
            if (!touchesBinding) return@post call.ok()
            val role = body.optString("role", "member")
            require(role == "none" || role == "member") { "Android 只能作为同步成员" }
            if (role == "member") {
                val url = body.optString("hub_url", db.setting("sync_hub_url").orEmpty()).trimEnd('/')
                val token = body.optString("hub_token")
                require(url.startsWith("http://") || url.startsWith("https://")) { "中枢地址无效" }
                // 绑定前先记住旧中枢：地址变了或换了一枚令牌就是换了中枢，增量游标不能跨中枢沿用
                val previousHub = db.setting("sync_hub_url").orEmpty()
                val previousToken = secrets.get("sync_hub_token").orEmpty()
                if (token.isNotBlank()) secrets.put("sync_hub_token", token)
                require(!secrets.get("sync_hub_token").isNullOrBlank()) { "请填写绑定令牌" }
                db.setSetting("sync_hub_url", url); db.setSetting("sync_enabled", if (body.optBoolean("enabled", true)) "1" else "0")
                if (body.has("direct_urls")) {
                    val incoming = body.optJSONArray("direct_urls") ?: JSONArray()
                    val valid = JSONArray()
                    for (i in 0 until incoming.length()) incoming.optString(i).trimEnd('/').takeIf { it.startsWith("http://") || it.startsWith("https://") }?.let(valid::put)
                    db.setSetting("sync_direct_urls", valid.toString())
                }
                if (previousHub.isBlank() || url != previousHub || (token.isNotBlank() && token != previousToken)) {
                    sync.resetCursor("更换了同步中枢")
                }
            } else {
                db.setSetting("sync_enabled", "0"); secrets.put("sync_hub_token", null)
                sync.resetCursor("已解除同步绑定")
            }
            db.setSetting("sync_role", role); call.ok(); if (role == "member") sync.request(false)
        }
        post("/api/sync/pairing/join") {
            if (!call.authorize()) return@post
            val invite = PairingInvite.parse(call.body().optString("link"))
                ?: return@post call.error("邀请链接无效，请从中枢重新复制或扫码", HttpStatusCode.BadRequest)
            if ((db.setting("sync_role") ?: "none") != "none") {
                return@post call.error("本设备已参与同步，请先解除绑定", HttpStatusCode.Conflict)
            }
            val name = try {
                withContext(Dispatchers.IO) {
                    val connection = URL("${invite.hubUrl}/api/sync/pairing/verify").openConnection() as HttpURLConnection
                    connection.connectTimeout = 8000; connection.readTimeout = 8000
                    connection.instanceFollowRedirects = false
                    connection.setRequestProperty("Authorization", "Bearer ${invite.token}")
                    try {
                        val status = connection.responseCode
                        if (status == 401 || status == 403) throw IllegalArgumentException("邀请令牌已失效，请在中枢重新生成邀请")
                        require(status == 200) { "中枢无法确认配对，请检查中枢角色及版本" }
                        val bytes = connection.inputStream.use { it.readBytesLimited(16384) }
                        val result = JSONObject(String(bytes, Charsets.UTF_8))
                        require(result.optBoolean("ok") && result.has("name")) { "中枢未确认配对" }
                        result.getString("name")
                    } finally { connection.disconnect() }
                }
            } catch (error: IllegalArgumentException) {
                return@post call.error(error.message ?: "配对失败", HttpStatusCode.BadRequest)
            } catch (_: Exception) {
                return@post call.error("无法连接配对中枢，请检查网络和邀请地址后重试", HttpStatusCode.BadGateway)
            }
            if ((db.setting("sync_role") ?: "none") != "none") {
                return@post call.error("本设备的同步角色已改变，请刷新后重试", HttpStatusCode.Conflict)
            }
            secrets.put("sync_hub_token", invite.token)
            db.setSetting("sync_hub_url", invite.hubUrl)
            db.setSetting("sync_direct_urls", "[]")
            db.setSetting("sync_device_label", name)
            db.setSetting("sync_role", "member"); db.setSetting("sync_enabled", "1")
            // 全新的绑定：游标归零，下一轮走全量对账把内容与账本一次对齐（旧绑定残留的游标
            // 对新中枢没有意义，继续用会静默取回 0 条）
            sync.resetCursor("已通过邀请链接绑定中枢")
            call.json(JSONObject().put("ok", true).put("name", name).put("hubUrl", invite.hubUrl))
            sync.request(false)
        }
        post("/api/sync/reconcile") { if (call.authorize()) { sync.request(true); call.ok() } }
        // 后台同步（Android 独有，见 BackgroundSyncPolicy / SyncGraceService）：
        // 宽限窗口现状 + 两枚运行时权限（通知 / 电池优化）缺哪个。
        get("/api/sync/background") {
            if (!call.authorize()) return@get
            call.json(backgroundStatus())
        }
        // 设置页的「申请权限」：弹系统对话框只能由 Activity 做，交给宿主（BackgroundSyncHost）转到 UI 线程。
        post("/api/sync/background/permissions") {
            if (!call.authorize()) return@post
            val requested = backgroundSyncHost?.requestBackgroundSyncPermissions() ?: false
            call.json(backgroundStatus().put("requested", requested))
        }

        get("/") { call.serveAsset("index.html") }
        get("/{path...}") {
            val requested = call.parameters.getAll("path")?.joinToString("/").orEmpty().ifBlank { "index.html" }
            if (requested.startsWith("api/")) return@get call.error("接口不存在", HttpStatusCode.NotFound)
            // 段数不对或文件不存在的图片请求不能回落成 index.html，否则 <img> 拿到一页 HTML 只会显示破图
            if (requested.startsWith("media/")) return@get call.error("图片不存在", HttpStatusCode.NotFound)
            call.serveAsset(requested)
        }
    }

    private suspend fun ApplicationCall.body(): JSONObject = receiveText().takeIf { it.isNotBlank() }?.let(::JSONObject) ?: JSONObject()
    private fun ApplicationCall.isAuthed() = request.cookies[SESSION_COOKIE] == sessionToken
    private suspend fun ApplicationCall.authorize(): Boolean {
        if (isAuthed()) return true
        error("未授权", HttpStatusCode.Unauthorized); return false
    }
    private fun ApplicationCall.setSession() = response.header(HttpHeaders.SetCookie, "$SESSION_COOKIE=$sessionToken; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000")
    private suspend fun ApplicationCall.ok() = json(JSONObject().put("ok", true))
    private suspend fun ApplicationCall.error(message: String, status: HttpStatusCode) = json(JSONObject().put("error", message), status)
    private suspend fun ApplicationCall.json(value: Any, status: HttpStatusCode = HttpStatusCode.OK) = respondText(value.toString(), ContentType.Application.Json, status)

    /** /api/sync/status 与同步详情抽屉共用的状态对象（字段名对齐 server，web 两处都按这套读） */
    private fun syncStatus(): JSONObject {
        val dualStack = currentDualStackConfig()
        return JSONObject()
            .put("categories", SyncPreferences(db).categories())
            .put("role", db.setting("sync_role") ?: "none")
            .put("enabled", db.setting("sync_enabled") == "1")
            .put("connected", sync.connected).put("running", sync.isRunning()).put("syncing", sync.isRunning())
            .put("reconciling", false).put("revision", 0)
            .put("hubUrl", db.setting("sync_hub_url") ?: "")
            .put("directUrls", JSONArray(db.setting("sync_direct_urls") ?: "[]"))
            .put("hubToken", if (secrets.get("sync_hub_token").isNullOrBlank()) "" else "••••••••")
            .put("nodeId", db.setting("sync_node_id") ?: "").put("cursor", db.setting("sync_cursor")?.toLongOrNull() ?: 0)
            .put("pending", db.outboxCount()).put("pendingPulls", sync.pendingPulls).put("syncProgress", sync.syncProgress)
            .put("lastSyncAt", sync.lastSyncAt)
            // 本机内容版本号：每落地一项同步改动 +1。前端靠它在对账进行中就逐步刷新文件树/首页，
            // 而不是等整轮跑完（旧行为：首次全量对账期间侧栏与首页一直是空的）。
            .put("contentRevision", db.contentRevision())
            // 日志只带尾巴：状态条与「立即同步」只认最新一条事件时间，完整逐项记录走 /api/sync/log
            .put("lastError", sync.lastError).put("log", db.logs(STATUS_LOG_TAIL)).put("peers", JSONArray())
            // 双栈连接：配置 + 每个中枢域名的实时协议族（设置页「双栈连接」按 server 同一套字段读）
            .put(
                "dualStack",
                JSONObject()
                    .put("enabled", dualStack.enabled)
                    .put("failureThreshold", dualStack.failureThreshold)
                    .put("failureWindowMs", dualStack.failureWindowMs)
                    .put("probeAfterSuccesses", dualStack.probeAfterSuccesses)
                    .put("connectTimeoutMs", dualStack.connectTimeoutMs)
                    .put(
                        "hosts",
                        JSONArray().apply {
                            DualStack.status().forEach { host ->
                                put(
                                    JSONObject()
                                        .put("host", host.host)
                                        .put("family", host.family)
                                        .put("familyLabel", host.familyLabel)
                                        .put("consecutiveFailures", host.consecutiveFailures)
                                        .put("failureMs", host.failureMs)
                                        .put("ipv4Successes", host.ipv4Successes)
                                        .put("probePending", host.probePending)
                                        .put("switchedAt", host.switchedAt?.let { Instant.ofEpochMilli(it).toString() } ?: JSONObject.NULL)
                                        .put("reason", host.reason ?: JSONObject.NULL)
                                )
                            }
                        }
                    )
            )
            // 本机在同步群组里的显示名（中枢配置的成员名，对账时学回）：设置页与对话抽屉都读它
            .put("deviceLabel", sync.deviceLabel()).put("deviceLabelSource", sync.deviceLabelSource())
            // 连接通道四态（局域网 / IPv6 / IPv4 / 已断开）与候选探测明细：侧栏状态胶囊、
            // 设置页「局域网优先」开关都按这套字段渲染（server sync/index.ts 的 link 同口径）
            .put("link", sync.linkStatus() ?: JSONObject.NULL)
            // 后台同步（Android 独有）：10 分钟宽限窗口 + 两枚运行时权限的现状
            .put("background", backgroundStatus())
            // 同步协议协商：本端协议/支持类型 + 本机版本 + 中枢身份（共享 Web 界面据此提示中枢落后）
            .put("protocol", SyncProtocol.VERSION)
            .put("supportedKinds", JSONArray(SyncProtocol.KINDS))
            .put("localVersion", appVersionName())
            .put("localCommit", "")
            .put("hub", sync.hubStatus() ?: JSONObject.NULL)
    }

    /** 本机 APK versionName（与 /api/sync/status 的 localVersion 同口径；取不到留空，界面会退回 APP_VERSION） */
    private fun appVersionName(): String = try {
        context.packageManager.getPackageInfo(context.packageName, 0).versionName ?: ""
    } catch (_: Exception) {
        ""
    }

    /**
     * 后台同步状态：`/api/sync/status` 的 `background` 字段与 `GET /api/sync/background` 共用。
     *
     * 桌面 / Docker 端没有这条路由也没有这个字段：前端按缺失整块隐藏（与 biometric / insets 同一套降级口径）。
     */
    private fun backgroundStatus(): JSONObject {
        val grace = sync.backgroundGrace()
        val notifications = SyncPermissions.notificationsGranted(context)
        val battery = SyncPermissions.batteryUnrestricted(context)
        val missing = BackgroundSyncPermissions.missing(Build.VERSION.SDK_INT, notifications, battery)
        return JSONObject()
            .put("supported", true)
            .put("enabled", wantsBackgroundSyncPermissions())
            .put("graceMs", BackgroundSyncPolicy.GRACE_MS)
            .put("graceMinutes", BackgroundSyncPolicy.GRACE_MINUTES)
            .put("active", grace.active)
            .put("remainingMs", grace.remainingMs)
            .put("permissions", JSONObject().put("notifications", notifications).put("battery", battery))
            .put("missing", JSONArray(missing))
    }

    private fun currentDualStackConfig(): DualStackConfig = DualStackConfig.fromSettings { key -> db.setting(key) }

    /** 保存双栈参数：缺省字段沿用当前值；越界值由 DualStackConfig.fromSettings 统一收敛 */
    private fun saveDualStackConfig(incoming: JSONObject) {
        val current = currentDualStackConfig()
        db.setSetting(DualStackConfig.KEY_ENABLED, if (incoming.optBoolean("enabled", current.enabled)) "1" else "0")
        if (incoming.has("failureThreshold")) {
            db.setSetting(DualStackConfig.KEY_FAILURES, incoming.optInt("failureThreshold", current.failureThreshold).toString())
        }
        if (incoming.has("failureWindowMs")) {
            db.setSetting(DualStackConfig.KEY_WINDOW_MS, incoming.optLong("failureWindowMs", current.failureWindowMs).toString())
        }
        if (incoming.has("probeAfterSuccesses")) {
            db.setSetting(DualStackConfig.KEY_PROBE_AFTER, incoming.optInt("probeAfterSuccesses", current.probeAfterSuccesses).toString())
        }
        if (incoming.has("connectTimeoutMs")) {
            db.setSetting(DualStackConfig.KEY_CONNECT_TIMEOUT_MS, incoming.optInt("connectTimeoutMs", current.connectTimeoutMs).toString())
        }
        // 从「关闭」重新打开：清掉学到的状态，让域名重新按 IPv6 优先试一遍
        if (!current.enabled && currentDualStackConfig().enabled) DualStack.reset()
    }

    /**
     * 收集箱与记灵感的窄代理：真正干活的是中枢（模型拟标题、语义转换、任务队列）。
     * 未绑定中枢时返回 409 + 一句能看懂的话，而不是让前端撞上兜底 404「接口不存在」。
     */
    private suspend fun ApplicationCall.proxyHub(method: String, path: String, requestBody: String? = null) {
        if (!authorize()) return
        if (!agent.configured()) return error(HUB_REQUIRED, HttpStatusCode.Conflict)
        val remote = withContext(Dispatchers.IO) { agent.request(method, path, requestBody) }
        if (remote.status == 401) return error(HUB_TOKEN_REJECTED, HttpStatusCode.BadGateway)
        // 窄代理写成功（转换/入库/记灵感/客户调研保存等）后立刻排一轮同步：中枢产出的
        // 新文件与状态没有 SSE 推送，只能靠同步轮回流本机；不触发就要等下一次前台事件。
        if (method != "GET" && remote.status in 200..299) sync.request(false)
        val type = runCatching { ContentType.parse(remote.contentType) }.getOrDefault(ContentType.Application.Json)
        response.header(HttpHeaders.CacheControl, "no-store")
        response.header(HttpHeaders.ContentLength, remote.body.size.toString())
        withContext(Dispatchers.IO) {
            respondOutputStream(type, HttpStatusCode.fromValue(remote.status)) { write(remote.body) }
        }
    }

    /**
     * 收集箱上传：把 WebView 发来的 multipart 原样流式转发到中枢，文件不整块进内存、不限单文件大小。
     *
     * 坑：Ktor 3 的 receiveMultipart(formFieldLimit) 卡的是**每一个 part**（文件 part 也算），
     * 不是只看表单字段。早先按 1 MB 传，超过 1 MB 的照片/视频会在 forEachPart 里抛
     * 「Limit of 1048576 bytes exceeded while searching for "----WebKitFormBoundary…"」，
     * 整份文件存不进收集箱（手机端导入 HEIC 照片就是这么失败的）。阈值见 MultipartLimits。
     */
    private suspend fun ApplicationCall.proxyHubUpload(
        targetPath: String = "/api/inbox/upload",
        defaultField: String = "file",
        triggerSync: Boolean = true,
    ) {
        if (!authorize()) return
        if (!agent.configured()) return error(HUB_REQUIRED, HttpStatusCode.Conflict)
        val boundary = "----EngramAndroid${UUID.randomUUID().toString().replace("-", "")}"
        val remote = withContext(Dispatchers.IO) { agent.openMultipart(targetPath, boundary) }
        try {
            remote.doOutput = true
            remote.setChunkedStreamingMode(64 * 1024)
            val (status, bytes) = withContext(Dispatchers.IO) {
                remote.outputStream.buffered(64 * 1024).use { output ->
                    receiveMultipart(formFieldLimit = MultipartLimits.HUB_UPLOAD_BYTES).forEachPart { part ->
                        when (part) {
                            is PartData.FormItem -> {
                                // 阈值放到文件口径后，表单字段（dir / sourceUrl）自己守一道小上限
                                val value = part.value.toByteArray(Charsets.UTF_8)
                                require(value.size <= MultipartLimits.HUB_FIELD_BYTES) { "表单字段「${part.name.orEmpty()}」过长" }
                                writeMultipartHeader(output, boundary, part.name.orEmpty().ifBlank { "dir" }, null, null)
                                output.write(value)
                                output.write(MULTIPART_CRLF)
                            }
                            is PartData.FileItem -> {
                                writeMultipartHeader(
                                    output,
                                    boundary,
                                    part.name.orEmpty().ifBlank { defaultField },
                                    sanitizeFileName(part.originalFileName ?: "file"),
                                    part.contentType?.toString(),
                                )
                                part.provider().toInputStream().use { input -> input.copyTo(output, 64 * 1024) }
                                output.write(MULTIPART_CRLF)
                            }
                            else -> Unit
                        }
                        part.dispose()
                    }
                    output.write("--$boundary--\r\n".toByteArray(Charsets.UTF_8))
                }
                val code = remote.responseCode
                val source = if (code in 200..299) remote.inputStream else remote.errorStream
                val payload = source?.use { it.readBytesLimited(MAX_HUB_JSON_BYTES) } ?: ByteArray(0)
                code to payload
            }
            // 收集箱上传成功（中枢已落盘）同样立刻排一轮同步：文件与转换状态都要靠同步轮拉回本机。
            // 语音转写这类一次性请求没有新增内容，调用方传 triggerSync=false 跳过。
            if (status in 200..299 && triggerSync) sync.request(false)
            response.header(HttpHeaders.CacheControl, "no-store")
            response.header(HttpHeaders.ContentLength, bytes.size.toString())
            withContext(Dispatchers.IO) {
                respondOutputStream(ContentType.Application.Json, HttpStatusCode.fromValue(status)) { write(bytes) }
            }
        } finally {
            remote.disconnect()
        }
    }

    /** 收集箱原件下载：流式转发中枢响应（原件可能远大于 JSON 代理的响应上限）。 */
    private suspend fun ApplicationCall.proxyHubDownload() {
        if (!authorize()) return
        if (!agent.configured()) return error(HUB_REQUIRED, HttpStatusCode.Conflict)
        val path = request.queryParameters["path"].orEmpty()
        if (path.isBlank()) return error("缺少 path", HttpStatusCode.BadRequest)
        val remote = withContext(Dispatchers.IO) { agent.stream("/api/inbox/download?path=${encoded(path)}", "application/octet-stream") }
        val connection = remote.connection
        try {
            if (remote.status !in 200..299) {
                val message = withContext(Dispatchers.IO) {
                    connection.errorStream?.bufferedReader()?.use { it.readText().take(16_384) }.orEmpty()
                }
                return error(message.ifBlank { "中枢返回 HTTP ${remote.status}" }, HttpStatusCode.fromValue(remote.status))
            }
            response.header(HttpHeaders.ContentDisposition, connection.getHeaderField(HttpHeaders.ContentDisposition) ?: "attachment")
            response.header(HttpHeaders.CacheControl, "no-store")
            withContext(Dispatchers.IO) {
                respondOutputStream(ContentType.Application.OctetStream) {
                    connection.inputStream.use { input -> input.copyTo(this, 64 * 1024) }
                }
            }
        } finally {
            connection.disconnect()
        }
    }

    /** 原文预览的内联内容：本机有原件直接内联返回（支持 Range），否则按相同语义流式代理中枢。 */
    private suspend fun ApplicationCall.proxyHubInlineContent() {
        if (!authorize()) return
        val path = request.queryParameters["path"].orEmpty()
        if (path.isBlank()) return error("缺少 path", HttpStatusCode.BadRequest)
        if (!InboxFiles.contains(path)) return error("路径无效", HttpStatusCode.BadRequest)
        val local = runCatching { db.inboxFile(path) }.getOrNull()
        if (local != null && local.isFile) {
            val type = mime(local.extension)
            val range = request.header(HttpHeaders.Range)?.let { parseRange(it, local.length()) }
            response.header(HttpHeaders.ContentDisposition, "inline; filename*=UTF-8''${encoded(local.name)}")
            response.header(HttpHeaders.AcceptRanges, "bytes")
            response.header(HttpHeaders.CacheControl, "private, no-cache")
            if (range != null) {
                response.header(HttpHeaders.ContentRange, "bytes ${range.first}-${range.last}/${local.length()}")
                response.header(HttpHeaders.ContentLength, (range.last - range.first + 1).toString())
                respondOutputStream(type, HttpStatusCode.PartialContent) {
                    FileChannel.open(local.toPath(), StandardOpenOption.READ).use { channel ->
                        channel.position(range.first)
                        copyCount(Channels.newInputStream(channel), this, range.last - range.first + 1)
                    }
                }
            } else {
                response.header(HttpHeaders.ContentLength, local.length().toString())
                respondOutputStream(type) { local.inputStream().use { it.copyTo(this, 64 * 1024) } }
            }
            return
        }
        if (!agent.configured()) return error(HUB_REQUIRED, HttpStatusCode.Conflict)
        val remote = withContext(Dispatchers.IO) {
            agent.stream("/api/inbox/content?path=${encoded(path)}", "*/*", request.header(HttpHeaders.Range))
        }
        val connection = remote.connection
        try {
            if (remote.status !in 200..299) {
                val message = withContext(Dispatchers.IO) {
                    connection.errorStream?.bufferedReader()?.use { it.readText().take(16_384) }.orEmpty()
                }
                return error(message.ifBlank { "中枢返回 HTTP ${remote.status}" }, HttpStatusCode.fromValue(remote.status))
            }
            response.header(HttpHeaders.ContentDisposition, "inline")
            response.header(HttpHeaders.AcceptRanges, "bytes")
            response.header(HttpHeaders.CacheControl, "private, no-cache")
            connection.getHeaderField(HttpHeaders.ContentLength)?.let { response.header(HttpHeaders.ContentLength, it) }
            connection.getHeaderField(HttpHeaders.ContentRange)?.let { response.header(HttpHeaders.ContentRange, it) }
            withContext(Dispatchers.IO) {
                respondOutputStream(ContentType.parse(remote.contentType), HttpStatusCode.fromValue(remote.status)) {
                    connection.inputStream.use { input -> input.copyTo(this, 64 * 1024) }
                }
            }
        } finally {
            connection.disconnect()
        }
    }

    private suspend fun ApplicationCall.proxyAgent(method: String, path: String, requestBody: String? = null) {
        if (!authorize()) return
        val remote = withContext(Dispatchers.IO) { agent.request(method, path, requestBody) }
        if (remote.status == 401) return error(
            "Docker 中枢拒绝了成员令牌。请检查绑定令牌，并将中枢更新到支持手机 Agent 的版本。",
            HttpStatusCode.BadGateway,
        )
        val type = runCatching { ContentType.parse(remote.contentType) }.getOrDefault(ContentType.Application.Json)
        response.header(HttpHeaders.CacheControl, "no-store")
        response.header(HttpHeaders.ContentLength, remote.body.size.toString())
        withContext(Dispatchers.IO) {
            respondOutputStream(type, HttpStatusCode.fromValue(remote.status)) { write(remote.body) }
        }
    }

    private suspend fun ApplicationCall.proxyAgentEvents(path: String) {
        if (!authorize()) return
        val remote = withContext(Dispatchers.IO) { agent.stream(path) }
        val connection = remote.connection
        try {
            if (remote.status !in 200..299) {
                if (remote.status == 401) return error(
                    "Docker 中枢拒绝了成员令牌。请检查绑定令牌，并将中枢更新到支持手机 Agent 的版本。",
                    HttpStatusCode.BadGateway,
                )
                val message = withContext(Dispatchers.IO) {
                    connection.errorStream?.bufferedReader()?.use { it.readText().take(16_384) }.orEmpty()
                }
                return error(message.ifBlank { "Docker Agent 返回 HTTP ${remote.status}" }, HttpStatusCode.fromValue(remote.status))
            }
            response.header(HttpHeaders.CacheControl, "no-cache")
            response.header(HttpHeaders.Connection, "keep-alive")
            withContext(Dispatchers.IO) {
                respondOutputStream(ContentType.Text.EventStream) {
                    connection.inputStream.use { input ->
                        val buffer = ByteArray(8 * 1024)
                        while (true) {
                            val count = input.read(buffer)
                            if (count < 0) break
                            write(buffer, 0, count)
                            flush()
                        }
                    }
                }
            }
        } finally {
            connection.disconnect()
        }
    }

    /**
     * 中枢 /api/inbox/items 的行 → 合并用状态。
     *
     * updatedAt 统一记为「本次响应时刻」：合并优先级要求「中枢成功响应（最新）> 缓存 > 本地推导」，
     * 每次成功响应都整体刷新时间戳，旧缓存自然被压下去。
     */
    private fun parseHubInboxStatuses(rows: JSONArray, observedAt: Long): List<InboxItemStatus> {
        val out = ArrayList<InboxItemStatus>(rows.length())
        for (i in 0 until rows.length()) {
            val row = rows.optJSONObject(i) ?: continue
            val path = row.optString("path")
            if (!InboxFiles.contains(path) || SafePaths.isTransientOrHidden(path)) continue
            out += InboxItemStatus(
                path = path,
                status = row.optString("status").ifBlank { InboxItemStatus.PENDING },
                derivedPath = row.optString("derivedPath").takeIf { it.isNotBlank() && !row.isNull("derivedPath") },
                adoptedPath = row.optString("adoptedPath").takeIf { it.isNotBlank() && !row.isNull("adoptedPath") },
                error = row.optString("error"),
                updatedAt = observedAt,
            )
        }
        return out
    }

    /**
     * 中枢条目的展示字段拷贝到本机条目（能力位 / 提示 / 转换任务 / 时间）。
     *
     * 只拷展示字段，不拷 status / derivedPath / adoptedPath——状态统一由 InboxStatusMerge 决定，
     * 避免中枢一旦把 pending 写进来就直接覆盖本机「产物已存在」的事实。
     */
    private fun copyHubDisplayFields(local: JSONObject, hub: JSONObject) {
        for (key in listOf("capability", "hint", "error", "jobId", "assistantSessionId", "video",
                "mtime", "name", "rel", "ext", "size", "category")) {
            if (!hub.has(key) || hub.isNull(key)) continue
            local.put(key, hub.get(key))
        }
    }

    /** 本机 inboxItems() 条目 → 合并用状态（updatedAt=0：磁盘推导没有观测时刻，让缓存/中枢优先） */
    private fun statusOfLocalItem(item: JSONObject): InboxItemStatus {
        val derived = item.optString("derivedPath").takeIf { it.isNotBlank() && !item.isNull("derivedPath") }
        val adopted = item.optString("adoptedPath").takeIf { it.isNotBlank() && !item.isNull("adoptedPath") }
        return InboxItemStatus(
            path = item.optString("path"),
            status = item.optString("status").ifBlank { InboxItemStatus.PENDING },
            derivedPath = derived,
            adoptedPath = adopted,
            error = item.optString("error"),
            updatedAt = 0L,
            artifactOnDisk = derived != null || adopted != null,
        )
    }

    private fun applyInboxStatus(item: JSONObject, status: InboxItemStatus) {
        item.put("status", status.status)
        item.put("derivedPath", status.derivedPath ?: JSONObject.NULL)
        item.put("adoptedPath", status.adoptedPath ?: JSONObject.NULL)
        item.put("error", status.error)
    }

    /** 中枢收集箱状态读取失败：静默降级（用缓存/本地推导），10 分钟最多记一条，避免离线刷屏 */
    private fun logInboxStatusFallback(error: Throwable) {
        val now = System.currentTimeMillis()
        val last = db.setting("sync_inbox_status_warn_at")?.toLongOrNull() ?: 0L
        if (now - last < INBOX_STATUS_WARN_INTERVAL_MS) return
        db.setSetting("sync_inbox_status_warn_at", now.toString())
        db.log(
            "warn",
            "inbox-status-fallback",
            "收集箱状态读取中枢失败：" + (error.message ?: error.javaClass.simpleName) + "（显示上次已知状态）",
        )
    }

    private suspend fun ApplicationCall.sendFile(inline: Boolean) {
        val path = request.queryParameters["path"] ?: return error("缺少 path", HttpStatusCode.BadRequest)
        val file = db.file(path); if (!file.isFile) return error("文件不存在", HttpStatusCode.NotFound)
        val type = mime(file.extension)
        response.header(HttpHeaders.ContentDisposition, "${if (inline) "inline" else "attachment"}; filename*=UTF-8''${encoded(file.name)}")
        response.header(HttpHeaders.AcceptRanges, "bytes")
        val range = request.header(HttpHeaders.Range)?.let { parseRange(it, file.length()) }
        if (range != null) {
            response.header(HttpHeaders.ContentRange, "bytes ${range.first}-${range.last}/${file.length()}")
            response.header(HttpHeaders.ContentLength, (range.last - range.first + 1).toString())
            respondOutputStream(type, HttpStatusCode.PartialContent) {
                FileChannel.open(file.toPath(), StandardOpenOption.READ).use { channel ->
                    channel.position(range.first)
                    copyCount(Channels.newInputStream(channel), this, range.last - range.first + 1)
                }
            }
        } else {
            response.header(HttpHeaders.ContentLength, file.length().toString())
            respondOutputStream(type) { file.inputStream().use { it.copyTo(this, 64 * 1024) } }
        }
    }

    private suspend fun ApplicationCall.download(file: File, name: String) {
        response.header(HttpHeaders.ContentDisposition, "attachment; filename*=UTF-8''${encoded(name)}")
        response.header(HttpHeaders.ContentLength, file.length().toString())
        respondOutputStream(ContentType("application", "zip")) {
            try { file.inputStream().use { it.copyTo(this, 64 * 1024) } }
            finally { file.delete() }
        }
    }

    /** 启动时清理异常退出残留的导出备份包、恢复暂存与过期分享临时文件 */
    private fun cleanupStaleArchives() {
        val cutoff = System.currentTimeMillis() - 60 * 60 * 1000L
        db.root.listFiles()?.forEach { f ->
            if ((f.name.startsWith("backup-") && f.name.endsWith(".zip"))
                || f.name.startsWith("restore-staging-")
            ) {
                runCatching { if (f.lastModified() < cutoff) f.deleteRecursively() }
            }
        }
        context.cacheDir.listFiles()?.forEach { f ->
            if (f.name.startsWith("engram-share-") && f.lastModified() < cutoff) {
                runCatching { f.delete() }
            }
        }
    }

    private suspend fun ApplicationCall.serveAsset(requested: String) {
        val clean = requested.substringBefore('?').trimStart('/').takeIf { it.split('/').none { part -> part == ".." } } ?: "index.html"
        val candidate = "public/$clean"
        var resolved = candidate
        val opened: InputStream = runCatching { context.assets.open(candidate) }.getOrElse {
            resolved = "public/index.html"
            context.assets.open(resolved)
        }
        try {
            val extension = resolved.substringAfterLast('.', "html")
            val length = opened.available().toLong()
            response.header(HttpHeaders.ContentLength, length.toString())
            if (resolved.startsWith("public/assets/") || resolved.startsWith("public/vendor/")) {
                response.header(HttpHeaders.CacheControl, "public, max-age=31536000, immutable")
            } else {
                response.header(HttpHeaders.CacheControl, "no-cache")
            }
            // APK 内可能包含数 MB 的编辑器/PDF 资源。禁止 readBytes() 整块进堆，固定 64 KiB 流式发送。
            respondOutputStream(mime(extension)) {
                opened.use { input -> input.copyTo(this, 64 * 1024) }
            }
        } catch (error: Throwable) {
            runCatching { opened.close() }
            throw error
        }
    }

    private fun createBackup(): File {
        val target = File(db.root, "backup-${UUID.randomUUID()}.zip")
        ZipOutputStream(target.outputStream().buffered()).use { zip ->
            val manifest = JSONObject().put("format", "engram-portable-backup").put("version", 2).put("createdAt", Instant.now().toString())
            addZipBytes(zip, "manifest.json", manifest.toString(2).toByteArray())
            addZipBytes(zip, "portable-metadata.json", db.portableMetadata().toString().toByteArray())
            db.brain.walkTopDown().filter { it.isFile && !it.canonicalPath.contains("${File.separator}.trash${File.separator}") }.forEach { file ->
                val rel = file.canonicalPath.removePrefix(db.brain.canonicalPath + File.separator).replace('\\', '/')
                addZipFile(zip, file, "brain/$rel")
            }
        }
        return target
    }

    private fun restoreBackup(archive: File): Int {
        val staging = File(db.root, "restore-staging-${UUID.randomUUID()}")
        val stagedBrain = File(staging, "brain")
        var metadata: JSONObject? = null; var files = 0; var expanded = 0L; var portableV2 = false
        try {
            stagedBrain.mkdirs()
            ZipInputStream(archive.inputStream().buffered()).use { zip ->
                while (true) {
                    val entry = zip.nextEntry ?: break
                    val name = entry.name.replace('\\', '/').trimStart('/')
                    require(name.split('/').none { it == ".." || it.isEmpty() }) { "备份包含非法路径" }
                    if (!entry.isDirectory && name == "manifest.json") {
                        val bytes = zip.readBytesLimited(1024L * 1024); expanded += bytes.size
                        val manifest = JSONObject(String(bytes))
                        portableV2 = manifest.optString("format") == "engram-portable-backup" && manifest.optInt("version") == 2
                    } else if (!entry.isDirectory && name == "portable-metadata.json") {
                        val bytes = zip.readBytesLimited(20L * 1024 * 1024); expanded += bytes.size; metadata = JSONObject(String(bytes))
                    } else if (!entry.isDirectory && name.startsWith("brain/")) {
                        val rel = name.removePrefix("brain/"); val target = File(stagedBrain, rel).canonicalFile
                        require(target.path.startsWith(stagedBrain.canonicalPath + File.separator)) { "备份包含越界路径" }
                        target.parentFile?.mkdirs(); target.outputStream().use { output -> expanded += copyLimited(zip, output, MAX_FILE_BYTES) }
                        files++
                    }
                    require(expanded <= MAX_BACKUP_BYTES) { "备份解压后过大" }
                    zip.closeEntry()
                }
            }
            require(files > 0 || portableV2) { "备份缺少 brain/ 内容" }
            db.replaceBrain(stagedBrain, metadata)
            return files
        } finally { archive.delete(); staging.deleteRecursively() }
    }

    companion object {
        const val PORT = 18182
        const val BASE_URL = "http://127.0.0.1:18182"
        private const val SESSION_COOKIE = "engram_local_session"
        private const val MAX_FILE_BYTES = 200L * 1024 * 1024
        private const val MAX_BACKUP_BYTES = 1024L * 1024 * 1024
        private const val MAX_HUB_JSON_BYTES = 4L * 1024 * 1024
        /** 单张图片资产上限（与 server routes/assets.ts 的 MAX_ASSET_BYTES 一致） */
        private const val MAX_ASSET_BYTES = 12L * 1024 * 1024
        /** /api/sync/status 里带的同步日志尾巴条数：状态条与「立即同步」只认最新事件时间 */
        private const val STATUS_LOG_TAIL = 30
        /** 收集箱状态读取失败的告警节流：离线时每 10 分钟最多一条，别刷屏 */
        private const val INBOX_STATUS_WARN_INTERVAL_MS = 10 * 60_000L
        private const val HUB_REQUIRED = "请先在多端同步中绑定 Docker 中枢：收集箱与记灵感都用中枢的模型和任务队列"
        private const val HUB_TOKEN_REJECTED = "Docker 中枢拒绝了成员令牌。请检查绑定令牌，并将中枢更新到支持手机端的版本。"
        /** 图片资产目录名白名单：页面 id（UUID）或未归属池，同时挡掉 `..`、绝对路径等穿越写法（与 server lib/pageAssets.ts 同规则） */
        private val PARENT_ID_REGEX = Regex("^[A-Za-z0-9_-]{1,64}$")
        private val ASSET_EXTENSIONS = setOf("png", "jpg", "jpeg", "gif", "webp", "svg", "avif", "bmp")
        private val MULTIPART_CRLF = "\r\n".toByteArray(Charsets.UTF_8)
        @Volatile private var instance: EngramLocalServer? = null
        /** 权限宿主（MainActivity）：只有 Activity 能弹系统权限界面，见 [BackgroundSyncHost] */
        @Volatile private var backgroundSyncHost: BackgroundSyncHost? = null

        @JvmStatic fun setBackgroundSyncHost(host: BackgroundSyncHost?) {
            backgroundSyncHost = host
        }

        @JvmStatic fun getInstance(context: Context): EngramLocalServer = instance ?: synchronized(this) {
            instance ?: EngramLocalServer(context.applicationContext).also { instance = it }
        }
        @JvmStatic fun peek(): EngramLocalServer? = instance

        private fun randomToken(): String = ByteArray(32).also(SecureRandom()::nextBytes).joinToString("") { "%02x".format(it) }
        /** 转发 multipart 时手写分段头：文件名按 UTF-8 写出，与中枢 `defParamCharset: 'utf8'` 对齐（中文名不乱码）。 */
        private fun writeMultipartHeader(output: java.io.OutputStream, boundary: String, field: String, fileName: String?, contentType: String?) {
            val header = buildString {
                append("--").append(boundary).append("\r\n")
                append("Content-Disposition: form-data; name=\"").append(field.replace("\"", "")).append('"')
                if (fileName != null) append("; filename=\"").append(fileName.replace("\"", "")).append('"')
                append("\r\n")
                if (contentType != null) append("Content-Type: ").append(contentType).append("\r\n")
                append("\r\n")
            }
            output.write(header.toByteArray(Charsets.UTF_8))
        }
        private fun JSONObject.optStringOrNull(key: String) = if (!has(key) || isNull(key)) null else optString(key).takeIf { it.isNotBlank() }
        private fun JSONObject.ids(): List<String> = (optJSONArray("ids") ?: JSONArray()).let { arr -> (0 until arr.length()).mapNotNull { arr.optString(it).takeIf(String::isNotBlank) } }
        private fun JSONArray.contains(value: String) = (0 until length()).any { optString(it) == value }
        private fun JSONArray.filter(predicate: (JSONObject) -> Boolean) = JSONArray().also { out -> for (i in 0 until length()) optJSONObject(i)?.takeIf(predicate)?.let(out::put) }
        private fun decoded(value: String) = URLDecoder.decode(value, "UTF-8")
        private fun encoded(value: String) = java.net.URLEncoder.encode(value, "UTF-8").replace("+", "%20")
        private fun sanitizeFileName(value: String) = File(value).name.replace(Regex("[\\\\/:*?\"<>|]"), "-").ifBlank { "file" }
        private fun mime(ext: String): ContentType = when (ext.lowercase()) {
            "html" -> ContentType.Text.Html; "js", "mjs" -> ContentType("application", "javascript"); "css" -> ContentType.Text.CSS
            "json" -> ContentType.Application.Json; "pdf" -> ContentType.Application.Pdf
            "png" -> ContentType.Image.PNG; "jpg", "jpeg" -> ContentType.Image.JPEG; "gif" -> ContentType.Image.GIF
            "webp" -> ContentType("image", "webp")
            "svg" -> ContentType("image", "svg+xml"); "avif" -> ContentType("image", "avif"); "bmp" -> ContentType("image", "bmp"); "txt", "md", "markdown" -> ContentType.Text.Plain
            "mp4", "m4v" -> ContentType("video", "mp4"); "mov" -> ContentType("video", "quicktime")
            "webm" -> ContentType("video", "webm")
            "mp3" -> ContentType("audio", "mpeg"); "wav" -> ContentType("audio", "wav"); "m4a" -> ContentType("audio", "mp4")
            "aac" -> ContentType("audio", "aac"); "ogg" -> ContentType("audio", "ogg"); "flac" -> ContentType("audio", "flac")
            "amr" -> ContentType("audio", "amr")
            "woff" -> ContentType("font", "woff"); "woff2" -> ContentType("font", "woff2")
            "ico" -> ContentType("image", "x-icon"); "webmanifest" -> ContentType.Application.Json
            else -> ContentType.Application.OctetStream
        }
        private fun parseRange(value: String, size: Long): LongRange? {
            val match = Regex("bytes=(\\d+)-(\\d*)").matchEntire(value) ?: return null
            val start = match.groupValues[1].toLongOrNull() ?: return null
            val end = match.groupValues[2].toLongOrNull() ?: (size - 1)
            if (start < 0 || start >= size || end < start) return null
            return start..minOf(end, size - 1)
        }
        private fun copyCount(input: java.io.InputStream, output: java.io.OutputStream, requested: Long) {
            var remaining = requested; val buffer = ByteArray(64 * 1024)
            while (remaining > 0) { val read = input.read(buffer, 0, minOf(buffer.size.toLong(), remaining).toInt()); if (read < 0) break; output.write(buffer, 0, read); remaining -= read }
        }
        private fun copyLimited(input: java.io.InputStream, output: java.io.OutputStream, limit: Long = MAX_FILE_BYTES): Long {
            var total = 0L; val buffer = ByteArray(64 * 1024)
            while (true) { val read = input.read(buffer); if (read < 0) break; total += read; require(total <= limit) { "单文件超过 200 MB 上限" }; output.write(buffer, 0, read) }
            return total
        }
        private fun java.io.InputStream.readBytesLimited(limit: Long): ByteArray {
            val output = java.io.ByteArrayOutputStream(); copyLimited(this, output, limit); return output.toByteArray()
        }
        private fun addZipBytes(zip: ZipOutputStream, name: String, bytes: ByteArray) { zip.putNextEntry(ZipEntry(name)); zip.write(bytes); zip.closeEntry() }
        private fun addZipFile(zip: ZipOutputStream, file: File, name: String) { if (!file.isFile) return; zip.putNextEntry(ZipEntry(name.replace('\\', '/'))); file.inputStream().use { it.copyTo(zip, 64 * 1024) }; zip.closeEntry() }
    }
}
