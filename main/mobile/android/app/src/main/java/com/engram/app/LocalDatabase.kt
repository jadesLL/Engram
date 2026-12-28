package com.engram.app

import android.content.Context
import android.database.Cursor
import android.database.DefaultDatabaseErrorHandler
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.os.Build
import android.system.Os
import android.util.Base64
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.security.SecureRandom
import java.time.Instant
import java.util.UUID
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.PBEKeySpec

/** Android 本地知识库：Markdown/附件是事实源，SQLite 仅保存索引和设备状态。 */
class LocalDatabase(context: Context) : SQLiteOpenHelper(
    context,
    databasePath(context),
    null,
    6,
    DefaultDatabaseErrorHandler(),
) {
    val root = File(context.filesDir, "engram")
    val brain = File(root, "brain")
    private val trashRoot = File(brain, ".trash")
    private val lock = Any()
    private val appContext = context.applicationContext
    /** sync_log 当前行数（-1 = 还没数过）；只为「攒满上限再删一次」服务，不要求绝对精确 */
    private var logRows = -1
    /** 入库副本来源索引缓存：目录签名（mtime:文件数）+ 来源→副本（见 adoptedSourceIndex） */
    private var adoptedSourceCacheKey: String? = null
    private var adoptedSourceCacheValue: Map<String, File> = emptyMap()

    init {
        root.mkdirs()
        seedDirectories()
        sweepOrphanedTempFiles(root, brain)
        writableDatabase
        scan()
        adoptAllPageAssetsOnce()
    }

    private fun seedDirectories() {
        STANDARD_DIRECTORIES.forEach { File(brain, it).mkdirs() }
        trashRoot.mkdirs()
    }

    override fun onConfigure(db: SQLiteDatabase) {
        super.onConfigure(db)
        db.enableWriteAheadLogging()
        db.rawQuery("PRAGMA synchronous=NORMAL", null).use { }
        db.rawQuery("PRAGMA busy_timeout=5000", null).use { }
    }

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL("CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL)")
        db.execSQL("""CREATE TABLE pages(
            id TEXT PRIMARY KEY,path TEXT UNIQUE NOT NULL,title TEXT NOT NULL,type TEXT NOT NULL,
            tags TEXT NOT NULL DEFAULT '[]',summary TEXT NOT NULL DEFAULT '',content TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,updated_at TEXT NOT NULL,deleted INTEGER NOT NULL DEFAULT 0,
            word_count INTEGER NOT NULL DEFAULT 0,sync_revision INTEGER NOT NULL DEFAULT 0
        )""")
        db.execSQL("""CREATE TABLE files(
            id TEXT PRIMARY KEY,path TEXT UNIQUE NOT NULL,name TEXT NOT NULL,ext TEXT NOT NULL DEFAULT '',
            size INTEGER NOT NULL DEFAULT 0,text TEXT NOT NULL DEFAULT '',updated_at TEXT NOT NULL,
            deleted INTEGER NOT NULL DEFAULT 0
        )""")
        db.execSQL("""CREATE TABLE search_tokens(
            term TEXT NOT NULL,ref_type TEXT NOT NULL,ref_id TEXT NOT NULL,
            PRIMARY KEY(term,ref_type,ref_id)
        )""")
        db.execSQL("CREATE INDEX idx_search_ref ON search_tokens(ref_type,ref_id)")
        db.execSQL("""CREATE TABLE trash(
            id TEXT PRIMARY KEY,kind TEXT NOT NULL,original_path TEXT NOT NULL,stored_path TEXT NOT NULL,
            deleted_at TEXT NOT NULL,size INTEGER NOT NULL DEFAULT 0
        )""")
        db.execSQL("""CREATE TABLE sync_outbox(
            id INTEGER PRIMARY KEY AUTOINCREMENT,kind TEXT NOT NULL,target TEXT NOT NULL,old_path TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,UNIQUE(kind,target)
        )""")
        db.execSQL("""CREATE TABLE page_revisions(
            path TEXT NOT NULL,revision INTEGER NOT NULL,content TEXT NOT NULL,ts TEXT NOT NULL,
            PRIMARY KEY(path,revision)
        )""")
        db.execSQL("""CREATE TABLE evidence_snapshots(
            path TEXT PRIMARY KEY,payload TEXT NOT NULL,distilled INTEGER NOT NULL DEFAULT 0,updated_at TEXT NOT NULL
        )""")
        db.execSQL("""CREATE TABLE sync_log(
            id INTEGER PRIMARY KEY AUTOINCREMENT,ts TEXT NOT NULL,level TEXT NOT NULL,event TEXT NOT NULL,
            detail TEXT NOT NULL DEFAULT '',data TEXT NOT NULL DEFAULT ''
        )""")
        db.execSQL("CREATE TABLE file_extractions(path TEXT PRIMARY KEY,payload TEXT NOT NULL,updated_at TEXT NOT NULL)")
        db.execSQL("CREATE TABLE scan_state(path TEXT PRIMARY KEY,mtime INTEGER NOT NULL,size INTEGER NOT NULL,sha256 TEXT NOT NULL DEFAULT '')")
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        if (oldVersion < 2) db.execSQL("CREATE TABLE IF NOT EXISTS file_extractions(path TEXT PRIMARY KEY,payload TEXT NOT NULL,updated_at TEXT NOT NULL)")
        // v3 只新增文件库标准目录，不改表；目录由每次启动的 seedDirectories() 幂等补齐。
        if (oldVersion < 4) db.execSQL("CREATE TABLE IF NOT EXISTS scan_state(path TEXT PRIMARY KEY,mtime INTEGER NOT NULL,size INTEGER NOT NULL)")
        // v5：同步记录补结构化字段（抽屉展开详情 / 导出用），与 desktop 端 sync.jsonl 的 data 对齐
        if (oldVersion < 5) db.execSQL("ALTER TABLE sync_log ADD COLUMN data TEXT NOT NULL DEFAULT ''")
        // v6：search_tokens 主键已索引 term，删冗余索引补 (ref_type, ref_id) 索引；scan_state 缓存 sha256
        if (oldVersion < 6) {
            db.execSQL("DROP INDEX IF EXISTS idx_search_term")
            db.execSQL("CREATE INDEX IF NOT EXISTS idx_search_ref ON search_tokens(ref_type,ref_id)")
            runCatching { db.execSQL("ALTER TABLE scan_state ADD COLUMN sha256 TEXT NOT NULL DEFAULT ''") }
        }
    }

    fun setting(key: String): String? = synchronized(lock) {
        readableDatabase.rawQuery("SELECT value FROM settings WHERE key=?", arrayOf(key)).use {
            if (it.moveToFirst()) it.getString(0) else null
        }
    }

    fun setSetting(key: String, value: String) = synchronized(lock) {
        writableDatabase.execSQL("INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)", arrayOf(key, value))
    }

    fun authInitialized() = !setting("password_hash").isNullOrBlank()

    fun setPassword(password: String) {
        require(password.length >= 6) { "密码至少需要 6 位" }
        val salt = ByteArray(16).also(SecureRandom()::nextBytes)
        val algorithm = passwordAlgorithm()
        val spec = PBEKeySpec(password.toCharArray(), salt, 120_000, 256)
        val hash = SecretKeyFactory.getInstance(algorithm).generateSecret(spec).encoded
        setSetting("password_hash", "$algorithm:${Base64.encodeToString(salt, Base64.NO_WRAP)}:${Base64.encodeToString(hash, Base64.NO_WRAP)}")
    }

    fun checkPassword(password: String): Boolean {
        val stored = setting("password_hash") ?: return false
        val parts = stored.split(':')
        if (parts.size !in 2..3) return false
        return try {
            val algorithm = if (parts.size == 3) parts[0] else "PBKDF2WithHmacSHA256"
            val offset = if (parts.size == 3) 1 else 0
            val salt = Base64.decode(parts[offset], Base64.NO_WRAP)
            val expected = Base64.decode(parts[offset + 1], Base64.NO_WRAP)
            val actual = SecretKeyFactory.getInstance(algorithm)
                .generateSecret(PBEKeySpec(password.toCharArray(), salt, 120_000, 256)).encoded
            MessageDigest.isEqual(expected, actual)
        } catch (_: Exception) { false }
    }

    private fun passwordAlgorithm() =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) "PBKDF2WithHmacSHA256" else "PBKDF2WithHmacSHA1"

    fun scan() = synchronized(lock) {
        val startedAt = System.currentTimeMillis()
        val db = writableDatabase
        // 旧版同步可能把收集箱的 Markdown 当页面；升级时去掉知识索引，保留原文件。
        db.execSQL("DELETE FROM search_tokens WHERE ref_type='page' AND ref_id IN (SELECT id FROM pages WHERE path LIKE '收集箱/%')")
        db.execSQL("DELETE FROM search_tokens WHERE ref_type='file' AND ref_id IN (SELECT id FROM files WHERE path LIKE '收集箱/%')")
        db.execSQL("DELETE FROM pages WHERE path LIKE '收集箱/%'")
        val indexed = HashSet<String>()
        db.rawQuery("SELECT path FROM pages WHERE deleted=0 UNION SELECT path FROM files WHERE deleted=0", null).use { c ->
            while (c.moveToNext()) indexed.add(c.getString(0))
        }
        val state = HashMap<String, Pair<Long, Long>>()
        db.rawQuery("SELECT path,mtime,size FROM scan_state", null).use { c ->
            while (c.moveToNext()) state[c.getString(0)] = c.getLong(1) to c.getLong(2)
        }
        val seen = HashSet<String>()
        val refreshedPages = ArrayList<String>()
        var refreshed = 0
        var reused = 0
        db.beginTransaction()
        try {
            brain.walkTopDown().onEnter { it == brain || (it != trashRoot && !it.name.startsWith('.')) }.filter { it.isFile }.forEach { file ->
                val rel = relative(file)
                if (SafePaths.isTransientOrHidden(rel)) return@forEach
                seen.add(rel)
                val stamp = file.lastModified() to file.length()
                when {
                    indexed.contains(rel) && state[rel] == stamp -> reused++
                    // 旧版已为 App 私有文件建立索引；升级时只登记文件状态，避免整库重复解析。
                    indexed.contains(rel) && !state.containsKey(rel) -> { recordScanState(rel, file); reused++ }
                    !InboxFiles.contains(rel) && (file.extension.equals("md", true) || file.extension.equals("markdown", true)) -> { indexPageInternal(rel, false); refreshedPages += rel; refreshed++ }
                    else -> { indexFileInternal(rel, null, false); refreshed++ }
                }
            }
            db.rawQuery("SELECT id,path FROM pages WHERE deleted=0", null).use { c ->
                while (c.moveToNext()) if (!seen.contains(c.getString(1))) {
                    db.execSQL("UPDATE pages SET deleted=1 WHERE id=?", arrayOf(c.getString(0)))
                    db.execSQL("DELETE FROM search_tokens WHERE ref_type='page' AND ref_id=?", arrayOf(c.getString(0)))
                }
            }
            db.rawQuery("SELECT id,path FROM files WHERE deleted=0", null).use { c ->
                while (c.moveToNext()) if (!seen.contains(c.getString(1))) {
                    db.execSQL("UPDATE files SET deleted=1 WHERE id=?", arrayOf(c.getString(0)))
                    db.execSQL("DELETE FROM search_tokens WHERE ref_type='file' AND ref_id=?", arrayOf(c.getString(0)))
                }
            }
            for (path in state.keys) if (!seen.contains(path)) db.execSQL("DELETE FROM scan_state WHERE path=?", arrayOf(path))
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
        adoptedSourceCacheKey = null
        // 本轮重新索引过的页面顺手做一次图片归属收编（事务外执行：拷贝文件与写 outbox 都要能看到已提交行）
        for (rel in refreshedPages) adoptPageFile(rel)
        Log.i("EngramStartup", "scan complete: reused=$reused refreshed=$refreshed elapsedMs=${System.currentTimeMillis() - startedAt}")
    }

    private fun recordScanState(rel: String, file: File, sha256: String = "") {
        writableDatabase.execSQL(
            "INSERT OR REPLACE INTO scan_state(path,mtime,size,sha256) VALUES(?,?,?,?)",
            arrayOf(rel, file.lastModified(), file.length(), sha256),
        )
    }

    /** 基于 (mtime, size) 的文件 sha256 缓存：对账/回放未改动文件时跳过重复读盘计算 */
    fun cachedFileSha256(rel: String, file: File): String = synchronized(lock) {
        val mtime = file.lastModified()
        val size = file.length()
        readableDatabase.rawQuery("SELECT mtime,size,sha256 FROM scan_state WHERE path=?", arrayOf(rel)).use { c ->
            if (c.moveToFirst() && c.getLong(0) == mtime && c.getLong(1) == size) {
                val cached = c.getString(2)
                if (!cached.isNullOrBlank()) return@synchronized cached
            }
        }
        val hash = sha256(file)
        recordScanState(rel, file, hash)
        hash
    }

    /** 有界读取文本文件前 maxBytes 字节（避免超大文本整文件读入内存后再截断） */
    fun readTextPreview(file: File, maxBytes: Int = 200 * 1024): String = runCatching {
        file.inputStream().use { input ->
            val buf = ByteArray(maxBytes)
            var total = 0
            while (total < maxBytes) {
                val read = input.read(buf, total, maxBytes - total)
                if (read <= 0) break
                total += read
            }
            String(buf, 0, total, StandardCharsets.UTF_8)
        }
    }.getOrDefault("")

    private fun safe(rel: String): File {
        return SafePaths.resolve(brain, rel)
    }

    private fun isInTrash(file: File): Boolean = file.canonicalPath.startsWith(trashRoot.canonicalPath + File.separator)
    private fun relative(file: File): String = file.canonicalPath.removePrefix(brain.canonicalPath + File.separator).replace('\\', '/')
    private fun now() = Instant.now().toString()
    private fun newId() = UUID.randomUUID().toString()

    data class Markdown(val fields: LinkedHashMap<String, String>, val body: String)

    private fun parseMarkdown(raw: String): Markdown {
        val normalized = raw.replace("\r\n", "\n")
        if (!normalized.startsWith("---\n")) return Markdown(linkedMapOf(), normalized.trim())
        val end = normalized.indexOf("\n---\n", 4)
        if (end < 0) return Markdown(linkedMapOf(), normalized.trim())
        val fields = linkedMapOf<String, String>()
        normalized.substring(4, end).lines().forEach { line ->
            val colon = line.indexOf(':')
            if (colon > 0) fields[line.substring(0, colon).trim()] = line.substring(colon + 1).trim().trim('"', '\'')
        }
        return Markdown(fields, normalized.substring(end + 5).trim())
    }

    private fun field(fields: Map<String, String>, vararg names: String): String? = names.firstNotNullOfOrNull { fields[it] }

    private fun parseTags(value: String?): JSONArray {
        val arr = JSONArray()
        if (value.isNullOrBlank()) return arr
        val clean = value.trim().removePrefix("[").removeSuffix("]")
        clean.split(',', '，', '、').map { it.trim().trim('"', '\'') }.filter { it.isNotBlank() }.forEach(arr::put)
        return arr
    }

    private fun renderMarkdown(fields: LinkedHashMap<String, String>, body: String): String {
        val header = fields.entries.joinToString("\n") { (key, value) ->
            val rendered = if (value.startsWith("[") || value.matches(Regex("-?\\d+(\\.\\d+)?"))) value
            else "\"${value.replace("\"", "\\\"")}\""
            "$key: $rendered"
        }
        return "---\n$header\n---\n\n${body.trim()}\n"
    }

    private fun atomicWrite(file: File, bytes: ByteArray) {
        file.parentFile?.mkdirs()
        val temp = File(file.parentFile, ".${file.name}.${newId()}.tmp")
        temp.writeBytes(bytes)
        try { Os.rename(temp.absolutePath, file.absolutePath) }
        catch (error: Exception) { temp.delete(); throw error }
    }

    private fun invalidateAdoptedSourceCacheIfNeeded(rel: String) {
        if (rel.replace('\\', '/').startsWith("$DEFAULT_RAW_DIR/")) {
            adoptedSourceCacheKey = null
        }
    }

    private fun indexPage(rel: String, fromSync: Boolean = false): JSONObject = indexPageInternal(rel, true, fromSync)!!

    private fun indexPageInternal(rel: String, includeResult: Boolean, fromSync: Boolean = false): JSONObject? {
        if (InboxFiles.contains(rel)) return indexFileInternal(rel, null, includeResult)
        val file = safe(rel)
        val parsed = parseMarkdown(file.readText())
        val id = field(parsed.fields, "id") ?: newId()
        val title = field(parsed.fields, "标题", "title")?.takeIf { it.isNotBlank() } ?: file.nameWithoutExtension
        val type = field(parsed.fields, "类型", "type") ?: if (rel.startsWith("Wiki/概念/")) "concept" else "note"
        val tags = parseTags(field(parsed.fields, "标签", "tags"))
        val created = field(parsed.fields, "创建日期", "created") ?: now()
        val updated = field(parsed.fields, "更新日期", "updated") ?: Instant.ofEpochMilli(file.lastModified()).toString()
        val fields = parsed.fields
        var rewrite = false
        if (!fields.containsKey("id")) { fields["id"] = id; rewrite = true }
        if (!fields.containsKey("标题")) { fields["标题"] = title; fields.remove("title"); rewrite = true }
        if (!fields.containsKey("创建日期")) { fields["创建日期"] = created; fields.remove("created"); rewrite = true }
        if (!fields.containsKey("类型")) { fields["类型"] = type; fields.remove("type"); rewrite = true }
        // 同步落盘的页面不回写磁盘，避免修改 frontmatter 造成 SHA-256 漂移并在下次对账触发伪重推
        if (!fromSync && rewrite) atomicWrite(file, renderMarkdown(fields, parsed.body).toByteArray(StandardCharsets.UTF_8))
        val wordCount = parsed.body.count { it.code in 0x3400..0x9fff } + parsed.body.replace(Regex("[\\u3400-\\u9fff]"), " ").split(Regex("\\s+")).count { it.isNotBlank() }
        writableDatabase.execSQL(
            """INSERT OR REPLACE INTO pages(id,path,title,type,tags,summary,content,created_at,updated_at,deleted,word_count,sync_revision)
               VALUES(?,?,?,?,?,?,?,?,?,0,?,COALESCE((SELECT sync_revision FROM pages WHERE path=?),0))""",
            arrayOf(id, rel, title, type, tags.toString(), field(fields, "摘要", "summary") ?: "", parsed.body, created, updated, wordCount, rel),
        )
        reindex("page", id, "$title ${tags} ${parsed.body}")
        recordScanState(rel, file)
        invalidateAdoptedSourceCacheIfNeeded(rel)
        return if (includeResult) pageJson(id)!! else null
    }

    private fun indexFile(rel: String, extractedText: String? = null): JSONObject = indexFileInternal(rel, extractedText, true)!!

    private fun indexFileInternal(rel: String, extractedText: String?, includeResult: Boolean): JSONObject? {
        val file = safe(rel)
        val oldText = readableDatabase.rawQuery("SELECT text FROM files WHERE path=?", arrayOf(rel)).use { if (it.moveToFirst()) it.getString(0) else "" }
        val text = if (InboxFiles.contains(rel)) "" else extractedText ?: if (file.extension.lowercase() in setOf("txt", "csv", "json", "html", "xml")) readTextPreview(file) else oldText
        val id = readableDatabase.rawQuery("SELECT id FROM files WHERE path=?", arrayOf(rel)).use { if (it.moveToFirst()) it.getString(0) else newId() }
        writableDatabase.execSQL(
            """INSERT OR REPLACE INTO files(id,path,name,ext,size,text,updated_at,deleted) VALUES(?,?,?,?,?,?,?,0)""",
            arrayOf(id, rel, file.name, file.extension.lowercase(), file.length(), text, Instant.ofEpochMilli(file.lastModified()).toString()),
        )
        if (InboxFiles.contains(rel)) {
            writableDatabase.execSQL("DELETE FROM search_tokens WHERE ref_type='file' AND ref_id=?", arrayOf(id))
        } else reindex("file", id, "${file.name} $text")
        recordScanState(rel, file)
        invalidateAdoptedSourceCacheIfNeeded(rel)
        return if (includeResult) fileJson(id)!! else null
    }

    private fun tokens(text: String): Set<String> {
        val out = linkedSetOf<String>()
        Regex("[\\u3400-\\u9fff]+").findAll(text).forEach { match ->
            val run = match.value
            run.forEach { out += it.toString() }
            for (i in 0 until run.length - 1) out += run.substring(i, i + 2)
        }
        Regex("[A-Za-z0-9_]{2,}").findAll(text.lowercase()).forEach { out += it.value }
        return out
    }

    private fun reindex(type: String, id: String, text: String) {
        val db = writableDatabase
        val ownTx = !db.inTransaction()
        if (ownTx) db.beginTransaction()
        try {
            db.execSQL("DELETE FROM search_tokens WHERE ref_type=? AND ref_id=?", arrayOf(type, id))
            val stmt = db.compileStatement("INSERT OR IGNORE INTO search_tokens(term,ref_type,ref_id) VALUES(?,?,?)")
            tokens(text).forEach { term -> stmt.clearBindings(); stmt.bindString(1, term); stmt.bindString(2, type); stmt.bindString(3, id); stmt.executeInsert() }
            if (ownTx) db.setTransactionSuccessful()
        } finally {
            if (ownTx) db.endTransaction()
        }
    }

    private fun pageJson(id: String): JSONObject? = readableDatabase.rawQuery(
        "SELECT id,path,title,type,tags,summary,created_at,updated_at,word_count,sync_revision,content FROM pages WHERE id=? AND deleted=0",
        arrayOf(id),
    ).use { c -> if (!c.moveToFirst()) null else JSONObject().apply {
        put("id", c.getString(0)); put("path", c.getString(1)); put("title", c.getString(2)); put("type", c.getString(3))
        put("tags", JSONArray(c.getString(4))); put("summary", c.getString(5)); put("created_at", c.getString(6)); put("updated_at", c.getString(7))
        put("word_count", c.getInt(8)); put("sync_revision", c.getInt(9)); put("content", c.getString(10)); put("guide_version", 0)
    } }

    private fun fileJson(id: String): JSONObject? = readableDatabase.rawQuery(
        "SELECT id,path,name,ext,size,text,updated_at FROM files WHERE id=? AND deleted=0", arrayOf(id),
    ).use { c -> if (!c.moveToFirst()) null else JSONObject().apply {
        put("id", c.getString(0)); put("path", c.getString(1)); put("name", c.getString(2)); put("ext", c.getString(3)); put("size", c.getLong(4)); put("text", c.getString(5)); put("updated_at", c.getString(6))
        put("distilled", evidenceDistilled(c.getString(1)))
    } }

    fun pages(): JSONArray = synchronized(lock) {
        val assetCounts = HashMap<String, Int>()
        File(brain, "assets").listFiles()?.forEach { dir ->
            if (dir.isDirectory) assetCounts[dir.name] = dir.listFiles()?.count { it.isFile } ?: 0
        }
        val arr = JSONArray()
        readableDatabase.rawQuery(
            "SELECT id,path,title,type,tags,summary,created_at,updated_at,word_count,sync_revision FROM pages WHERE deleted=0 ORDER BY updated_at DESC",
            null,
        ).use { c -> while (c.moveToNext()) arr.put(JSONObject().apply {
            val id = c.getString(0)
            put("id", id); put("path", c.getString(1)); put("title", c.getString(2)); put("type", c.getString(3))
            put("tags", JSONArray(c.getString(4))); put("summary", c.getString(5)); put("created_at", c.getString(6))
            put("updated_at", c.getString(7)); put("word_count", c.getInt(8)); put("sync_revision", c.getInt(9))
            put("guide_version", 0); put("assetCount", assetCounts[id] ?: 0)
        }) }
        arr
    }

    fun tags(): JSONArray {
        val counts = linkedMapOf<String, Int>()
        pages().let { arr -> for (i in 0 until arr.length()) arr.getJSONObject(i).getJSONArray("tags").let { tags -> for (j in 0 until tags.length()) counts[tags.getString(j)] = (counts[tags.getString(j)] ?: 0) + 1 } }
        return JSONArray().also { out -> counts.entries.sortedByDescending { it.value }.forEach { out.put(JSONObject().put("name", it.key).put("count", it.value)) } }
    }

    fun page(id: String): JSONObject? = synchronized(lock) { pageJson(id) }

    fun pageByTitle(title: String): JSONObject? = synchronized(lock) {
        readableDatabase.rawQuery("SELECT id FROM pages WHERE deleted=0 AND lower(title)=lower(?) LIMIT 1", arrayOf(title)).use { if (it.moveToFirst()) pageJson(it.getString(0)) else null }
    }

    fun suggest(query: String): JSONArray = synchronized(lock) {
        val out = JSONArray()
        readableDatabase.rawQuery("SELECT id,title,path FROM pages WHERE deleted=0 AND title LIKE ? ORDER BY updated_at DESC LIMIT 10", arrayOf("%$query%")).use { c ->
            while (c.moveToNext()) out.put(JSONObject().put("id", c.getString(0)).put("title", c.getString(1)).put("path", c.getString(2)))
        }; out
    }

    fun createPage(dir: String?, requestedTitle: String?, type: String?): JSONObject = synchronized(lock) {
        val title = sanitizeName(requestedTitle ?: "未命名页面").ifBlank { "未命名页面" }
        val allowedType = type ?: "concept"
        require(PAGE_TYPES.contains(allowedType)) { "非法页面类型：$allowedType" }
        val requestedDirectory = dir.orEmpty().replace('\\', '/').trim('/')
        val target = requestedDirectory.takeIf(PAGE_DIRECTORIES::contains) ?: typeDirectory(allowedType)
        var rel = "$target/$title.md"; var n = 1
        while (safe(rel).exists()) rel = "$target/$title-${n++}.md"
        val fields = linkedMapOf("id" to newId(), "标题" to title, "创建日期" to now(), "更新日期" to now(), "类型" to allowedType, "标签" to "[]")
        atomicWrite(safe(rel), renderMarkdown(fields, "# $title\n").toByteArray())
        val meta = indexPage(rel)
        enqueue("page", rel)
        meta
    }

    fun updatePage(id: String, body: JSONObject, fromSync: Boolean = false): JSONObject = synchronized(lock) {
        val current = pageJson(id) ?: error("页面不存在")
        val oldPath = current.getString("path")
        var rel = oldPath
        val parsed = parseMarkdown(safe(oldPath).readText())
        val title = body.optString("title", current.getString("title"))
        val type = body.optString("type", current.getString("type"))
        require(PAGE_TYPES.contains(type)) { "非法页面类型：$type" }
        var content = if (body.has("content")) body.optString("content") else parsed.body
        // 图片归属收编（与 server writePage 同序）：正文里引用别的父项的图先复制进本页资产目录
        // 并改写引用，页面与「查看引用图片」才不会脱节；源文件还没同步到时保留原引用。
        val adoption = adoptForeignAssetRefs(id, content)
        if (adoption.adopted > 0) content = adoption.content
        parsed.fields["标题"] = title; parsed.fields["类型"] = type; parsed.fields["更新日期"] = now()
        if (body.has("tags")) parsed.fields["标签"] = body.getJSONArray("tags").toString()
        atomicWrite(safe(oldPath), renderMarkdown(parsed.fields, content).toByteArray())
        var meta = indexPage(oldPath)
        if (!fromSync && adoption.adopted > 0) adoption.files.forEach { enqueue("file", it.relPath) }
        if (type != current.getString("type") && oldPath.startsWith("Wiki/") && !oldPath.startsWith("Wiki/归档/")) {
            val targetPath = "${typeDirectory(type)}/${File(oldPath).name}"
            if (targetPath != oldPath && !safe(targetPath).exists()) {
                safe(targetPath).parentFile?.mkdirs()
                Os.rename(safe(oldPath).absolutePath, safe(targetPath).absolutePath)
                writableDatabase.execSQL("UPDATE pages SET path=? WHERE id=?", arrayOf(targetPath, id))
                remapSourcePaths(oldPath, targetPath)
                rel = targetPath
                meta = indexPage(rel)
                if (!fromSync) enqueue("move", rel, oldPath)
            }
        }
        if (!fromSync) enqueue("page", rel)
        meta
    }

    fun writeSyncedPage(path: String, content: String, revision: Int) = synchronized(lock) {
        // 同步落地的页面同样过一遍图片归属收编（与 server writePage 对 sync 来源的处理一致）；
        // 文件由对端持有，这里只保证本机 assets/<本页id>/ 的归属和正文一致，不额外入队。
        val existingId = pageIdByPath(path)
        val adoption = if (existingId == null) null else adoptForeignAssetRefs(existingId, content)
        val body = adoption?.takeIf { it.adopted > 0 }?.content ?: content
        atomicWrite(safe(path), body.toByteArray())
        val meta = indexPageInternal(path, includeResult = true, fromSync = true)!!
        writableDatabase.execSQL("UPDATE pages SET sync_revision=? WHERE id=?", arrayOf(revision, meta.getString("id")))
        writableDatabase.execSQL("INSERT OR REPLACE INTO page_revisions(path,revision,content,ts) VALUES(?,?,?,?)", arrayOf(path, revision, body, now()))
    }

    fun rawPage(path: String): String? = synchronized(lock) { safe(path).takeIf { it.exists() }?.readText() }
    fun pageIdByPath(path: String): String? = synchronized(lock) { readableDatabase.rawQuery("SELECT id FROM pages WHERE path=? AND deleted=0", arrayOf(path)).use { if (it.moveToFirst()) it.getString(0) else null } }
    fun pageRevision(path: String): Int = synchronized(lock) { readableDatabase.rawQuery("SELECT sync_revision FROM pages WHERE path=? AND deleted=0", arrayOf(path)).use { if (it.moveToFirst()) it.getInt(0) else 0 } }

    /**
     * 只把页面同步基线推进到指定版本，不重写文件。
     *
     * 补积压时 op 带 hash 且本机内容一致（最常见的是自己刚推上去的页面）：正文没必要再写一遍，
     * 但 `sync_revision` 必须跟上中枢，否则下次编辑会拿旧基线推送，中枢算不出共同祖先，
     * 退化成按修改时间裁决并可能多出冲突副本。
     */
    fun setPageRevision(path: String, revision: Int) = synchronized(lock) {
        if (revision <= 0) return@synchronized
        writableDatabase.execSQL("UPDATE pages SET sync_revision=? WHERE path=? AND deleted=0", arrayOf(revision, path))
    }

    fun movePage(id: String, directory: String?, newTitle: String?, fromSync: Boolean = false): JSONObject = synchronized(lock) {
        val current = pageJson(id) ?: error("页面不存在")
        val old = current.getString("path")
        val targetDir = (directory ?: old.substringBeforeLast('/', "Wiki")).replace('\\', '/').trim('/')
        // 「页面只能在 Wiki 树内移动、原始资料只能在三个二级分类之间移动」——与 server routes/pages.ts 同一条约束
        if (old.startsWith("$RAW_ROOT/")) {
            require(targetDir in RAW_SECTIONS.values) { "原始资料只能移动到 文档 / 对话 / 灵感碎片 目录内" }
        } else {
            require(PAGE_DIRECTORIES.contains(targetDir)) { "页面只能移动到 Wiki 目录内" }
        }
        val title = sanitizeName(newTitle ?: current.getString("title")).ifBlank { "未命名页面" }
        val next = "$targetDir/$title.md"
        if (next != old) {
            require(!safe(next).exists()) { "目标已存在" }
            safe(next).parentFile?.mkdirs(); Os.rename(safe(old).absolutePath, safe(next).absolutePath)
            writableDatabase.execSQL("UPDATE pages SET path=? WHERE id=?", arrayOf(next, id))
            // 原始资料改名/换分类：账本按路径存（已提炼标记、证据快照），必须随文件搬家，
            // 否则本机在新路径显示「未提炼」、其他端同步 move 后同样丢标记。
            remapSourcePaths(old, next)
            invalidateAdoptedSourceCacheIfNeeded(old)
        }
        if (!fromSync && newTitle != null) {
            val parsed = parseMarkdown(safe(next).readText())
            parsed.fields["标题"] = title
            parsed.fields["更新日期"] = now()
            atomicWrite(safe(next), renderMarkdown(parsed.fields, parsed.body).toByteArray())
        }
        val result = indexPage(next, fromSync)
        if (!fromSync) {
            if (next != old) enqueue("move", next, old)
            if (newTitle != null) enqueue("page", next)
        }
        result
    }

    fun archive(id: String): JSONObject = synchronized(lock) {
        val page = pageJson(id) ?: error("页面不存在")
        if (page.getString("path").startsWith("Wiki/归档/")) return@synchronized page
        movePage(id, "Wiki/归档", uniqueTitle("Wiki/归档", File(page.getString("path")).nameWithoutExtension), false)
        updatePage(id, JSONObject().put("title", page.getString("title")))
    }

    fun unarchive(id: String): JSONObject {
        val page = page(id) ?: error("页面不存在")
        if (!page.getString("path").startsWith("Wiki/归档/")) return page
        val dir = typeDirectory(page.getString("type"))
        movePage(id, dir, uniqueTitle(dir, File(page.getString("path")).nameWithoutExtension), false)
        return updatePage(id, JSONObject().put("title", page.getString("title")))
    }

    fun renamePage(id: String, requestedTitle: String): JSONObject = synchronized(lock) {
        val page = pageJson(id) ?: error("页面不存在")
        val oldTitle = page.getString("title")
        val title = sanitizeName(requestedTitle).ifBlank { throw IllegalArgumentException("标题不能为空") }
        val result = movePage(id, null, title)
        if (oldTitle != title) rewriteWikiLinks(oldTitle, title, id)
        result
    }

    private fun uniqueTitle(directory: String, base: String): String {
        var candidate = base
        var suffix = 1
        while (safe("$directory/$candidate.md").exists()) candidate = "$base-${suffix++}"
        return candidate
    }

    private fun rewriteWikiLinks(oldTitle: String, newTitle: String, skipId: String) {
        val matcher = Regex("\\[\\[${Regex.escape(oldTitle)}(?=[#|\\]])")
        val all = pages()
        for (i in 0 until all.length()) {
            val page = all.getJSONObject(i)
            if (page.getString("id") == skipId) continue
            val path = page.getString("path")
            val parsed = parseMarkdown(safe(path).readText())
            val next = matcher.replace(parsed.body, "[[$newTitle")
            if (next == parsed.body) continue
            parsed.fields["更新日期"] = now()
            atomicWrite(safe(path), renderMarkdown(parsed.fields, next).toByteArray())
            indexPage(path)
            enqueue("page", path)
        }
    }

    fun deletePage(id: String, fromSync: Boolean = false) = synchronized(lock) {
        val current = pageJson(id) ?: error("页面不存在")
        moveToTrash(current.getString("path"), "page")
        writableDatabase.execSQL("UPDATE pages SET deleted=1 WHERE id=?", arrayOf(id))
        writableDatabase.execSQL("DELETE FROM search_tokens WHERE ref_type='page' AND ref_id=?", arrayOf(id))
        if (!fromSync) enqueue("delete", current.getString("path"))
    }

    private fun moveToTrash(rel: String, kind: String): JSONObject {
        val source = safe(rel); require(source.exists()) { "文件不存在" }
        val id = newId(); val stored = "$id-${source.name}"; val destination = File(trashRoot, stored)
        Os.rename(source.absolutePath, destination.absolutePath)
        invalidateAdoptedSourceCacheIfNeeded(rel)
        val entry = JSONObject().put("id", id).put("kind", kind).put("name", source.name).put("originalPath", rel).put("deletedAt", now()).put("size", destination.length()).put("legacy", false)
        writableDatabase.execSQL("INSERT INTO trash(id,kind,original_path,stored_path,deleted_at,size) VALUES(?,?,?,?,?,?)", arrayOf(id, kind, rel, stored, entry.getString("deletedAt"), destination.length()))
        return entry
    }

    fun trash(): JSONObject = synchronized(lock) {
        val items = JSONArray(); var total = 0L
        readableDatabase.rawQuery("SELECT id,kind,original_path,stored_path,deleted_at,size FROM trash ORDER BY deleted_at DESC", null).use { c -> while (c.moveToNext()) {
            total += c.getLong(5); items.put(JSONObject().put("id", c.getString(0)).put("kind", c.getString(1)).put("name", File(c.getString(2)).name).put("originalPath", c.getString(2)).put("deletedAt", c.getString(4)).put("size", c.getLong(5)).put("legacy", false))
        } }; JSONObject().put("items", items).put("count", items.length()).put("totalSize", total)
    }

    fun restoreTrash(ids: List<String>): JSONObject = synchronized(lock) {
        val restored = JSONArray(); val errors = JSONArray()
        ids.forEach { id -> try {
            readableDatabase.rawQuery("SELECT kind,original_path,stored_path FROM trash WHERE id=?", arrayOf(id)).use { c ->
                require(c.moveToFirst()) { "项目不存在" }; val kind = c.getString(0); val rel = c.getString(1); val source = File(trashRoot, c.getString(2)); val destination = safe(rel)
                require(!destination.exists()) { "原路径已被占用" }; destination.parentFile?.mkdirs(); Os.rename(source.absolutePath, destination.absolutePath)
                // 刷新恢复时刻的 mtime：否则文件保留删除前的旧时间，推送时会被中枢判成迟到旧稿并再次删回回收站
                destination.setLastModified(System.currentTimeMillis())
                writableDatabase.execSQL("DELETE FROM trash WHERE id=?", arrayOf(id)); if (kind == "page") indexPage(rel) else indexFile(rel)
                // 恢复也要跨端：否则中枢那边仍是「已删除」，下次全量对账会把它当本机独有内容推回去，或按旧删除抹掉
                enqueue(if (kind == "page") "page" else "file", rel)
                restored.put(id)
            }
        } catch (e: Exception) { errors.put(JSONObject().put("id", id).put("error", e.message ?: "恢复失败")) } }
        JSONObject().put("restored", restored).put("errors", errors)
    }

    fun deleteTrash(ids: List<String>): JSONObject = synchronized(lock) {
        val deleted = JSONArray(); val errors = JSONArray()
        ids.forEach { id -> try {
            readableDatabase.rawQuery("SELECT stored_path FROM trash WHERE id=?", arrayOf(id)).use { c -> require(c.moveToFirst()); File(trashRoot, c.getString(0)).delete() }
            writableDatabase.execSQL("DELETE FROM trash WHERE id=?", arrayOf(id)); deleted.put(id)
        } catch (e: Exception) { errors.put(JSONObject().put("id", id).put("error", e.message ?: "删除失败")) } }
        JSONObject().put("deleted", deleted).put("errors", errors)
    }

    fun emptyTrash(): JSONObject = synchronized(lock) {
        val ids = mutableListOf<String>(); readableDatabase.rawQuery("SELECT id FROM trash", null).use { while (it.moveToNext()) ids += it.getString(0) }; deleteTrash(ids)
    }

    /**
     * 原始资料文件列表（与 server/src/lib/rawSections.ts 同口径，改一处要同步另一处）。
     *
     * - `section` = doc / chat / idea：列对应二级目录；doc 额外带上根目录的历史资料（legacy=true），
     *   因为二级分类上线前留在 `原始资料/` 根目录的文件在界面上按「文档」展示（磁盘不动）。
     * - `dir`：列指定目录；不传时只列 `原始资料/` 一级目录下的文件。
     */
    fun files(dir: String? = null, section: String? = null): JSONArray = synchronized(lock) {
        val out = JSONArray()
        val distilled = distilledPaths()
        if (section != null) {
            val sectionDir = RAW_SECTIONS[section] ?: throw IllegalArgumentException("未知的资料分类：$section")
            collectFiles(out, "$sectionDir/", recursive = true, legacy = false, distilled = distilled)
            if (section == "doc") collectFiles(out, "$RAW_ROOT/", recursive = false, legacy = true, distilled = distilled)
        } else {
            val prefix = (dir?.trimEnd('/') ?: RAW_ROOT) + "/"
            collectFiles(out, prefix, recursive = !dir.isNullOrBlank(), legacy = false, distilled = distilled)
        }
        out
    }

    private fun collectFiles(out: JSONArray, prefix: String, recursive: Boolean, legacy: Boolean, distilled: Set<String> = distilledPaths()) {
        readableDatabase.rawQuery("SELECT id,path,name,ext,size,updated_at FROM files WHERE deleted=0 AND path LIKE ? ORDER BY name", arrayOf("$prefix%")) .use { c ->
            while (c.moveToNext()) {
                val path = c.getString(1)
                if (recursive || !path.removePrefix(prefix).contains('/')) out.put(JSONObject().apply {
                    val updatedAt = c.getString(5)
                    put("id", c.getString(0)); put("path", path); put("name", c.getString(2)); put("ext", c.getString(3))
                    put("size", c.getLong(4)); put("updated_at", updatedAt); put("distilled", distilled.contains(path))
                    // 侧栏「创建时间」排序需要 created_at：没有页行的资料只能用文件时间兜底
                    // （Android 的 File 没有 birthtime，和 server 的 birthtime 缺失分支同口径；
                    //  文件缺失时 lastModified 为 0，退回 updated_at，别排成 1970）
                    val createdMs = safe(path).lastModified()
                    put("created_at", if (createdMs > 0) Instant.ofEpochMilli(createdMs).toString() else updatedAt)
                    put("legacy", legacy)
                })
            }
        }
        readableDatabase.rawQuery("SELECT id,path,created_at FROM pages WHERE deleted=0 AND path LIKE ? ORDER BY title", arrayOf("$prefix%")) .use { c ->
            while (c.moveToNext()) {
                val path = c.getString(1)
                if (recursive || !path.removePrefix(prefix).contains('/')) {
                    val file = safe(path)
                    out.put(JSONObject().put("id", c.getString(0)).put("pageId", c.getString(0)).put("path", path)
                        .put("name", file.name).put("ext", file.extension.lowercase()).put("size", file.length())
                        .put("updated_at", Instant.ofEpochMilli(file.lastModified()).toString())
                        // md 的创建时间与 Wiki 侧栏同一口径：pages 行里持久化的创建日期
                        .put("created_at", c.getString(2))
                        .put("distilled", distilled.contains(path))
                        .put("legacy", legacy))
                }
            }
        }
    }

    fun registerFile(rel: String, text: String? = null, fromSync: Boolean = false): JSONObject = synchronized(lock) {
        val result = indexFile(rel, text); if (!fromSync) enqueue("file", rel); result
    }

    fun installImportedFile(rel: String, staged: File): JSONObject = synchronized(lock) {
        val target = safe(rel)
        require(!target.exists()) { "已存在同名文件：${target.name}" }
        target.parentFile?.mkdirs()
        Os.rename(staged.absolutePath, target.absolutePath)
        if (!InboxFiles.contains(rel) && (target.extension.equals("md", true) || target.extension.equals("markdown", true))) {
            indexPage(rel).also { enqueue("page", rel) }
        } else {
            indexFile(rel).also { enqueue("file", rel) }
        }
    }

    fun createRawFile(name: String, section: String? = null): JSONObject = synchronized(lock) {
        val clean = sanitizeName(File(name).name)
        require(clean.substringAfterLast('.', "").lowercase() in setOf("md", "markdown", "txt")) { "仅支持新建 .md / .txt 文件" }
        // 落点：显式 section 优先，默认「文档」；「对话」留给对话沉积，不接受普通新建
        require(section == null || section == "doc" || section == "idea") {
            if (section == "chat") "「对话」目录专供对话沉积，请新建到「文档」或「灵感碎片」" else "未知的资料分类：$section"
        }
        val dir = if (section == "idea") RAW_SECTIONS["idea"]!! else DEFAULT_RAW_DIR
        val rel = "$dir/$clean"
        require(!safe(rel).exists()) { "已存在同名文件：$clean" }
        val content = if (clean.endsWith(".txt", true)) "" else "# ${clean.substringBeforeLast('.')}\n\n"
        atomicWrite(safe(rel), content.toByteArray())
        val result = if (clean.endsWith(".txt", true)) indexFile(rel) else indexPage(rel)
        enqueue(if (clean.endsWith(".txt", true)) "file" else "page", rel)
        JSONObject().put("ok", true).put("path", rel).put("pageId", if (result.has("title")) result.getString("id") else JSONObject.NULL)
    }

    /**
     * 分享文字/链接暂存在收集箱，尚未审阅入库，不建知识页面。
     *
     * 从 B 站 / 抖音分享进来的链接不能只存 txt：中枢的「提炼视频」只认带
     * `类型: video-link` frontmatter 的占位稿，存成 txt 会永远走不了视频管线。
     * 这里先识别视频链接并写成占位稿；普通文字按原样保存（网页链接由
     * [EngramLocalServer.importSharedText] 先尝试 [importSharedPage]）。
     */
    fun importSharedText(requestedTitle: String?, text: String, fallbackTitle: String? = null): String = synchronized(lock) {
        require(text.isNotBlank()) { "分享内容为空" }
        val video = ShareLinks.detectVideo(ShareLinks.firstUrl(text))
        if (video != null) {
            val title = ShareLinks.title(requestedTitle, video.platform)
            val rel = InboxFiles.uniquePath(brain, InboxFiles.cleanName("$title.md"))
            atomicWrite(safe(rel), ShareLinks.videoMarkdown(video.link, video.platform, title).toByteArray(StandardCharsets.UTF_8))
            indexFile(rel)
            enqueue("file", rel)
            rel
        } else {
            val rel = InboxFiles.uniquePath(brain, InboxFiles.textName(requestedTitle, fallbackTitle))
            atomicWrite(safe(rel), text.toByteArray(StandardCharsets.UTF_8))
            indexFile(rel)
            enqueue("file", rel)
            rel
        }
    }

    /**
     * 分享进来的网页：按页面标题写成 `.html` 原件，与 Web 端「粘贴链接」保存的原件同口径
     * （见 [SharedWebPage]）。尚未审阅入库，不建知识页面。
     */
    fun importSharedPage(page: SharedWebPage.Page): String = synchronized(lock) {
        require(page.bytes.isNotEmpty()) { "分享内容为空" }
        val title = page.title.takeIf { it.isNotBlank() } ?: "网页"
        val rel = InboxFiles.uniquePath(brain, InboxFiles.cleanName("$title.html"))
        atomicWrite(safe(rel), page.bytes)
        indexFile(rel)
        enqueue("file", rel)
        rel
    }

    /** 分享来的图片/文档通过临时文件原子安装，保留原文件名并自动避让重名。 */
    fun installSharedFile(requestedName: String, staged: File): String = synchronized(lock) {
        require(staged.isFile) { "分享文件不存在" }
        val rel = InboxFiles.uniquePath(brain, requestedName)
        installImportedFile(rel, staged)
        rel
    }

    fun inboxFile(path: String): File = InboxFiles.resolve(brain, path)

    private fun readHead(file: File, limit: Int = 4096): String = runCatching {
        file.inputStream().use { input ->
            val buffer = ByteArray(limit)
            val read = input.read(buffer)
            if (read <= 0) "" else String(buffer, 0, read, StandardCharsets.UTF_8)
        }
    }.getOrDefault("")

    /**
     * 收集箱条目列表。
     *
     * 状态不再写死 pending（2026-11 用户报障「已整理在其他端变回待整理」）：
     * 本机按磁盘事实推导 已入库 / 已转换，中枢在线时再由 [EngramLocalServer] 用
     * InboxStatusMerge 合并中枢状态（cache → hub），任何情况下产物存在都不回退成待整理。
     */
    fun inboxItems(): List<JSONObject> = synchronized(lock) {
        val statuses = inboxStatusesInternal()
        InboxFiles.originals(brain).map { file ->
            val rel = relative(file)
            val status = statuses[rel]
            val video = if (isMarkdownName(file)) {
                ShareLinks.parseVideoPlaceholder(readHead(file))
            } else null
            val item = JSONObject()
                .put("path", rel).put("name", file.name).put("rel", rel.removePrefix("收集箱/"))
                .put("ext", file.extension.lowercase()).put("size", file.length()).put("mtime", file.lastModified())
                .put("category", when (file.extension.lowercase()) {
                    "txt", "md", "markdown", "json", "csv", "log" -> "text"
                    "png", "jpg", "jpeg", "gif", "webp", "heic" -> "image"
                    "pdf" -> "pdf"
                    "doc", "docx", "odt", "rtf" -> "document"
                    "html", "htm" -> "web"
                    else -> "other"
                })
                .put("status", status?.status ?: InboxItemStatus.PENDING)
                .put("derivedPath", status?.derivedPath ?: JSONObject.NULL)
                .put("adoptedPath", status?.adoptedPath ?: JSONObject.NULL)
                .put("error", status?.error ?: "").put("jobId", JSONObject.NULL).put("assistantSessionId", JSONObject.NULL)
            if (video != null) {
                item.put("capability", "video")
                item.put("hint", "已保存到手机收集箱；同步至中枢后可提炼视频")
                item.put("video", JSONObject().put("platform", video.platform).put("title", video.title).put("link", video.link))
            } else {
                item.put("capability", "unsupported")
                item.put("hint", "已保存到手机收集箱；同步至中枢后可转换并入库")
            }
            item
        }
    }

    /**
     * 收集箱条目的本机状态推导（纯磁盘事实，对齐 server/src/lib/inboxDerived.ts 与
     * server/src/lib/inboxItems.ts 的口径）：
     *  - 转换产物：`收集箱/转换结果/` 下 frontmatter「来源」== 原件路径的 md；同一原件多份产物
     *    取 mtime 最新（mtime 相同按文件名取大，保证多端稳定）；
     *  - 已入库：`原始资料/文档/` 下与产物同名（「 (N)」后缀归一）且 frontmatter「来源」== 原件的副本，
     *    同名多份按文件名排序取第一份（与 server 的稳定口径一致）；产物不在、或产物重新转换换了标题时，
     *    再按副本的「来源」反查兜底——只要这份原件在知识库里已有副本就算已入库；
     *  - 状态：有入库副本 → adopted；只有产物 → converted；都没有 → pending。
     *    converting / failed 只有中枢任务队列知道，由中枢状态合并（InboxStatusMerge）补上。
     *
     * 开销：只 readdir `收集箱/转换结果` 与 `原始资料/文档` 两层；来源索引按目录签名缓存，
     * 目录没有新增/删除/改名时不重复读正文，也不扫整棵 原始资料（与 server 同策略）。
     */
    fun inboxStatuses(): List<InboxItemStatus> = synchronized(lock) { inboxStatusesInternal().values.toList() }

    private fun inboxStatusesInternal(): Map<String, InboxItemStatus> {
        val derivedBySource = HashMap<String, File>()
        File(brain, "收集箱/转换结果").listFiles()?.forEach { candidate ->
            if (!candidate.isFile || candidate.name.startsWith('.') || !isMarkdownName(candidate)) return@forEach
            val source = frontmatterSource(candidate) ?: return@forEach
            val current = derivedBySource[source]
            if (current == null || candidate.lastModified() > current.lastModified() ||
                (candidate.lastModified() == current.lastModified() && candidate.name > current.name)) {
                derivedBySource[source] = candidate
            }
        }
        val docFiles = File(brain, "原始资料/文档").listFiles()
            ?.filter { it.isFile && !it.name.startsWith('.') && isMarkdownName(it) }
            ?: emptyList()
        val adoptedByStem = HashMap<String, MutableList<File>>()
        for (candidate in docFiles) {
            adoptedByStem.getOrPut(inboxStemKey(candidate.nameWithoutExtension)) { mutableListOf() } += candidate
        }
        val adoptedBySource: Map<String, File> by lazy { adoptedSourceIndex(docFiles) }
        val out = LinkedHashMap<String, InboxItemStatus>()
        InboxFiles.originals(brain).forEach { original ->
            val rel = relative(original)
            val product = derivedBySource[rel]
            val derivedPath = product?.let { "收集箱/转换结果/" + it.name }
            // 先按产物同名找副本；产物被重新转换替换（换了标题）或本地已删时，按副本来源兜底。
            // 只认「最新产物同名副本」会让已入库在重新转换/重启后倒回未入库（用户报障）。
            val adoptedCopy = product
                ?.let { adoptedCopyFor(adoptedByStem, inboxStemKey(it.nameWithoutExtension), rel) }
                ?: adoptedBySource[rel]
            val adoptedPath = adoptedCopy?.let { relative(it) }
            val status = when {
                adoptedPath != null -> InboxItemStatus.ADOPTED
                derivedPath != null -> InboxItemStatus.CONVERTED
                else -> InboxItemStatus.PENDING
            }
            out[rel] = InboxItemStatus(
                path = rel,
                status = status,
                derivedPath = derivedPath,
                adoptedPath = adoptedPath,
                updatedAt = 0L,          // 本地推导没有"观测时刻"，让缓存/中枢状态优先
                artifactOnDisk = derivedPath != null || adoptedPath != null,
            )
        }
        return out
    }

    private fun adoptedCopyFor(copies: Map<String, MutableList<File>>, stem: String, source: String): File? =
        copies[stem]?.sortedBy { it.name }?.firstOrNull { frontmatterSource(it) == source }

    /**
     * 入库副本的来源索引：frontmatter「来源」→ 副本文件（同来源多份按文件名取第一份）。
     *
     * 为什么需要：重新转换会换语义标题并替换旧产物，只按「产物同名」找副本会把已入库
     * 判回未转换；视频重新提炼还会按链接清掉上一代产物。副本 frontmatter 始终带着原件来源，
     * 按来源反查才是稳定口径（与 server adoptedPathForSource 一致）。
     * 按 原始资料/文档 目录签名（mtime + 文件数）缓存：目录没有增删改名时不重复读正文。
     */
    private fun adoptedSourceIndex(files: List<File>): Map<String, File> {
        val dir = File(brain, "原始资料/文档")
        val key = "${dir.lastModified()}:${files.size}"
        if (adoptedSourceCacheKey == key) return adoptedSourceCacheValue
        val built = HashMap<String, File>()
        for (candidate in files.sortedBy { it.name }) {
            val source = frontmatterSource(candidate) ?: continue
            if (!source.startsWith("收集箱/")) continue
            built.putIfAbsent(source, candidate)
        }
        adoptedSourceCacheKey = key
        adoptedSourceCacheValue = built
        return built
    }

    private fun isMarkdownName(file: File): Boolean =
        file.extension.equals("md", true) || file.extension.equals("markdown", true)

    /** md frontmatter 的「来源」字段（与 server inboxDerived.readSource 同口径；读 4KB 头部足够） */
    private fun frontmatterSource(file: File): String? {
        val head = readHead(file)
        if (!head.startsWith("---")) return null
        return field(parseMarkdown(head).fields, "来源", "source")?.trim()?.takeIf { it.isNotEmpty() }
    }

    /** 文件名 stem 归一：「周报」与「周报 (2)」都算「周报」（对齐 server 的 /\( \d+ \)$/ 剥除） */
    private fun inboxStemKey(stem: String): String {
        val open = stem.lastIndexOf(" (")
        if (open <= 0 || !stem.endsWith(")")) return stem
        val inner = stem.substring(open + 2, stem.length - 1)
        if (inner.isEmpty() || !inner.all { it.isDigit() }) return stem
        return stem.substring(0, open)
    }

    /**
     * 中枢收集箱状态的持久化缓存（设置键 sync_inbox_status = {path:{status,derivedPath,adoptedPath,error,updatedAt}}）。
     *
     * 为什么落盘：中枢请求失败/离线/冷启动首轮同步完成前，列表必须显示「上次已知状态」，
     * 不能把已入库/已转换倒回待整理（用户报障主因之一）。只在拿到中枢成功响应后整体覆盖。
     */
    fun inboxStatusCache(): List<InboxItemStatus> = synchronized(lock) {
        val raw = setting(INBOX_STATUS_CACHE_KEY) ?: return@synchronized emptyList()
        runCatching {
            val obj = JSONObject(raw)
            obj.keys().asSequence().mapNotNull { path ->
                val row = obj.optJSONObject(path) ?: return@mapNotNull null
                InboxItemStatus(
                    path = path,
                    status = row.optString("status").ifBlank { InboxItemStatus.PENDING },
                    derivedPath = row.optString("derivedPath").takeIf { it.isNotBlank() && !row.isNull("derivedPath") },
                    adoptedPath = row.optString("adoptedPath").takeIf { it.isNotBlank() && !row.isNull("adoptedPath") },
                    error = row.optString("error"),
                    updatedAt = row.optLong("updatedAt"),
                )
            }.toList()
        }.getOrDefault(emptyList())
    }

    fun saveInboxStatusCache(items: List<InboxItemStatus>, observedAt: Long = System.currentTimeMillis()) = synchronized(lock) {
        val obj = JSONObject()
        for (item in items) {
            obj.put(item.path, JSONObject()
                .put("status", item.status)
                .put("derivedPath", item.derivedPath ?: JSONObject.NULL)
                .put("adoptedPath", item.adoptedPath ?: JSONObject.NULL)
                .put("error", item.error)
                .put("updatedAt", if (item.updatedAt > 0L) item.updatedAt else observedAt))
        }
        setSetting(INBOX_STATUS_CACHE_KEY, obj.toString())
    }

    private fun uniquePath(dir: String, requestedName: String): String {
        val clean = sanitizeName(File(requestedName).name).ifBlank { "file" }
        val dot = clean.lastIndexOf('.')
        val stem = if (dot > 0) clean.substring(0, dot) else clean
        val suffix = if (dot > 0) clean.substring(dot) else ""
        var candidate = "$dir/$clean"
        var index = 2
        while (safe(candidate).exists()) candidate = "$dir/$stem-$index${suffix}".also { index++ }
        return candidate
    }

    fun writeSyncedFile(rel: String, bytes: ByteArray) = synchronized(lock) {
        atomicWrite(safe(rel), bytes)
        indexFile(rel)
    }

    fun installSyncedFile(rel: String, staged: File, mtimeMs: Long = 0L) = synchronized(lock) {
        val target = safe(rel)
        target.parentFile?.mkdirs()
        Os.rename(staged.absolutePath, target.absolutePath)
        if (mtimeMs > 0L) target.setLastModified(mtimeMs)
        indexFile(rel)
    }

    fun saveExtraction(path: String, incoming: JSONArray): JSONObject = synchronized(lock) {
        require(safe(path).isFile) { "文件不存在" }
        val pages = JSONArray(); val allText = StringBuilder(); var extracted = 0
        for (i in 0 until incoming.length()) {
            val source = incoming.optJSONObject(i) ?: continue
            val text = source.optString("text").trim()
            if (text.isNotBlank()) { extracted++; if (allText.isNotEmpty()) allText.append("\n\n"); allText.append(text) }
            pages.put(JSONObject().put("pageNumber", source.optInt("pageNumber", i + 1))
                .put("method", "embedded").put("status", if (text.isBlank()) "skipped" else "completed")
                .put("text", text).put("error", JSONObject.NULL).put("updatedAt", now()))
        }
        val result = JSONObject()
            .put("status", if (extracted > 0) "completed" else "blocked")
            .put("method", "embedded").put("pageCount", pages.length()).put("extractedPages", extracted)
            .put("ocrPages", 0).put("skippedPages", pages.length() - extracted)
            .put("error", if (extracted > 0) JSONObject.NULL else "文件没有内嵌文字；Android 端不提供 OCR")
            .put("pages", pages)
        writableDatabase.execSQL("INSERT OR REPLACE INTO file_extractions(path,payload,updated_at) VALUES(?,?,?)", arrayOf(path, result.toString(), now()))
        if (pageIdByPath(path) == null) indexFile(path, allText.toString())
        result
    }

    fun extraction(path: String): JSONObject? = synchronized(lock) {
        readableDatabase.rawQuery("SELECT payload FROM file_extractions WHERE path=?", arrayOf(path)).use { if (it.moveToFirst()) JSONObject(it.getString(0)) else null }
    }

    fun deleteFile(path: String, fromSync: Boolean = false) = synchronized(lock) {
        val id = readableDatabase.rawQuery("SELECT id FROM files WHERE path=? AND deleted=0", arrayOf(path)).use {
            if (it.moveToFirst()) it.getString(0) else null
        }
        val file = safe(path)
        require(id != null || file.isFile) { "文件不存在" }
        if (file.exists()) moveToTrash(path, "file")
        if (id != null) {
            writableDatabase.execSQL("UPDATE files SET deleted=1 WHERE id=?", arrayOf(id))
            writableDatabase.execSQL("DELETE FROM search_tokens WHERE ref_type='file' AND ref_id=?", arrayOf(id))
        }
        writableDatabase.execSQL("DELETE FROM scan_state WHERE path=?", arrayOf(path))
        invalidateAdoptedSourceCacheIfNeeded(path)
        if (!fromSync) enqueue("delete", path)
    }

    fun file(path: String): File = safe(path)

    fun deleteSyncedPath(path: String) = synchronized(lock) {
        pageIdByPath(path)?.let { runCatching { deletePage(it, true) }; purgePathLedger(path); return@synchronized }
        if (safe(path).exists()) {
            runCatching { deleteFile(path, true) }
            // 图片资产等未进 files 表的磁盘文件，deleteFile 会因查不到 files 行而失败；兜底直接移入回收站。
            if (safe(path).exists()) {
                runCatching { moveToTrash(path, "file") }
                runCatching { writableDatabase.execSQL("DELETE FROM scan_state WHERE path=?", arrayOf(path)) }
            }
        }
        // 中枢已删除的路径，本机账本键（已提炼标记 / 祖先快照）必须一起清掉，
        // 否则会留下「文件不在了、标记还在」的幽灵状态，改名后还可能与新路径的账本混淆。
        purgePathLedger(path)
    }

    /** 同步删除落地后清掉按路径存的账本键（证据快照 / 提取结果 / 页面祖先），只动本机索引不动磁盘。 */
    private fun purgePathLedger(path: String) {
        if (path.isBlank()) return
        for (table in listOf("evidence_snapshots", "file_extractions", "page_revisions")) {
            runCatching { writableDatabase.execSQL("DELETE FROM $table WHERE path=?", arrayOf(path)) }
        }
    }

    fun moveSyncedPath(oldPath: String, newPath: String, revision: Int) = synchronized(lock) {
        val id = pageIdByPath(oldPath)
        if (id != null) {
            val dir = newPath.substringBeforeLast('/', "Wiki")
            val title = File(newPath).nameWithoutExtension
            movePage(id, dir, title, true)
            writableDatabase.execSQL("UPDATE pages SET sync_revision=? WHERE path=?", arrayOf(revision, newPath))
            return@synchronized
        }
        // 非页面文件：中枢侧被改名/移动了。原来这里什么都不做，本机的旧路径就一直留着，
        // 随后新路径再被拉下来 → 同一份文件新旧并存（旧的还会被用户误编辑后推回去）。
        val from = safe(oldPath)
        if (!from.isFile) return@synchronized
        val to = safe(newPath)
        to.parentFile?.mkdirs()
        if (!from.renameTo(to)) {
            // 跨卷/文件占用时 rename 会失败：退回复制 + 删旧，失败就抛出去让本轮记错（不静默半途而废）
            from.copyTo(to, overwrite = true)
            if (!from.delete()) error("旧路径无法删除：$oldPath")
        }
        writableDatabase.execSQL("DELETE FROM files WHERE path=?", arrayOf(oldPath))
        invalidateAdoptedSourceCacheIfNeeded(oldPath)
        indexFile(newPath)
        remapSourcePaths(oldPath, newPath)
    }

    fun snapshotEntries(): JSONArray = synchronized(lock) {
        val revisions = HashMap<String, Int>()
        readableDatabase.rawQuery("SELECT path,sync_revision FROM pages WHERE deleted=0", null).use { c ->
            while (c.moveToNext()) revisions[c.getString(0)] = c.getInt(1)
        }
        val distilled = distilledPaths()
        val out = JSONArray()
        brain.walkTopDown().onEnter { it == brain || (!isInTrash(it) && !it.name.startsWith('.')) }.filter { it.isFile && !isInTrash(it) }.forEach { file ->
            val rel = relative(file)
            if (SafePaths.isTransientOrHidden(rel)) return@forEach
            out.put(JSONObject()
                .put("kind", if (!InboxFiles.contains(rel) && (file.extension.equals("md", true) || file.extension.equals("markdown", true))) "page" else "file")
                .put("path", rel)
                .put("hash", cachedFileSha256(rel, file))
                .put("revision", revisions[rel] ?: 0)
                .put("distilled", distilled.contains(rel)))
        }
        out
    }

    private fun sha256(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buffer = ByteArray(64 * 1024)
            while (true) {
                val count = input.read(buffer)
                if (count < 0) break
                digest.update(buffer, 0, count)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    fun tree(): JSONArray = synchronized(lock) {
        val pageByPath = HashMap<String, JSONObject>()
        readableDatabase.rawQuery("SELECT id,path,title,type,tags,updated_at FROM pages WHERE deleted=0", null).use { c ->
            while (c.moveToNext()) {
                val rel = c.getString(1)
                pageByPath[rel] = JSONObject()
                    .put("kind", "page").put("name", File(rel).name).put("path", rel)
                    .put("id", c.getString(0)).put("title", c.getString(2)).put("type", c.getString(3))
                    .put("tags", JSONArray(c.getString(4))).put("updated_at", c.getString(5)).put("guide_version", 0)
            }
        }
        treeAt(brain, true, pageByPath)
    }
    private fun treeAt(dir: File, top: Boolean = false, pageByPath: Map<String, JSONObject> = emptyMap()): JSONArray {
        val out = JSONArray(); val hidden = setOf(".trash", "assets", InboxFiles.DIRECTORY)
        dir.listFiles()?.filter { !it.name.startsWith('.') && !(top && hidden.contains(it.name)) }?.sortedWith(compareBy<File> { !it.isDirectory }.thenBy { it.name })?.forEach { file ->
            val rel = relative(file)
            if (file.isDirectory) out.put(JSONObject().put("kind", "dir").put("name", file.name).put("path", rel).put("children", treeAt(file, false, pageByPath)))
            else if (file.extension.equals("md", true) || file.extension.equals("markdown", true)) {
                pageByPath[rel]?.let { out.put(JSONObject(it.toString())) }
            } else out.put(JSONObject().put("kind", "file").put("name", file.name).put("path", rel).put("ext", file.extension.lowercase()).put("size", file.length()))
        }; return out
    }

    /**
     * 同义词扩展（与 server lib/fts.ts 同口径）：设置里 `search_synonyms` 每行一组、
     * 用逗号/、分隔；查询**子串命中**组内任一词就把该组其余词一并并入检索词。
     * 旧实现把这个设置有 UI 却从不读，手机上「同义词存得下、不生效」。
     */
    private fun synonymExtras(query: String): List<String> {
        val raw = setting("search_synonyms") ?: return emptyList()
        val extras = linkedSetOf<String>()
        for (line in raw.split(Regex("\\r?\\n"))) {
            val words = line.split(Regex("[,，、]")).map { it.trim() }.filter { it.isNotEmpty() }
            if (words.size < 2) continue
            val hit = words.firstOrNull { query.contains(it) } ?: continue
            words.filter { it != hit }.forEach(extras::add)
        }
        return extras.toList()
    }

    fun search(query: String): JSONArray = synchronized(lock) {
        val base = tokens(query).ifEmpty { setOf(query.lowercase()) }
        // 同义词扩展：只在查询命中词表时并入，正常查询零额外开销
        val terms = (base + synonymExtras(query).flatMap { tokens(it) }).distinct()
        if (terms.isEmpty()) return@synchronized JSONArray()
        val marks = terms.joinToString(",") { "?" }; val args = terms.toTypedArray()
        val rawHits = ArrayList<Triple<String, String, Int>>()
        val pageIds = LinkedHashSet<String>()
        val fileIds = LinkedHashSet<String>()
        readableDatabase.rawQuery("SELECT ref_type,ref_id,COUNT(*) score FROM search_tokens WHERE term IN ($marks) GROUP BY ref_type,ref_id ORDER BY score DESC LIMIT 24", args).use { c ->
            while (c.moveToNext()) {
                val type = c.getString(0); val id = c.getString(1); val score = c.getInt(2)
                rawHits += Triple(type, id, score)
                if (type == "page") pageIds += id else fileIds += id
            }
        }
        val pageMap = HashMap<String, JSONObject>()
        if (pageIds.isNotEmpty()) {
            val ph = pageIds.joinToString(",") { "?" }
            readableDatabase.rawQuery(
                "SELECT id,path,title,type,tags,updated_at,content FROM pages WHERE deleted=0 AND id IN ($ph)",
                pageIds.toTypedArray(),
            ).use { c ->
                while (c.moveToNext()) {
                    pageMap[c.getString(0)] = JSONObject()
                        .put("id", c.getString(0)).put("path", c.getString(1)).put("title", c.getString(2))
                        .put("type", c.getString(3)).put("tags", JSONArray(c.getString(4)))
                        .put("updated_at", c.getString(5)).put("content", c.getString(6))
                }
            }
        }
        val fileMap = HashMap<String, JSONObject>()
        if (fileIds.isNotEmpty()) {
            val ph = fileIds.joinToString(",") { "?" }
            readableDatabase.rawQuery(
                "SELECT id,path,name,text,updated_at FROM files WHERE deleted=0 AND id IN ($ph)",
                fileIds.toTypedArray(),
            ).use { c ->
                while (c.moveToNext()) {
                    fileMap[c.getString(0)] = JSONObject()
                        .put("id", c.getString(0)).put("path", c.getString(1)).put("name", c.getString(2))
                        .put("text", c.getString(3)).put("updated_at", c.getString(4))
                }
            }
        }
        val hits = JSONArray()
        for ((type, id, score) in rawHits) {
            if (type == "page") pageMap[id]?.let { p ->
                hits.put(JSONObject().put("refType", "page").put("refId", id).put("title", p.getString("title"))
                    .put("path", p.getString("path")).put("heading", "").put("snippet", snippet(p.getString("content"), query))
                    .put("score", score).put("evidence", JSONArray().put("关键词"))
                    .put("updated_at", p.getString("updated_at")).put("type", p.getString("type")).put("tags", p.getJSONArray("tags")))
            } else fileMap[id]?.let { f ->
                hits.put(JSONObject().put("refType", "file").put("refId", id).put("title", f.getString("name"))
                    .put("path", f.getString("path")).put("heading", "").put("snippet", snippet(f.optString("text"), query))
                    .put("score", score).put("evidence", JSONArray().put("关键词")).put("updated_at", f.getString("updated_at")))
            }
        }
        hits
    }

    private fun snippet(text: String, query: String): String { val compact = text.trim(); if (compact.length <= 220) return compact; val at = compact.indexOf(query, ignoreCase = true).coerceAtLeast(0); val start = (at - 70).coerceAtLeast(0); return (if (start > 0) "…" else "") + compact.substring(start, (start + 220).coerceAtMost(compact.length)) + if (start + 220 < compact.length) "…" else "" }

    private data class GraphPageRow(
        val id: String,
        val path: String,
        val title: String,
        val type: String,
        val wordCount: Int,
        val content: String,
    )

    private fun loadGraphPages(): LinkedHashMap<String, GraphPageRow> {
        val pages = linkedMapOf<String, GraphPageRow>()
        readableDatabase.rawQuery(
            "SELECT id,path,title,type,word_count,content FROM pages WHERE deleted=0 ORDER BY updated_at DESC",
            null,
        ).use { c ->
            while (c.moveToNext()) {
                val row = GraphPageRow(c.getString(0), c.getString(1), c.getString(2), c.getString(3), c.getInt(4), c.getString(5))
                pages[row.id] = row
            }
        }
        return pages
    }

    private fun buildLinkIndex(pages: Map<String, GraphPageRow>): Triple<Map<String, String>, Map<String, Set<String>>, Map<String, Set<String>>> {
        val titleToId = HashMap<String, String>(pages.size)
        for (p in pages.values) titleToId.putIfAbsent(p.title.lowercase(), p.id)
        val out = HashMap<String, MutableSet<String>>(pages.size)
        val incoming = HashMap<String, MutableSet<String>>(pages.size)
        val linkRegex = Regex("\\[\\[([^]#|]+)")
        for (p in pages.values) {
            linkRegex.findAll(p.content).forEach { m ->
                val targetId = titleToId[m.groupValues[1].trim().lowercase()] ?: return@forEach
                out.getOrPut(p.id) { linkedSetOf() }.add(targetId)
                incoming.getOrPut(targetId) { linkedSetOf() }.add(p.id)
            }
        }
        return Triple(titleToId, out, incoming)
    }

    fun graph(scope: String?, pageId: String?, depth: Int? = null, limit: String? = null): JSONObject = synchronized(lock) {
        val allPages = loadGraphPages()
        val knowledgePages = allPages.filterValues { !it.path.startsWith("AIWorks/") }
        val (_, outLinks, inLinks) = buildLinkIndex(allPages)
        var localTruncated = false
        val selected = if (scope == "page" && pageId != null) {
            val maxDepth = (depth ?: 2).coerceIn(1, 3)
            val visited = linkedSetOf(pageId)
            var frontier = setOf(pageId)
            for (hop in 0 until maxDepth) {
                val next = linkedSetOf<String>()
                for (source in frontier) {
                    outLinks[source]?.forEach { target ->
                        if (knowledgePages.containsKey(target)) {
                            if (visited.size < 400 && visited.add(target)) next += target
                            else if (!visited.contains(target)) localTruncated = true
                        }
                    }
                    inLinks[source]?.forEach { caller ->
                        if (knowledgePages.containsKey(caller)) {
                            if (visited.size < 400 && visited.add(caller)) next += caller
                            else if (!visited.contains(caller)) localTruncated = true
                        }
                    }
                }
                if (next.isEmpty() || visited.size >= 400) break
                frontier = next
            }
            visited
        } else {
            val pageLimit = when {
                limit == "all" || limit == "0" -> 5000
                else -> limit?.toIntOrNull()?.coerceIn(1, 5000) ?: 1000
            }
            knowledgePages.keys
                .sortedByDescending { (outLinks[it]?.size ?: 0) + (inLinks[it]?.size ?: 0) }
                .take(pageLimit)
                .toSet()
        }
        val nodes = JSONArray(); val edges = JSONArray()
        var returnedPages = 0
        for (id in selected) {
            val p = allPages[id] ?: continue
            returnedPages += 1
            nodes.put(JSONObject().put("id", id).put("label", p.title).put("group", p.type)
                .put("raw", p.path.startsWith("原始资料/")).put("words", p.wordCount))
            outLinks[id]?.forEach { targetId ->
                if (selected.contains(targetId)) edges.put(JSONObject().put("from", id).put("to", targetId))
            }
        }
        val totalPages = if (scope == "page" && pageId != null) returnedPages else knowledgePages.size
        val truncated = if (scope == "page" && pageId != null) localTruncated else returnedPages < totalPages
        val meta = JSONObject()
            .put("totalPages", totalPages)
            .put("returnedPages", returnedPages)
            .put("truncated", truncated)
        JSONObject().put("nodes", nodes).put("edges", edges).put("meta", meta)
    }

    private fun relatedIdsFromIndex(
        id: String,
        depth: Int,
        outLinks: Map<String, Set<String>>,
        inLinks: Map<String, Set<String>>,
    ): Set<String> {
        val visited = hashSetOf(id)
        val found = linkedSetOf<String>()
        var frontier = setOf(id)
        repeat(depth) {
            val next = linkedSetOf<String>()
            for (source in frontier) {
                outLinks[source]?.forEach { target -> if (visited.add(target)) next += target }
                inLinks[source]?.forEach { caller -> if (visited.add(caller)) next += caller }
            }
            if (next.isEmpty()) return found
            found.addAll(next)
            frontier = next
        }
        return found
    }

    fun related(id: String): JSONObject = synchronized(lock) {
        val allPages = loadGraphPages()
        val (_, outLinks, inLinks) = buildLinkIndex(allPages)
        val neighborIds = relatedIdsFromIndex(id, 1, outLinks, inLinks)
        val related = JSONArray()
        if (neighborIds.isNotEmpty()) {
            val ph = neighborIds.joinToString(",") { "?" }
            readableDatabase.rawQuery(
                "SELECT id,path,title,type,tags,summary,created_at,updated_at,word_count,sync_revision,content FROM pages WHERE deleted=0 AND id IN ($ph)",
                neighborIds.toTypedArray(),
            ).use { c ->
                val map = HashMap<String, JSONObject>()
                while (c.moveToNext()) {
                    val rid = c.getString(0)
                    map[rid] = JSONObject().apply {
                        put("id", rid); put("path", c.getString(1)); put("title", c.getString(2)); put("type", c.getString(3))
                        put("tags", JSONArray(c.getString(4))); put("summary", c.getString(5)); put("created_at", c.getString(6))
                        put("updated_at", c.getString(7)); put("word_count", c.getInt(8)); put("sync_revision", c.getInt(9))
                        put("content", c.getString(10)); put("guide_version", 0)
                    }
                }
                for (rid in neighborIds) map[rid]?.let(related::put)
            }
        }
        JSONObject().put("neighbors", related).put("similar", JSONArray()).put("entities", JSONArray())
    }

    fun enqueue(kind: String, target: String, oldPath: String = "", triggerSync: Boolean = true) = synchronized(lock) {
        if (!SyncPreferences(this).allowed(kind, target, oldPath)) return@synchronized
        writableDatabase.execSQL("INSERT OR REPLACE INTO sync_outbox(kind,target,old_path,created_at) VALUES(?,?,?,?)", arrayOf(kind, target, oldPath, now()))
        if (triggerSync) EngramLocalServer.peek()?.requestSync(false)
    }

    fun outbox(): List<JSONObject> = synchronized(lock) { val out = mutableListOf<JSONObject>(); readableDatabase.rawQuery("SELECT id,kind,target,old_path FROM sync_outbox ORDER BY id", null).use { c -> while (c.moveToNext()) out += JSONObject().put("id", c.getLong(0)).put("kind", c.getString(1)).put("target", c.getString(2)).put("old_path", c.getString(3)) }; out }
    fun ackOutbox(id: Long) = synchronized(lock) { writableDatabase.execSQL("DELETE FROM sync_outbox WHERE id=?", arrayOf(id)) }
    fun dropOutboxForTarget(target: String) = synchronized(lock) { writableDatabase.execSQL("DELETE FROM sync_outbox WHERE target=?", arrayOf(target)) }
    fun outboxCount(): Int = readableDatabase.rawQuery("SELECT COUNT(*) FROM sync_outbox", null).use { it.moveToFirst(); it.getInt(0) }

    /**
     * 该路径上是否还有没推给中枢的本机改动。
     *
     * 增量拉取（applyOp）拿到的 op 是「中枢基于它当前的正文」算出来的：本机这里若压着一条还没
     * 推出去的编辑，直接按 op 覆盖就把这次编辑静默抹掉了。有未推送改动时应当保留本机内容，让
     * 本轮 converge() 的推送先上去，由中枢合并后再把权威正文写回来（与全量对账里的「本地新者」
     * 分支同一思路）。
     */
    fun hasPendingOutbox(target: String): Boolean = synchronized(lock) {
        if (target.isBlank()) return@synchronized false
        readableDatabase.rawQuery(
            "SELECT 1 FROM sync_outbox WHERE target=? OR old_path=? LIMIT 1",
            arrayOf(target, target),
        ).use { it.moveToFirst() }
    }

    /**
     * 记一条同步事件（唯一写入口）。
     *
     * 保留量与 desktop 端一致（[MAX_SYNC_LOG_ROWS] 条）：首次全量对账会逐项记「哪个文件 +
     * 什么增量」，旧实现的 100 条上限会把这一轮开头几条直接挤掉，用户回看只剩尾巴。
     * 淘汰按条数做、且攒满上限才删一次，省掉每条一次的 DELETE 子查询。
     */
    fun log(level: String, event: String, detail: String = "", data: JSONObject? = null) = synchronized(lock) {
        writableDatabase.execSQL(
            "INSERT INTO sync_log(ts,level,event,detail,data) VALUES(?,?,?,?,?)",
            arrayOf(now(), level, event, detail, data?.toString() ?: ""),
        )
        if (logRows < 0) logRows = syncLogRowCount()
        logRows += 1
        if (logRows > MAX_SYNC_LOG_ROWS) {
            writableDatabase.execSQL(
                "DELETE FROM sync_log WHERE id <= (SELECT id FROM sync_log ORDER BY id DESC LIMIT 1 OFFSET ?)",
                arrayOf(MAX_SYNC_LOG_ROWS),
            )
            logRows = MAX_SYNC_LOG_ROWS
        }
    }

    private fun syncLogRowCount(): Int = readableDatabase.rawQuery("SELECT COUNT(*) FROM sync_log", null).use { it.moveToFirst(); it.getInt(0) }

    /**
     * 同步日志尾巴（旧 → 新，最多 limit 条）。
     *
     * `/api/sync/status` 每次轮询都带一份，只服务首页状态条与「立即同步」的收尾判断
     * （两者都只认最新的一条事件时间）；完整日志（逐项记录、分页、筛选）走 /api/sync/log。
     * 保留量升到 2000 条后，整表下发在首轮全量对账期间（每 5 秒一次轮询）纯属白搬 JSON。
     */
    fun logs(limit: Int = 30): JSONArray {
        val out = JSONArray()
        readableDatabase.rawQuery(
            "SELECT ts,level,event,detail FROM (SELECT id,ts,level,event,detail FROM sync_log ORDER BY id DESC LIMIT ?) ORDER BY id",
            arrayOf(limit.toString()),
        ).use { c -> while (c.moveToNext()) out.put(JSONObject().put("ts", c.getString(0)).put("level", c.getString(1)).put("event", c.getString(2)).put("detail", c.getString(3))) }
        return out
    }

    /**
     * 本机内容版本号：每次「同步真的落到本地」就 +1。
     *
     * 前端靠它判断「这轮同步是否已经动过本地内容」，从而在对账进行中就能逐步刷新文件树，
     * 而不是等整轮结束（旧实现只认 lastSyncAt，首次全量对账期间侧栏一直是空的）。
     */
    fun bumpContentRevision(): Long = synchronized(lock) {
        val next = (setting("sync_content_rev")?.toLongOrNull() ?: 0L) + 1
        setSetting("sync_content_rev", next.toString())
        next
    }

    fun contentRevision(): Long = setting("sync_content_rev")?.toLongOrNull() ?: 0L

    /**
     * 同步日志分页：形状对齐 server 的 /api/sync/log（entries 新→旧 + total/hasMore/summary），
     * 翻页用上一页最旧一条的 id 作为 before。
     */
    fun syncLogs(
        limit: Int = 200,
        before: Long? = null,
        level: String? = null,
        q: String? = null,
        scope: String? = null,
        event: String? = null,
    ): JSONObject {
        val where = mutableListOf<String>(); val args = mutableListOf<String>()
        if (before != null) { where += "id < ?"; args += before.toString() }
        if (!level.isNullOrBlank()) { where += "level = ?"; args += level }
        if (!q.isNullOrBlank()) { where += "(event LIKE ? OR detail LIKE ? OR data LIKE ?)"; args += "%$q%"; args += "%$q%"; args += "%$q%" }
        // 视角：手机端每一条都是成员视角（hub/app 的账在中枢那边，本机没有）——
        // 按别的视角筛选要真的筛没，而不是把参数丢掉当没点过（旧实现就是后者）
        if (!scope.isNullOrBlank() && scope != "member") where += "0 = 1"
        if (!event.isNullOrBlank()) { where += "event = ?"; args += event }
        val clause = if (where.isEmpty()) "" else "WHERE ${where.joinToString(" AND ")}"
        val rows = readableDatabase.rawQuery(
            "SELECT id,ts,level,event,detail,data FROM sync_log $clause ORDER BY id DESC LIMIT ?",
            (args + (limit + 1).toString()).toTypedArray(),
        ).use { c ->
            val list = mutableListOf<JSONObject>()
            while (c.moveToNext()) list += JSONObject()
                .put("id", c.getLong(0)).put("ts", c.getString(1)).put("level", c.getString(2))
                .put("event", c.getString(3)).put("detail", c.getString(4)).put("scope", "member")
                // 结构化字段（哪个文件、增删行数、字节）——抽屉展开详情与导出都读它
                .also { entry -> c.getString(5)?.takeIf { it.isNotBlank() }?.let { raw -> runCatching { entry.put("data", JSONObject(raw)) } } }
            list
        }
        val entries = JSONArray(); rows.take(limit).forEach(entries::put)
        val total = readableDatabase.rawQuery("SELECT COUNT(*) FROM sync_log", null).use { it.moveToFirst(); it.getInt(0) }
        val byLevel = JSONObject().put("info", 0).put("warn", 0).put("error", 0)
        readableDatabase.rawQuery("SELECT level, COUNT(*) FROM sync_log GROUP BY level", null).use { c ->
            while (c.moveToNext()) if (byLevel.has(c.getString(0))) byLevel.put(c.getString(0), c.getInt(1))
        }
        val byEvent = JSONArray()
        readableDatabase.rawQuery("SELECT event, COUNT(*) c FROM sync_log GROUP BY event ORDER BY c DESC LIMIT 8", null).use { c ->
            while (c.moveToNext()) byEvent.put(JSONObject().put("event", c.getString(0)).put("count", c.getInt(1)))
        }
        val bounds = readableDatabase.rawQuery("SELECT MIN(id), MAX(id), MIN(ts), MAX(ts) FROM sync_log", null).use {
            if (it.moveToFirst()) listOf(it.getLong(0), it.getLong(1), it.getString(2) ?: "", it.getString(3) ?: "") else listOf(0L, 0L, "", "")
        }
        return JSONObject()
            .put("entries", entries).put("total", total).put("hasMore", rows.size > limit)
            .put("newestId", bounds[1]).put("oldestId", bounds[0])
            .put("summary", JSONObject()
                .put("total", total).put("byLevel", byLevel)
                .put("byScope", JSONObject().put("hub", 0).put("member", total).put("app", 0))
                .put("byEvent", byEvent)
                .put("oldest", bounds[2]).put("newest", bounds[3])
                .put("retentionDays", 7).put("maxEntries", MAX_SYNC_LOG_ROWS)
                .put("filePath", "wiki.db#sync_log").put("fileSize", 0))
    }

    fun clearSyncLog(): Int = synchronized(lock) {
        val count = readableDatabase.rawQuery("SELECT COUNT(*) FROM sync_log", null).use { it.moveToFirst(); it.getInt(0) }
        writableDatabase.execSQL("DELETE FROM sync_log")
        logRows = 0
        count
    }

    fun evidenceDistilled(path: String): Boolean = readableDatabase.rawQuery("SELECT distilled FROM evidence_snapshots WHERE path=?", arrayOf(path)).use { it.moveToFirst() && it.getInt(0) == 1 }
    fun saveEvidence(path: String, payload: JSONObject, distilled: Boolean = true) = synchronized(lock) { writableDatabase.execSQL("INSERT OR REPLACE INTO evidence_snapshots(path,payload,distilled,updated_at) VALUES(?,?,?,?)", arrayOf(path, payload.toString(), if (distilled) 1 else 0, now())) }
    fun evidence(path: String): JSONObject? = readableDatabase.rawQuery("SELECT payload FROM evidence_snapshots WHERE path=?", arrayOf(path)).use { if (it.moveToFirst()) JSONObject(it.getString(0)) else null }

    /** 本机标着「已提炼」的来源路径（侧栏徽标与账本对齐共用；与 evidenceDistilled 同一张表） */
    fun distilledPaths(): Set<String> = synchronized(lock) {
        val out = linkedSetOf<String>()
        readableDatabase.rawQuery("SELECT path FROM evidence_snapshots WHERE distilled=1", null).use { cursor ->
            while (cursor.moveToNext()) out += cursor.getString(0)
        }
        out
    }

    /**
     * 只改「已提炼」标记、不碰已存的账本正文（同路径已有快照时保留 payload）：
     * 中枢那边标记变了而本地还没来得及拉账本（或账本本来就取不回来）时用它，
     * 免得为了一个徽标把证据抽屉里的内容抹成空对象。
     */
    fun markDistilled(path: String, distilled: Boolean) = synchronized(lock) {
        writableDatabase.execSQL(
            "INSERT OR IGNORE INTO evidence_snapshots(path,payload,distilled,updated_at) VALUES(?,?,0,?)",
            arrayOf(path, "{}", now()),
        )
        writableDatabase.execSQL(
            "UPDATE evidence_snapshots SET distilled=?, updated_at=? WHERE path=?",
            arrayOf(if (distilled) 1 else 0, now(), path),
        )
    }

    /**
     * 改名 / 移动时把按路径存的账本键一起搬到新路径（服务端 remapRawSourcePaths 的 Android 版）。
     * 只搬路径键，不动正文与页面 ID；目标路径已有账本（两端各自提炼过）时不覆盖，丢掉旧路径的重复行。
     *
     * page_revisions 同样以 path 为键（同步祖先正文），必须一起搬：否则改名后祖先快照断裂，
     * 「本机是否真的改过」的对账比对会退化成没有祖先可参考（对账逻辑见 SyncEngine.reconcile）。
     */
    fun remapSourcePaths(oldPath: String, newPath: String) = synchronized(lock) {
        if (oldPath == newPath || oldPath.isBlank() || newPath.isBlank()) return@synchronized
        for (table in listOf("evidence_snapshots", "file_extractions", "page_revisions")) {
            runCatching { writableDatabase.execSQL("UPDATE OR IGNORE $table SET path=? WHERE path=?", arrayOf(newPath, oldPath)) }
            runCatching { writableDatabase.execSQL("DELETE FROM $table WHERE path=?", arrayOf(oldPath)) }
        }
    }

    /** 换中枢或退出同步时清零每页基线，避免把旧中枢 revision 当作本机最新反推覆盖新中枢 */
    fun resetSyncBaselines() = synchronized(lock) {
        writableDatabase.execSQL("UPDATE pages SET sync_revision = 0")
        writableDatabase.execSQL("DELETE FROM page_revisions")
    }

    fun pageEvidence(id: String): JSONObject = synchronized(lock) {
        val page = pageJson(id) ?: error("页面不存在")
        evidence(page.getString("path")) ?: JSONObject()
            .put("pageId", id)
            .put("pagePath", page.getString("path"))
            .put("sources", JSONArray())
            .put("contributions", JSONArray())
    }

    /** 与 server PUBLIC_SETTINGS 对齐的界面偏好（DDNS / 一键接入 token 不适用）；home_layout 是首页看板布局 */
    fun publicSettings(): JSONObject = JSONObject()
        .put("search_synonyms", setting("search_synonyms") ?: "")
        .put("name_fixes", setting("name_fixes") ?: "")
        .put("show_ai_workspace", setting("show_ai_workspace") ?: "")
        .put("home_layout", setting("home_layout") ?: "")
        .put("theme", setting("theme") ?: "")
        .put("editor_mode", setting("editor_mode") ?: "")

    /** 页面图片资产数（assets/<pageId>/ 下的文件数）：侧栏「查看引用图片」按它决定入口是否可点 */
    fun assetCount(pageId: String): Int = File(brain, "assets/$pageId").listFiles()?.count { it.isFile } ?: 0

    /** 图片资产的 MIME（与 server lib/pageAssets.ts 同一张表） */
    private fun assetMime(ext: String): String = when (ext) {
        "png" -> "image/png"; "jpg", "jpeg" -> "image/jpeg"; "gif" -> "image/gif"
        "webp" -> "image/webp"; "svg" -> "image/svg+xml"; "avif" -> "image/avif"; "bmp" -> "image/bmp"
        else -> "application/octet-stream"
    }

    private fun mediaUrl(pageId: String, name: String) =
        "/media/$pageId/${java.net.URLEncoder.encode(name, "UTF-8").replace("+", "%20")}"

    // ---------------------------------------------------------------------
    // 图片归属收编（与 server lib/pageAssets.ts 的 adoptForeignAssetRefs 同语义）
    // ---------------------------------------------------------------------

    private data class AdoptedAsset(val relPath: String)
    private data class AssetAdoption(val content: String, val adopted: Int, val files: List<AdoptedAsset>)

    /**
     * 收编正文里属于别的父项的图片：把文件复制进 `assets/<pageId>/` 并改写引用。
     * 纯逻辑在 [PageAssetAdoption]，这里只负责读写 brain 目录；只复制不移动。
     */
    private fun adoptForeignAssetRefs(pageId: String, markdown: String): AssetAdoption {
        val result = PageAssetAdoption.adopt(
            pageId = pageId,
            markdown = markdown,
            read = { ref ->
                runCatching {
                    val source = safe("assets/${ref.parentId}/${ref.name}")
                    if (source.isFile) source.readBytes() else null
                }.getOrNull()
            },
            write = { name, bytes ->
                runCatching {
                    val dir = File(brain, "assets/$pageId").also { it.mkdirs() }
                    val target = File(dir, name)
                    if (!target.exists()) atomicWrite(target, bytes)
                }.isSuccess
            },
        )
        return AssetAdoption(
            content = result.content,
            adopted = result.adopted,
            files = result.files.map { AdoptedAsset("assets/$pageId/${it.name}") },
        )
    }

    /** 扫描到某个页面文件重新索引后，顺手收编它的跨父项图片引用（本地写入口径：入同步队列） */
    private fun adoptPageFile(rel: String) {
        val id = pageIdByPath(rel) ?: return
        val file = runCatching { safe(rel) }.getOrNull() ?: return
        if (!file.isFile) return
        val parsed = runCatching { parseMarkdown(file.readText()) }.getOrNull() ?: return
        val adoption = adoptForeignAssetRefs(id, parsed.body)
        if (adoption.adopted == 0) return
        atomicWrite(file, renderMarkdown(parsed.fields, adoption.content).toByteArray(StandardCharsets.UTF_8))
        indexPageInternal(rel, false)
        adoption.files.forEach { enqueue("file", it.relPath) }
    }

    /**
     * 升级后一次性把存量页面里的跨父项图片引用收编进本页（对应 server 启动扫描）。
     * 用偏好标记只跑一次；之后新写入由 updatePage / scan 的增量路径处理。
     */
    private fun adoptAllPageAssetsOnce() = synchronized(lock) {
        val prefs = appContext.getSharedPreferences("engram-maintenance", Context.MODE_PRIVATE)
        if (prefs.getBoolean("asset_adoption_v1", false)) return@synchronized
        val pages = ArrayList<Pair<String, String>>()
        readableDatabase.rawQuery("SELECT id,path FROM pages WHERE deleted=0", null).use { c ->
            while (c.moveToNext()) pages += c.getString(0) to c.getString(1)
        }
        var repaired = 0
        for ((id, path) in pages) {
            val file = runCatching { safe(path) }.getOrNull() ?: continue
            if (!file.isFile) continue
            val parsed = runCatching { parseMarkdown(file.readText()) }.getOrNull() ?: continue
            val adoption = adoptForeignAssetRefs(id, parsed.body)
            if (adoption.adopted == 0) continue
            val ok = runCatching {
                atomicWrite(file, renderMarkdown(parsed.fields, adoption.content).toByteArray(StandardCharsets.UTF_8))
                indexPageInternal(path, false)
                adoption.files.forEach { enqueue("file", it.relPath) }
            }.isSuccess
            if (ok) repaired++
        }
        prefs.edit().putBoolean("asset_adoption_v1", true).apply()
        if (repaired > 0) Log.i("EngramStartup", "asset adoption: repaired=$repaired")
    }

    /** 父项的图片资产清单（扫描 assets/<pageId>/），形状对齐 server publicAsset */
    fun listPageAssets(pageId: String): JSONArray {
        val out = JSONArray()
        File(brain, "assets/$pageId").listFiles()?.filter { it.isFile }?.sortedBy { it.name }?.forEach { file ->
            val ext = file.extension.lowercase()
            out.put(JSONObject().put("parentId", pageId).put("name", file.name).put("url", mediaUrl(pageId, file.name))
                .put("path", "assets/$pageId/${file.name}").put("ext", ext).put("mime", assetMime(ext))
                .put("size", file.length()).put("updatedAt", Instant.ofEpochMilli(file.lastModified()).toString())
                .put("referenced", false))
        }
        return out
    }

    /** 删除单个图片资产：只允许 assets/<pageId>/<文件名> 一层，挡掉子路径与穿越 */
    fun deletePageAsset(pageId: String, name: String) {
        val dir = File(brain, "assets/$pageId").canonicalFile
        val fileName = File(name).name
        val target = File(dir, fileName).canonicalFile
        require(target.parentFile == dir) { "路径无效" }
        target.delete()
        // 删图也要进待推队列：否则对端还留着这张，手机下次全量对账又把它拉回来（删除像没生效）
        enqueue("delete", "assets/$pageId/$fileName")
    }

    /** 未归属图片池（assets/_unassigned/）：设置 → 存储空间可查看，形状对齐 server /api/assets/orphans/list */
    fun orphanAssets(): JSONObject {
        val unassigned = JSONArray()
        var total = 0L
        File(brain, "assets/_unassigned").listFiles()?.filter { it.isFile }?.sortedBy { it.name }?.forEach { file ->
            val ext = file.extension.lowercase()
            unassigned.put(JSONObject().put("parentId", "_unassigned").put("name", file.name)
                .put("url", mediaUrl("_unassigned", file.name)).put("path", "assets/_unassigned/${file.name}")
                .put("ext", ext).put("mime", assetMime(ext)).put("size", file.length())
                .put("updatedAt", Instant.ofEpochMilli(file.lastModified()).toString()).put("referenced", false))
            total += file.length()
        }
        // Android 不做「正文里没引用但已归属」的自动扫描（父项少、目录浅，用户能在抽屉里直接删）
        return JSONObject().put("unassigned", unassigned).put("unreferenced", JSONArray()).put("totalBytes", total)
    }

    /**
     * 保存页面图片资产：内容寻址命名（<sha1 前 8>-<slug>.<ext>）落进 assets/<pageId>/，
     * 与 server lib/pageAssets.ts 的磁盘布局一一对应（`/media/<pageId>/<name>` 直出）。
     *
     * 图片是独立文件，**必须单独进同步待推队列**：只靠引用它的页面正文（page op）传过去，
     * 另一端拿到 `![](/media/…)` 却是破图（2026-11 用户实测「附件没上去」）。
     */
    fun savePageAsset(pageId: String, originalName: String, bytes: ByteArray): JSONObject = synchronized(lock) {
        val ext = originalName.substringAfterLast('.', "").lowercase()
        val base = originalName.substringBeforeLast('.', originalName)
        val slug = base.replace(Regex("[^A-Za-z0-9\\u4e00-\\u9fa5_-]"), "-").trim('-').take(40).ifBlank { "image" }
        val hash = java.security.MessageDigest.getInstance("SHA-1").digest(bytes).joinToString("") { "%02x".format(it) }.take(8)
        val name = "$hash-$slug.$ext"
        val dir = File(brain, "assets/$pageId").also { it.mkdirs() }
        File(dir, name).outputStream().use { it.write(bytes) }
        val rel = "assets/$pageId/$name"
        enqueue("file", rel)
        JSONObject().put("parentId", pageId).put("name", name).put("url", mediaUrl(pageId, name))
            .put("path", rel).put("ext", ext).put("mime", assetMime(ext))
            .put("size", bytes.size).put("updatedAt", now()).put("referenced", false)
    }

    /** 把图片以 Markdown 追加到父项正文末尾（服务端 `insert=append` 的等价物），并正常入同步队列 */
    fun appendPageMedia(pageId: String, name: String, alt: String): Boolean = synchronized(lock) {
        val page = pageJson(pageId) ?: return false
        val appended = page.optString("content").trimEnd() + "\n\n![$alt](${mediaUrl(pageId, name)})\n"
        updatePage(pageId, JSONObject().put("content", appended))
        true
    }

    /**
     * 把未归属散图挂到某个父项下：内容寻址重命名后落进 `assets/<parentId>/`，原散图删除
     * （与 server lib/pageAssets.ts 的 attachUnassignedAsset 同语义：移动 + 按新父项重新命名）。
     * 调用方拿到资产后要把引用追加进正文（[appendPageMedia]），否则它立刻又变成孤儿。
     */
    fun attachOrphanAsset(name: String, parentId: String): JSONObject = synchronized(lock) {
        require(ASSET_PARENT_ID.matches(parentId) && parentId != UNASSIGNED_PARENT) { "目标父项无效" }
        val fileName = File(name).name
        require(fileName.isNotBlank() && fileName == name) { "图片路径无效" }
        require(fileName.substringAfterLast('.', "").lowercase() in ASSET_EXTENSIONS) { "图片路径无效" }
        val source = File(brain, "assets/$UNASSIGNED_PARENT/$fileName")
        require(source.isFile) { "图片不存在" }
        val asset = savePageAsset(parentId, fileName, source.readBytes())
        source.delete()
        // savePageAsset 已把新路径入队；这里补「未归属池里那张删掉了」，否则对端池子里会留一张幽灵图
        enqueue("delete", "assets/$UNASSIGNED_PARENT/$fileName")
        // 池子空了就连目录一起收掉，别在设置页留一个永远为 0 的「未归属图片」
        val pool = File(brain, "assets/$UNASSIGNED_PARENT")
        if (pool.listFiles()?.isEmpty() == true) pool.delete()
        asset
    }

    /**
     * 清空 AI 整理日志（brain 下 AIWorks/log 目录里的全部文件）与它们的索引行，知识正文一个字节不动。
     * 与 server lib/dataCleanup.ts 同语义；Android 没有关系表，relationCount 恒 0，也不广播同步。
     */
    fun wipeAiLogs(): Int = synchronized(lock) {
        val logDir = File(brain, "AIWorks/log")
        var files = 0
        if (logDir.isDirectory) logDir.walkTopDown().filter { it.isFile }.forEach { if (it.delete()) files++ }
        val ids = mutableListOf<String>()
        readableDatabase.rawQuery("SELECT id FROM pages WHERE path LIKE 'AIWorks/log/%'", null).use { c ->
            while (c.moveToNext()) ids += c.getString(0)
        }
        if (ids.isNotEmpty()) {
            writableDatabase.execSQL(
                "DELETE FROM search_tokens WHERE ref_type='page' AND ref_id IN (${ids.joinToString(",") { "?" }})",
                ids.toTypedArray(),
            )
        }
        for (table in listOf("pages", "evidence_snapshots", "file_extractions", "page_revisions")) {
            writableDatabase.execSQL("DELETE FROM $table WHERE path LIKE 'AIWorks/log/%'")
        }
        logDir.mkdirs()
        files
    }

    fun portableMetadata(): JSONObject = synchronized(lock) {
        val evidence = JSONArray()
        readableDatabase.rawQuery("SELECT path,payload,distilled,updated_at FROM evidence_snapshots", null).use { c ->
            while (c.moveToNext()) evidence.put(JSONObject()
                .put("path", c.getString(0)).put("payload", JSONObject(c.getString(1)))
                .put("distilled", c.getInt(2) == 1).put("updated_at", c.getString(3)))
        }
        JSONObject().put("format", "engram-portable-metadata-v2").put("evidence", evidence)
    }

    fun importPortableMetadata(metadata: JSONObject) = synchronized(lock) {
        val rows = metadata.optJSONArray("evidence") ?: JSONArray()
        for (i in 0 until rows.length()) {
            val row = rows.optJSONObject(i) ?: continue
            val path = row.optString("path")
            val payload = row.optJSONObject("payload") ?: continue
            if (path.isNotBlank()) saveEvidence(path, payload, row.optBoolean("distilled", true))
        }
    }

    fun knowledgeFileCount(): Int = brain.walkTopDown().count { it.isFile && !isInTrash(it) }

    fun replaceBrain(stagedBrain: File, metadata: JSONObject?) = synchronized(lock) {
        require(stagedBrain.isDirectory) { "备份缺少 brain/" }
        val replacement = File(root, "brain.restore-${newId()}")
        val previous = File(root, "brain.previous-${newId()}")
        stagedBrain.copyRecursively(replacement, overwrite = true)
        try {
            Os.rename(brain.absolutePath, previous.absolutePath)
            Os.rename(replacement.absolutePath, brain.absolutePath)
        } catch (error: Exception) {
            if (!brain.exists() && previous.exists()) runCatching { Os.rename(previous.absolutePath, brain.absolutePath) }
            replacement.deleteRecursively()
            throw error
        }
        previous.deleteRecursively()
        seedDirectories()
        writableDatabase.execSQL("DELETE FROM pages")
        writableDatabase.execSQL("DELETE FROM files")
        writableDatabase.execSQL("DELETE FROM search_tokens")
        writableDatabase.execSQL("DELETE FROM trash")
        writableDatabase.execSQL("DELETE FROM sync_outbox")
        writableDatabase.execSQL("DELETE FROM page_revisions")
        writableDatabase.execSQL("DELETE FROM evidence_snapshots")
        writableDatabase.execSQL("DELETE FROM file_extractions")
        writableDatabase.execSQL("DELETE FROM scan_state")
        // 游标是「对某个中枢事件序号」的记忆，随本地库一起换掉：留着旧游标去问 changes?since=
        // 新中枢只会回 0 条，而本端又把恢复出来的内容按旧 base 推回去，等于静默顶掉中枢的新数据
        writableDatabase.execSQL("DELETE FROM settings WHERE key IN ('sync_cursor','sync_ledger_marks_at')")
        scan()
        metadata?.let(::importPortableMetadata)
        val entries = snapshotEntries()
        for (i in 0 until entries.length()) {
            val item = entries.getJSONObject(i)
            enqueue(item.getString("kind"), item.getString("path"))
        }
    }

    fun wipe() = synchronized(lock) {
        brain.listFiles()?.filter { it != trashRoot }?.forEach { it.deleteRecursively() }; trashRoot.deleteRecursively()
        seedDirectories()
        writableDatabase.execSQL("DELETE FROM pages"); writableDatabase.execSQL("DELETE FROM files"); writableDatabase.execSQL("DELETE FROM search_tokens"); writableDatabase.execSQL("DELETE FROM trash"); writableDatabase.execSQL("DELETE FROM sync_outbox"); writableDatabase.execSQL("DELETE FROM page_revisions"); writableDatabase.execSQL("DELETE FROM evidence_snapshots"); writableDatabase.execSQL("DELETE FROM file_extractions"); writableDatabase.execSQL("DELETE FROM scan_state")
        // 清库后本地已无内容，游标一并归零，下一轮从全量对账重新开始（同 replaceBrain）
        writableDatabase.execSQL("DELETE FROM settings WHERE key IN ('sync_cursor','sync_ledger_marks_at')")
    }

    private fun sanitizeName(value: String) = value.replace(Regex("[\\\\/:*?\"<>|]"), "-").trim()

    companion object {
        /** 收集箱中枢状态缓存（设置键）：离线/首轮同步完成前显示上次已知状态，不把已入库倒回待整理 */
        private const val INBOX_STATUS_CACHE_KEY = "sync_inbox_status"
        /** 同步记录保留条数（与 desktop 端 SYNC_LOG_MAX_ENTRIES 默认值同口径） */
        const val MAX_SYNC_LOG_ROWS = 2000
        /** 原始资料一级目录与固定三个二级目录（与 server/src/lib/rawSections.ts 同口径，改一处要同步另一处） */
        private const val RAW_ROOT = "原始资料"
        private const val DEFAULT_RAW_DIR = "原始资料/文档"
        private val RAW_SECTIONS = mapOf(
            "doc" to "原始资料/文档",
            "chat" to "原始资料/对话",
            "idea" to "原始资料/灵感碎片",
        )
        private val STANDARD_DIRECTORIES = listOf(
            RAW_ROOT, "原始资料/文档", "原始资料/对话", "原始资料/灵感碎片", "Wiki", "Wiki/概念", "Wiki/实体", "Wiki/查询", "Wiki/归档", "Wiki/关系",
            "AIWorks/index", "AIWorks/log", "AIWorks/scheme", "assets",
        )
        private val PAGE_DIRECTORIES = setOf("Wiki", "Wiki/概念", "Wiki/实体", "Wiki/查询", "Wiki/归档", "Wiki/关系")
        /** 图片后缀白名单（与 server lib/pageAssets.ts 的 isAssetFile 同一张表） */
        private val ASSET_EXTENSIONS = setOf("png", "jpg", "jpeg", "gif", "webp", "svg", "avif", "bmp")
        /** 图片资产目录名：页面 id 或未归属池（与 server lib/pageAssets.ts 的 isParentId 同口径） */
        private val ASSET_PARENT_ID = Regex("^[A-Za-z0-9_-]{1,64}$")
        /** 未归属图片池的目录名（与 server lib/pageAssets.ts 的 UNASSIGNED_PARENT 一致） */
        private const val UNASSIGNED_PARENT = "_unassigned"
        private val PAGE_TYPES = setOf("concept", "person", "customer", "org", "project", "other", "doc", "note")

        private fun typeDirectory(type: String) = when (type) {
            "person", "customer", "org", "project", "other" -> "Wiki/实体"
            else -> "Wiki/概念"
        }

        private fun databasePath(context: Context) =
            File(File(context.filesDir, "engram"), "wiki.db").absolutePath

        /** 启动前清理异常退出遗留的临时文件（brain 下 *.sync.tmp / .*.tmp，root 下 sync-*.tmp / upload-*.tmp / snapshot-*.json）。 */
        internal fun sweepOrphanedTempFiles(root: File, brain: File) {
            val trashDir = File(brain, ".trash")
            if (brain.isDirectory) {
                brain.walkTopDown()
                    .onEnter { it == brain || (it != trashDir && !it.name.startsWith('.')) }
                    .filter { it.isFile }
                    .forEach { file ->
                        val lower = file.name.lowercase()
                        if (lower.endsWith(".sync.tmp") || (file.name.startsWith('.') && lower.endsWith(".tmp"))) {
                            runCatching { file.delete() }
                        }
                    }
            }
            if (root.isDirectory) {
                root.listFiles()?.forEach { file ->
                    if (!file.isFile) return@forEach
                    val lower = file.name.lowercase()
                    val isOrphan = (lower.startsWith("sync-") && lower.endsWith(".tmp")) ||
                        (lower.startsWith("upload-") && lower.endsWith(".tmp")) ||
                        (lower.startsWith("snapshot-") && lower.endsWith(".json"))
                    if (isOrphan) runCatching { file.delete() }
                }
            }
        }
    }
}
