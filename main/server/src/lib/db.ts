import Database from 'better-sqlite3';
import { DB_FILE, ensureDirs } from '../config.js';
import { deriveReportIdentity } from './reportIdentity.js';
import { ftsSegment } from './fts.js';
import { DEFAULT_SEARCH_SYNONYMS } from './searchSynonyms.js';

ensureDirs();

export const db: Database.Database = new Database(DB_FILE);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');
db.pragma('synchronous = NORMAL');
db.pragma('temp_store = MEMORY');
db.pragma('cache_size = -32000');

export function migrate() {
  const migrateSchema = db.transaction(() => {
    db.exec(`
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS pages (
    id TEXT PRIMARY KEY,
    path TEXT UNIQUE NOT NULL,
    title TEXT NOT NULL,
    type TEXT NOT NULL DEFAULT 'note',
    tags TEXT NOT NULL DEFAULT '[]',
    summary TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,
    word_count INTEGER NOT NULL DEFAULT 0,
    guide_version INTEGER NOT NULL DEFAULT 0
  );

  CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(
    title, content, tags, page_id UNINDEXED, tokenize = 'unicode61'
  );

  -- 非 md 文件（docx/pdf/...），文本被提取后参与索引
  CREATE TABLE IF NOT EXISTS files (
    id TEXT PRIMARY KEY,
    path TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    ext TEXT NOT NULL,
    size INTEGER NOT NULL DEFAULT 0,
    text TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0
  );

  CREATE VIRTUAL TABLE IF NOT EXISTS files_fts USING fts5(
    name, content, file_id UNINDEXED, tokenize = 'unicode61'
  );

  -- FTS 词表（错字兜底在词表内做编辑距离 ≤1 邻居扩展）
  CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts_v USING fts5vocab('pages_fts', 'row');
  CREATE VIRTUAL TABLE IF NOT EXISTS files_fts_v USING fts5vocab('files_fts', 'row');

  CREATE TABLE IF NOT EXISTS file_extractions (
    file_id TEXT PRIMARY KEY,
    source_hash TEXT NOT NULL DEFAULT '',
    text_hash TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    method TEXT NOT NULL DEFAULT '',
    page_count INTEGER NOT NULL DEFAULT 0,
    extracted_pages INTEGER NOT NULL DEFAULT 0,
    ocr_pages INTEGER NOT NULL DEFAULT 0,
    skipped_pages INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    started_at TEXT,
    completed_at TEXT,
    updated_at TEXT NOT NULL,
    FOREIGN KEY(file_id) REFERENCES files(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_file_extractions_status
    ON file_extractions(status, updated_at DESC);

  CREATE TABLE IF NOT EXISTS file_extraction_pages (
    file_id TEXT NOT NULL,
    page_number INTEGER NOT NULL,
    method TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    text TEXT NOT NULL DEFAULT '',
    error TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY(file_id, page_number),
    FOREIGN KEY(file_id) REFERENCES files(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_file_extraction_pages_status
    ON file_extraction_pages(file_id, status, page_number);

  CREATE TABLE IF NOT EXISTS chunks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ref_type TEXT NOT NULL,          -- 'page' | 'file'
    ref_id TEXT NOT NULL,
    idx INTEGER NOT NULL,
    heading TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_chunks_ref ON chunks(ref_type, ref_id);

  CREATE TABLE IF NOT EXISTS index_states (
    ref_type TEXT NOT NULL,
    ref_id TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    model_key TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY(ref_type, ref_id)
  );

  CREATE TABLE IF NOT EXISTS entities (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE NOT NULL,
    type TEXT NOT NULL DEFAULT 'concept'
  );

  CREATE TABLE IF NOT EXISTS edges (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    src_page TEXT NOT NULL,          -- page id
    dst_page TEXT,                   -- 已解析的 wikilink 目标 page id
    dst_title TEXT,                  -- 未解析的 wikilink 目标标题（死链）
    entity_id INTEGER,               -- LLM 抽取的实体
    rel TEXT NOT NULL,               -- 'link' | 'tag' | 类型化关系
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_edges_src ON edges(src_page);
  CREATE INDEX IF NOT EXISTS idx_edges_dst ON edges(dst_page);

  CREATE TABLE IF NOT EXISTS reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_at TEXT NOT NULL,
    kind TEXT NOT NULL,              -- duplicate|deadlink|contradiction|enrich|stale
    payload TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open'   -- open|resolved|dismissed
  );

  CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,              -- embed|extract|summarize|index_file
    payload TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    error TEXT,
    created_at TEXT NOT NULL,
    run_at TEXT
  );

  CREATE TABLE IF NOT EXISTS mcp_tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    token TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL DEFAULT 'default',
    created_at TEXT NOT NULL
  );

  -- 公司全名核验通道（唯一允许问用户的事，问在对话里）：Agent 登记待核名称 →
  -- 在对话里问用户是否允许联网查企查查/天眼查（内置 Agent 经 engram ask 弹底部选项、
  -- 外部 Agent 用自己的提问能力）→ engram names answer 回填答复 → Agent 回填查到的工商全名 →
  -- 用户同意后由服务端改名。
  -- 与 ingest_questions（旧内置提炼管线，已停用）无关，也不是通用提问通道：
  -- 只服务「公司类实体页标题用工商全名」这一条口径。
  -- （通用提问通道在 assistant_questions：内置 Agent 的 engram ask 弹窗走那张表。）
  CREATE TABLE IF NOT EXISTS entity_name_checks (
    id TEXT PRIMARY KEY,
    entity TEXT NOT NULL,                        -- 材料里的写法（待核名称，通常是简称）
    page_id TEXT,                                -- 关联页面 id（实体尚未建页时为空）
    page_path TEXT NOT NULL DEFAULT '',
    page_title TEXT NOT NULL DEFAULT '',
    stage TEXT NOT NULL DEFAULT 'query_consent', -- query_consent | lookup | rename_consent | closed
    full_name TEXT NOT NULL DEFAULT '',          -- 全名：kb_hit 为资料库候选，renamed 为采用的全名
    full_name_source TEXT NOT NULL DEFAULT '',   -- 出处（资料库路径 / 企查查·天眼查 链接或说明）
    note TEXT NOT NULL DEFAULT '',               -- Agent 说明（候选、同名主体、为什么这么取）
    query_consent TEXT NOT NULL DEFAULT '',      -- '' | granted | denied
    rename_consent TEXT NOT NULL DEFAULT '',     -- '' | granted | denied
    outcome TEXT NOT NULL DEFAULT '',            -- '' | kb_hit | renamed | kept_material | no_full_name | query_denied
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    answered_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_entity_name_checks_stage
    ON entity_name_checks(stage, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_entity_name_checks_entity
    ON entity_name_checks(entity, created_at DESC);

  -- 原始资料消化记录（保留旧 API 的 at 字段，并增加内容幂等状态）
  CREATE TABLE IF NOT EXISTS ingest_log (
    path TEXT PRIMARY KEY,
    at TEXT NOT NULL,
    content_hash TEXT,
    status TEXT NOT NULL DEFAULT 'completed',
    run_id TEXT,
    error TEXT
  );

  CREATE TABLE IF NOT EXISTS ingest_runs (
    id TEXT PRIMARY KEY,
    path TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    source_version_id TEXT,
    status TEXT NOT NULL,
    commit_status TEXT NOT NULL DEFAULT 'pending',
    derived_status TEXT NOT NULL DEFAULT 'pending',
    started_at TEXT NOT NULL,
    finished_at TEXT,
    stats TEXT NOT NULL DEFAULT '{}',
    error TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_ingest_runs_path ON ingest_runs(path, started_at DESC);

  CREATE TABLE IF NOT EXISTS ingest_facts (
    run_id TEXT NOT NULL,
    fact_id TEXT NOT NULL,
    statement TEXT NOT NULL,
    sources TEXT NOT NULL,
    PRIMARY KEY(run_id, fact_id),
    FOREIGN KEY(run_id) REFERENCES ingest_runs(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS ingest_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    stage TEXT NOT NULL,
    at TEXT NOT NULL,
    input_hash TEXT,
    payload TEXT NOT NULL,
    FOREIGN KEY(run_id) REFERENCES ingest_runs(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_ingest_audit_run ON ingest_audit(run_id, id);

  CREATE TABLE IF NOT EXISTS ingest_history_hidden (
    run_id TEXT PRIMARY KEY,
    hidden_at TEXT NOT NULL,
    FOREIGN KEY(run_id) REFERENCES ingest_runs(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS source_versions (
    id TEXT PRIMARY KEY,
    path TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    previous_id TEXT,
    status TEXT NOT NULL DEFAULT 'processing',
    created_at TEXT NOT NULL,
    activated_at TEXT,
    error TEXT,
    UNIQUE(path, content_hash)
  );
  CREATE INDEX IF NOT EXISTS idx_source_versions_path ON source_versions(path, created_at DESC);

  CREATE TABLE IF NOT EXISTS page_contributions (
    id TEXT PRIMARY KEY,
    page_id TEXT NOT NULL,
    source_version_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    contribution_key TEXT NOT NULL,
    fact_ids TEXT NOT NULL DEFAULT '[]',
    relations TEXT NOT NULL DEFAULT '[]',
    content TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL DEFAULT '',
    domain TEXT NOT NULL DEFAULT '',
    confidence TEXT NOT NULL DEFAULT '中',
    source_ref TEXT NOT NULL DEFAULT '',
    managed INTEGER NOT NULL DEFAULT 1,
    active INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(page_id, source_version_id),
    FOREIGN KEY(page_id) REFERENCES pages(id) ON DELETE CASCADE,
    FOREIGN KEY(source_version_id) REFERENCES source_versions(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_page_contributions_page ON page_contributions(page_id, active);
  CREATE INDEX IF NOT EXISTS idx_page_contributions_source ON page_contributions(source_version_id, active);

  CREATE TABLE IF NOT EXISTS page_syntheses (
    id TEXT PRIMARY KEY,
    page_id TEXT NOT NULL,
    input_hash TEXT NOT NULL,
    evidence_hash TEXT NOT NULL,
    trigger_run_id TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    summary TEXT NOT NULL DEFAULT '',
    domain TEXT NOT NULL DEFAULT '',
    confidence TEXT NOT NULL DEFAULT '中',
    current_content TEXT NOT NULL DEFAULT '',
    related_content TEXT NOT NULL DEFAULT '',
    timeline_content TEXT NOT NULL DEFAULT '',
    evidence_map TEXT NOT NULL DEFAULT '{}',
    source_version_ids TEXT NOT NULL DEFAULT '[]',
    manual_changed INTEGER NOT NULL DEFAULT 0,
    error TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(page_id, input_hash),
    FOREIGN KEY(page_id) REFERENCES pages(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_page_syntheses_page
    ON page_syntheses(page_id, status, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_page_syntheses_run
    ON page_syntheses(trigger_run_id, status);

  CREATE TABLE IF NOT EXISTS ingest_questions (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    source_version_id TEXT,
    path TEXT NOT NULL,
    question TEXT NOT NULL,
    fact_ids TEXT NOT NULL DEFAULT '[]',
    acceptance TEXT NOT NULL DEFAULT '[]',
    answer TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'open',
    job_id INTEGER,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY(run_id) REFERENCES ingest_runs(id) ON DELETE CASCADE,
    FOREIGN KEY(job_id) REFERENCES jobs(id) ON DELETE SET NULL
  );
  CREATE INDEX IF NOT EXISTS idx_ingest_questions_path ON ingest_questions(path, status, created_at DESC);

  CREATE TABLE IF NOT EXISTS ingest_candidates (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    source_version_id TEXT,
    source_path TEXT NOT NULL,
    source_name TEXT NOT NULL DEFAULT '',
    normalized_name TEXT NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    domain TEXT NOT NULL DEFAULT '',
    confidence TEXT NOT NULL DEFAULT '中',
    summary TEXT NOT NULL DEFAULT '',
    fact_ids TEXT NOT NULL DEFAULT '[]',
    relations TEXT NOT NULL DEFAULT '[]',
    content TEXT NOT NULL DEFAULT '',
    reason TEXT NOT NULL DEFAULT '',
    evidence_eligible INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'open',
    target_page_id TEXT,
    preview_token TEXT,
    preview_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(run_id, normalized_name, kind),
    FOREIGN KEY(run_id) REFERENCES ingest_runs(id) ON DELETE CASCADE,
    FOREIGN KEY(source_version_id) REFERENCES source_versions(id) ON DELETE SET NULL
  );
  CREATE INDEX IF NOT EXISTS idx_ingest_candidates_identity
    ON ingest_candidates(normalized_name, kind, status, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_ingest_candidates_source
    ON ingest_candidates(source_path, source_version_id, status);

  CREATE TABLE IF NOT EXISTS semantic_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope TEXT NOT NULL,
    ref_id TEXT NOT NULL DEFAULT '',
    stage TEXT NOT NULL,
    model_tag TEXT NOT NULL,
    input_hash TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'succeeded',
    output TEXT NOT NULL DEFAULT '',
    error TEXT NOT NULL DEFAULT '',
    duration_ms INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_semantic_events_ref
    ON semantic_events(scope, ref_id, stage, created_at DESC);

  CREATE TABLE IF NOT EXISTS llm_usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    operation TEXT NOT NULL DEFAULT 'chat',
    tag TEXT NOT NULL DEFAULT '',
    scope TEXT NOT NULL DEFAULT '',
    ref_id TEXT NOT NULL DEFAULT '',
    stage TEXT NOT NULL DEFAULT '',
    prefix_hash TEXT NOT NULL DEFAULT '',
    history_messages INTEGER NOT NULL DEFAULT 0,
    prompt_version TEXT NOT NULL DEFAULT '',
    cache_scope TEXT NOT NULL DEFAULT '',
    dependency_hash TEXT NOT NULL DEFAULT '',
    result_cache_hit INTEGER NOT NULL DEFAULT 0,
    retry_reason TEXT NOT NULL DEFAULT '',
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    cache_miss_tokens INTEGER NOT NULL DEFAULT 0,
    cache_reported INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    raw_usage TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_llm_usage_created
    ON llm_usage(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_llm_usage_tag
    ON llm_usage(tag, created_at DESC);

  CREATE TABLE IF NOT EXISTS semantic_cache (
    cache_key TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    stage TEXT NOT NULL,
    model_key TEXT NOT NULL,
    prompt_version TEXT NOT NULL,
    dependency_hash TEXT NOT NULL DEFAULT '',
    output TEXT NOT NULL,
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    hits INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    last_used_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_semantic_cache_used
    ON semantic_cache(last_used_at DESC);

  CREATE TABLE IF NOT EXISTS office_edit_sessions (
    document_key TEXT PRIMARY KEY,
    path TEXT NOT NULL,
    base_hash TEXT NOT NULL,
    version_id TEXT,
    status TEXT NOT NULL DEFAULT 'editing',
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_office_sessions_path ON office_edit_sessions(path, updated_at DESC);

  CREATE TABLE IF NOT EXISTS office_versions (
    id TEXT PRIMARY KEY,
    path TEXT NOT NULL,
    file_id TEXT NOT NULL,
    stored_path TEXT UNIQUE NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    reason TEXT NOT NULL,
    session_key TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_office_versions_path ON office_versions(path, created_at DESC);

  CREATE TABLE IF NOT EXISTS assistant_sessions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    archived INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_assistant_sessions_updated
    ON assistant_sessions(archived, updated_at DESC);

  CREATE TABLE IF NOT EXISTS assistant_messages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    run_id TEXT,
    role TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    metadata TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    FOREIGN KEY(session_id) REFERENCES assistant_sessions(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_assistant_messages_session
    ON assistant_messages(session_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_assistant_messages_run
    ON assistant_messages(run_id, created_at);

  CREATE TABLE IF NOT EXISTS assistant_runs (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    user_message_id TEXT NOT NULL,
    assistant_message_id TEXT,
    status TEXT NOT NULL,
    context TEXT NOT NULL DEFAULT '{}',
    step_count INTEGER NOT NULL DEFAULT 0,
    cancel_requested INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    ingested_path TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT,
    FOREIGN KEY(session_id) REFERENCES assistant_sessions(id) ON DELETE CASCADE,
    FOREIGN KEY(user_message_id) REFERENCES assistant_messages(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_assistant_runs_session
    ON assistant_runs(session_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_assistant_runs_status
    ON assistant_runs(status, updated_at);

  CREATE TABLE IF NOT EXISTS assistant_tool_calls (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    name TEXT NOT NULL,
    arguments TEXT NOT NULL DEFAULT '{}',
    risk TEXT NOT NULL,
    status TEXT NOT NULL,
    preview TEXT NOT NULL DEFAULT '{}',
    result TEXT NOT NULL DEFAULT '{}',
    undo TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY(run_id) REFERENCES assistant_runs(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_assistant_tool_calls_run
    ON assistant_tool_calls(run_id, created_at);

  -- 内置 Agent 派出的子代理（dsh 的 subagent / subagent_fork / workflow / ralph 子会话）：
  -- 对话流里要看得见「用了哪个子代理、在干什么、结果如何」，所以生命周期单独落表，
  -- 而不是塞进 assistant_tool_calls 的 result（后台子代理会比那一轮活得更久）。
  CREATE TABLE IF NOT EXISTS assistant_subagents (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    run_id TEXT,
    -- 父会话：根会话（本表 session_id 对应的 dsh 会话）id 或另一个子代理的 child_session_id
    parent_session_id TEXT NOT NULL DEFAULT '',
    child_session_id TEXT NOT NULL,
    -- 派发它的那次工具调用行 id：前端据此把「委派工具卡」升级成子代理卡，不再重复显示
    parent_call_id TEXT,
    label TEXT NOT NULL DEFAULT '',
    mode TEXT NOT NULL DEFAULT '',
    provider TEXT NOT NULL DEFAULT '',
    prompt TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    stop_reason TEXT NOT NULL DEFAULT '',
    result TEXT NOT NULL DEFAULT '',
    activity TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY(session_id) REFERENCES assistant_sessions(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_assistant_subagents_session
    ON assistant_subagents(session_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_assistant_subagents_child
    ON assistant_subagents(child_session_id);

  -- Agent 提问（内置 Agent 经 engram ask 向用户提问）：一行一个问题，
  -- 界面在对话最下侧弹选项，用户点选即答复（status: pending → answered）。
  -- 提问是「本轮阻塞」的：CLI 提问调用挂起等答复，超时 / 本轮结束由服务端收口成 expired / cancelled。
  CREATE TABLE IF NOT EXISTS assistant_questions (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    run_id TEXT NOT NULL DEFAULT '',
    header TEXT NOT NULL DEFAULT '',
    question TEXT NOT NULL,
    options TEXT NOT NULL DEFAULT '[]',
    multi_select INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending',
    selected TEXT NOT NULL DEFAULT '[]',
    custom TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    answered_at TEXT,
    FOREIGN KEY(session_id) REFERENCES assistant_sessions(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_assistant_questions_session
    ON assistant_questions(session_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_assistant_questions_run
    ON assistant_questions(run_id, status);

  -- 正文位置引用令牌（「让 Agent 写在光标这里」）：用户引用一个块后，Agent 用
  -- engram pages insert pos_xxx 把正文插到该块之后。锚点原文 + occurrence 用于重新定位，
  -- used_at 保证一次有效（重复调用返回第一次的结果，不重复插入）。
  CREATE TABLE IF NOT EXISTS assistant_positions (
    token TEXT PRIMARY KEY,
    session_id TEXT NOT NULL DEFAULT '',
    run_id TEXT NOT NULL DEFAULT '',
    page_id TEXT,
    page_path TEXT NOT NULL,
    page_title TEXT,
    anchor_text TEXT NOT NULL,
    occurrence INTEGER NOT NULL DEFAULT 1,
    heading_path TEXT NOT NULL DEFAULT '[]',
    before_text TEXT NOT NULL DEFAULT '',
    after_text TEXT NOT NULL DEFAULT '',
    placement TEXT NOT NULL DEFAULT 'after',
    created_at TEXT NOT NULL,
    used_at TEXT,
    result_path TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_assistant_positions_run
    ON assistant_positions(run_id);
  CREATE INDEX IF NOT EXISTS idx_assistant_positions_created
    ON assistant_positions(created_at);

  -- 任务看板的跨端副本：全端唯一一份（id 恒为 default），按答案生成时刻「最新者胜」整体替换。
  -- 为什么不像页面那样做字符级合并：看板是模型一次提炼的整份产物，逐字融合会产生没有人写过的第 N 版。
  CREATE TABLE IF NOT EXISTS task_board_sync(
    id TEXT PRIMARY KEY,
    payload TEXT NOT NULL,
    generated_at TEXT NOT NULL,
    node_id TEXT NOT NULL DEFAULT '',
    node_label TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  );

  -- 客户调研任务只在执行端记账；成品原始资料使用既有页面同步。
  CREATE TABLE IF NOT EXISTS customer_research_tasks(
    id TEXT PRIMARY KEY,
    customer TEXT NOT NULL,
    scope TEXT NOT NULL,
    client TEXT NOT NULL,
    rules TEXT NOT NULL,
    save_requested INTEGER NOT NULL DEFAULT 0,
    session_id TEXT NOT NULL DEFAULT '',
    run_id TEXT NOT NULL DEFAULT '',
    report TEXT NOT NULL DEFAULT '',
    path TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    report_date TEXT NOT NULL DEFAULT '',
    time_zone TEXT NOT NULL DEFAULT 'UTC',
    -- 机器可读结论（JSON：mode/status/method/webSources/kbSources/reason/attempts）；'' = 旧任务或未收口
    verdict TEXT NOT NULL DEFAULT '',
    -- 记录清除：软删除（墓碑随 research 同步跨端，知识库里的报告文件不动）
    deleted INTEGER NOT NULL DEFAULT 0,
    -- 入库方式：'new' 新版本 / 'overwrite' 覆盖旧报告；overwrite_path 是覆盖目标文件
    save_mode TEXT NOT NULL DEFAULT '',
    overwrite_path TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS idx_customer_research_created ON customer_research_tasks(created_at);

  -- 会话墓碑：本端删过的会话记一行，避免对端还留着的旧副本在全量对账时把已删会话「复活」回来
  CREATE TABLE IF NOT EXISTS assistant_session_tombstones(
    session_id TEXT PRIMARY KEY,
    deleted_at TEXT NOT NULL,
    node_id TEXT NOT NULL DEFAULT ''
  );

  -- 桌面端远端免密接入已移除，清理旧版本留下的连接令牌
  DROP TABLE IF EXISTS desktop_tokens;
  `);

  ensureColumn('ingest_log', 'content_hash', 'TEXT');
  ensureColumn('ingest_log', 'status', `TEXT NOT NULL DEFAULT 'completed'`);
  ensureColumn('ingest_log', 'run_id', 'TEXT');
  ensureColumn('ingest_log', 'error', 'TEXT');
  ensureColumn('ingest_runs', 'source_version_id', 'TEXT');
  ensureColumn('ingest_runs', 'commit_status', `TEXT NOT NULL DEFAULT 'pending'`);
  ensureColumn('ingest_runs', 'derived_status', `TEXT NOT NULL DEFAULT 'pending'`);
  ensureColumn('ingest_runs', 'input_signature', `TEXT NOT NULL DEFAULT ''`);
  ensureColumn('ingest_runs', 'llm_prompt_tokens', `INTEGER NOT NULL DEFAULT 0`);
  ensureColumn('ingest_questions', 'job_id', 'INTEGER');
  ensureColumn('ingest_questions', 'error', 'TEXT');
  ensureColumn('assistant_sessions', 'chat_anchor_id', 'TEXT');
  // 内置 Agent（dsh）会话 id：续聊时用同一条 dsh Session
  ensureColumn('assistant_sessions', 'dsh_session_id', 'TEXT');
  // 会话标题来源：default（新对话）/ auto（Engram 按内容自动命名）/ user（用户手动改名，自动命名不再覆盖）
  ensureColumn('assistant_sessions', 'title_source', 'TEXT');
  // 内置 Agent 每轮的模型用量（JSON：{ main, subagents }，见 assistant/usage.ts）：缓存命中率据此显示
  ensureColumn('assistant_runs', 'usage', 'TEXT');
  // 多端同步：该会话首次产生的设备（镜像来的会话照常落同一张表，这里用于界面标注「来自哪台设备」）
  ensureColumn('assistant_sessions', 'origin_node_id', `TEXT NOT NULL DEFAULT ''`);
  ensureColumn('assistant_sessions', 'origin_node_label', `TEXT NOT NULL DEFAULT ''`);
  // 系统会话标记（当前只有 task_board）：这类会话不参与会话同步，否则每台设备各留一份「任务看板」会话
  ensureColumn('assistant_sessions', 'system_key', `TEXT NOT NULL DEFAULT ''`);
  // 本对话指定的模型（JSON {provider, model}）：只在本机生效，空 = 跟随控制台默认模型。
  // 刻意不进会话同步投影——对话模型属于「当前这台设备正在怎么跑」，跟到别的端会互相顶掉。
  ensureColumn('assistant_sessions', 'model_route', `TEXT NOT NULL DEFAULT ''`);
  // 历史对话整理（2026-11-30）：置顶、自定义分组、手动排序与「整理时间」。
  //  pinned      置顶标记：置顶会话单独排在最上面，不占用分组内的位置
  //  pinned_at   置顶时刻：多个置顶之间按它稳定排序（按时间模式时仍按会话时间排）
  //  group_id    自定义分组 id（空 = 未分组）；分组定义存在 session_groups 偏好里，随「会话」分类同步
  //  sort_order  手动模式下的组内序号（同组内越小越靠前；其他排序模式忽略）
  //  arranged_at 最近一次整理时刻：置顶/分组/序号跨端合并时按它判定谁更新，
  //              不碰 updated_at（updated_at 是「最后一条消息」，不能拿来当整理时间）
  ensureColumn('assistant_sessions', 'pinned', `INTEGER NOT NULL DEFAULT 0`);
  ensureColumn('assistant_sessions', 'pinned_at', `TEXT NOT NULL DEFAULT ''`);
  ensureColumn('assistant_sessions', 'group_id', `TEXT NOT NULL DEFAULT ''`);
  ensureColumn('assistant_sessions', 'sort_order', `INTEGER NOT NULL DEFAULT 0`);
  ensureColumn('assistant_sessions', 'arranged_at', `TEXT NOT NULL DEFAULT ''`);
  ensureColumn('ingest_candidates', 'evidence_eligible', `INTEGER NOT NULL DEFAULT 0`);
  ensureColumn('semantic_events', 'status', `TEXT NOT NULL DEFAULT 'succeeded'`);
  ensureColumn('semantic_events', 'error', `TEXT NOT NULL DEFAULT ''`);
  ensureColumn('semantic_events', 'duration_ms', `INTEGER NOT NULL DEFAULT 0`);
  // 客户调研 v2：主体核验结论与报告模式（前端显示「主体未核实/查无此主体」警示）
  ensureColumn('customer_research_tasks', 'verdict', `TEXT NOT NULL DEFAULT ''`);
  // 客户调研 v3：记录清除（软删除墓碑）与入库方式（新版本/覆盖旧报告）
  ensureColumn('customer_research_tasks', 'deleted', `INTEGER NOT NULL DEFAULT 0`);
  ensureColumn('customer_research_tasks', 'save_mode', `TEXT NOT NULL DEFAULT ''`);
  ensureColumn('customer_research_tasks', 'overwrite_path', `TEXT NOT NULL DEFAULT ''`);
  ensureColumn('llm_usage', 'scope', `TEXT NOT NULL DEFAULT ''`);
  ensureColumn('llm_usage', 'ref_id', `TEXT NOT NULL DEFAULT ''`);
  ensureColumn('llm_usage', 'stage', `TEXT NOT NULL DEFAULT ''`);
  ensureColumn('llm_usage', 'prefix_hash', `TEXT NOT NULL DEFAULT ''`);
  ensureColumn('llm_usage', 'history_messages', `INTEGER NOT NULL DEFAULT 0`);
  ensureColumn('llm_usage', 'prompt_version', `TEXT NOT NULL DEFAULT ''`);
  ensureColumn('llm_usage', 'cache_scope', `TEXT NOT NULL DEFAULT ''`);
  ensureColumn('llm_usage', 'dependency_hash', `TEXT NOT NULL DEFAULT ''`);
  ensureColumn('llm_usage', 'result_cache_hit', `INTEGER NOT NULL DEFAULT 0`);
  ensureColumn('llm_usage', 'retry_reason', `TEXT NOT NULL DEFAULT ''`);
  ensureColumn('semantic_cache', 'prompt_tokens', `INTEGER NOT NULL DEFAULT 0`);
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_llm_usage_ref
     ON llm_usage(scope, ref_id, stage, created_at DESC)`
  );
  ensureColumn('jobs', 'stage', `TEXT NOT NULL DEFAULT '等待执行'`);
  ensureColumn('jobs', 'progress', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('jobs', 'detail', `TEXT NOT NULL DEFAULT ''`);
  ensureColumn('jobs', 'updated_at', `TEXT NOT NULL DEFAULT ''`);
  ensureColumn('jobs', 'cancel_requested', `INTEGER NOT NULL DEFAULT 0`);
  ensureColumn('jobs', 'run_token', `TEXT NOT NULL DEFAULT ''`);
  ensureColumn('jobs', 'assistant_session_id', 'TEXT');
  // 失败任务的「已读/忽略」时间：首页「N 项失败」只统计未忽略的近期失败，
  // 用户认可某条失败不用再管后写这里（不覆盖 updated_at，30 天保留期照旧）。
  ensureColumn('jobs', 'acknowledged_at', 'TEXT');
  // 多端同步：本端已知的每页 hub 版本号（仅 hub 上必然等于当前版本；节点上是最后已知值）
  ensureColumn('pages', 'sync_revision', 'INTEGER NOT NULL DEFAULT 0');
  // 启动扫描增量指纹（见 lib/vault.ts scanVaultPages）：上次扫到该页面时的文件 mtimeMs + size。
  // NULL = 尚未建立基线（老库升级后的首次扫描 / 新插入行），下次扫描全量处理并写回再跳过。
  // 与页面行同表而不是单独建表：行删除/重建、id 迁移、路径移动都不需要额外对账指纹。
  ensureColumn('pages', 'file_mtime_ms', 'REAL');
  ensureColumn('pages', 'file_size', 'INTEGER');
  // 死链回填（extractor.resolveDeadLinks）与 wikilink 解析（wirePageEdges）都按 lower(title) 匹配，
  // 而 pages 上只有 path 唯一索引：每次页面索引都要全表扫，rebuildAll 逐页跑会放大成
  // O(页 × 链 × 页)。表达式索引让这两处匹配走索引（IF NOT EXISTS，存量库启动即补齐）。
  db.exec(`CREATE INDEX IF NOT EXISTS idx_pages_title_lower ON pages(lower(title))`);
  // jobs 表 status 索引：job runner 每秒 tick 查 WHERE status='pending'/'running'，
  // 无索引时全表扫描；大量 failed/done 行积累后拖慢 DB、争用磁盘 I/O 致事件循环间歇阻塞。
  db.exec(`CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status, id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_jobs_kind_status ON jobs(kind, status)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_jobs_run_token ON jobs(run_token)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_pages_updated_active ON pages(updated_at DESC) WHERE deleted = 0`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_files_updated_active ON files(updated_at DESC) WHERE deleted = 0`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_edges_rel_src ON edges(rel, src_page)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_edges_rel_dst ON edges(rel, dst_page)`);
  ensureColumn('reports', 'issue_key', `TEXT NOT NULL DEFAULT ''`);
  ensureColumn('reports', 'fingerprint', `TEXT NOT NULL DEFAULT ''`);
  backfillReportIdentity();
  normalizeIdentityAmbiguityPairs();
  closeStaleIdentityAmbiguityReports();
  dedupeReportIdentity();
  db.exec(`CREATE INDEX IF NOT EXISTS idx_reports_issue ON reports(kind, issue_key)`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_reports_fingerprint ON reports(kind, issue_key, fingerprint)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_ingest_questions_job ON ingest_questions(job_id)`);
  db.prepare(
    `UPDATE jobs SET updated_at = COALESCE(NULLIF(updated_at, ''), run_at, created_at)
     WHERE updated_at = ''`
  ).run();
  db.prepare(
    `UPDATE assistant_runs
     SET status = 'interrupted',
         error = COALESCE(error, '服务重启导致运行中断，可安全重试'),
         updated_at = ?
     WHERE status IN ('queued', 'running', 'executing')`
  ).run(now());
  // 重启时还在等用户点选的提问一并作废：那一轮已经中断，挂起的 CLI 提问调用也没了等待者，
  // 留着 pending 会让弹窗永远挂着（用户点了也无人接收）。
  db.prepare(
    `UPDATE assistant_questions SET status = 'expired' WHERE status = 'pending'`
  ).run();
  // 排队中的消息随重启一起作废：摘掉「排队中」标记，否则界面会一直标着等一条永远不会来的回复
  // （被中断的轮次在界面上可重试，用户点重试即可再发一次）
  const staleQueued = db
    .prepare(
      `SELECT m.id AS id, m.metadata AS metadata
       FROM assistant_messages m
       JOIN assistant_runs r ON r.id = m.run_id
       WHERE r.status = 'interrupted' AND m.metadata LIKE '%"queued":true%'`
    )
    .all() as any[];
  if (staleQueued.length) {
    const clearQueued = db.prepare(`UPDATE assistant_messages SET metadata = ? WHERE id = ?`);
    for (const row of staleQueued) {
      try {
        const metadata = JSON.parse(row.metadata || '{}');
        if (metadata?.queued !== true) continue;
        delete metadata.queued;
        clearQueued.run(JSON.stringify(metadata), row.id);
      } catch {
        /* 坏 JSON 不动它 */
      }
    }
  }
  // 存量会话补标题来源：补列后老行是 NULL，除默认名外都当用户命名过（自动命名不去覆盖用户起的名）
  db.prepare(
    `UPDATE assistant_sessions
     SET title_source = CASE
       WHEN title IS NULL OR TRIM(title) = '' OR title = '新对话' THEN 'default'
       ELSE 'user'
     END
     WHERE title_source IS NULL`
  ).run();
  });
  migrateSchema();
  // 存量库补列：旧行 guide_version=0（视为落后于当前提炼指南），Agent 写页时刷新
  ensureColumn('pages', 'guide_version', 'INTEGER NOT NULL DEFAULT 0');
  const usageCutoff = new Date(Date.now() - 180 * 24 * 60 * 60 * 1000).toISOString();
  db.prepare(`DELETE FROM llm_usage WHERE created_at < ?`).run(usageCutoff);
  const semanticCacheCutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  db.prepare(`DELETE FROM semantic_cache WHERE last_used_at < ?`).run(semanticCacheCutoff);
  db.prepare(
    `DELETE FROM semantic_cache WHERE cache_key IN (
       SELECT cache_key FROM semantic_cache ORDER BY last_used_at DESC LIMIT -1 OFFSET 5000
     )`
  ).run();

  // ---------- 多端同步 ----------
  // hub 全局变更日志：成员按 seq 游标拉增量；定期裁剪，落后过多走全量对账
  db.prepare(`CREATE TABLE IF NOT EXISTS sync_oplog (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    target TEXT NOT NULL,
    old_path TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL DEFAULT 0,
    node_id TEXT NOT NULL DEFAULT '',
    ts TEXT NOT NULL,
    -- file op 的内容 hash：成员重连/补拉时按它判断要不要拉文件。旧实现不存 hash，
    -- 回放出来的 file op 缺 hash 会被成员端静默跳过，离线期间的文件更新永远不落地。
    hash TEXT NOT NULL DEFAULT ''
  )`).run();
  // 旧库增量加列（CREATE TABLE IF NOT EXISTS 不会给既有表补列）；旧行 hash 为空，
  // 成员端走「无条件拉一次」的兼容路径。
  ensureColumn('sync_oplog', 'hash', `TEXT NOT NULL DEFAULT ''`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_sync_oplog_kind_target ON sync_oplog(kind, target)`);
  // 成员端待推送 outbox：page/file/delete/move 落库，进程重启后仍能补推。
  // 旧实现只有内存数组，离线删除/改名后重启就丢，下一次对账会把旧路径从中枢拉回来。
  db.prepare(`CREATE TABLE IF NOT EXISTS sync_pending_ops (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    target TEXT NOT NULL,
    old_path TEXT NOT NULL DEFAULT '',
    deleted INTEGER NOT NULL DEFAULT 0,
    deleted_at TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  )`).run();
  db.prepare(`CREATE INDEX IF NOT EXISTS idx_sync_pending_ops_target
              ON sync_pending_ops(kind, target)`).run();
  // 每页版本快照（保留最近若干版）：三方合并的祖先来源
  db.prepare(`CREATE TABLE IF NOT EXISTS page_revisions (
    path TEXT NOT NULL,
    revision INTEGER NOT NULL,
    content TEXT NOT NULL,
    node_id TEXT NOT NULL DEFAULT '',
    ts TEXT NOT NULL,
    PRIMARY KEY(path, revision)
  )`).run();
  // 每页**正文**出现过的 hash 历史（不随版本快照裁剪）。
  // 祖先版本被高频自动保存挤出保留窗口时，中枢靠它分辨「成员只是拿着旧稿」还是
  // 「真有无法合并的本地改动」：命中历史 hash 说明内容没改过，直接按中枢版本处理，
  // 不再生成 xxx-时间戳.md 冲突副本。正文 hash 忽略 frontmatter 的更新日期。
  db.prepare(`CREATE TABLE IF NOT EXISTS page_body_hashes (
    path TEXT NOT NULL,
    hash TEXT NOT NULL,
    ts TEXT NOT NULL,
    PRIMARY KEY(path, hash)
  )`).run();
  // 同步群组成员（中枢端）：为每个成员设备命名并签发专属 token
  db.prepare(`CREATE TABLE IF NOT EXISTS sync_peers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token TEXT UNIQUE NOT NULL,
    node_label TEXT NOT NULL DEFAULT '',
    last_seen_at TEXT,
    last_seq INTEGER NOT NULL DEFAULT 0,
    revoked INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`).run();
  // 成员设备上报的节点 id（连上事件流时带上）：老会话行的来源记的是这个节点 id，
  // 而广播里记的是成员 id——补设备名时两种 id 都要能认出来
  ensureColumn('sync_peers', 'node_id', `TEXT NOT NULL DEFAULT ''`);

  dropLegacyVecChunks();

  // ---------- FTS 分词版本迁移 ----------
  // 分词规则变化后存量索引与新查询口径不一致（bigram token 在旧单字索引中不存在，
  // 查询会全部落空），必须全量重写：pages_fts 清空后由启动 scanVaultPages 逐页重插
  // （增量扫描的跳过判定要求 page_id 在 pages_fts 中存在，索引清空后会自动全量重算，
  //  不依赖 file_mtime_ms 指纹）；files_fts 无此路径，这里直接重插。
  const FTS_SEGMENT_VERSION = 'bigram-v1';
  if (getSetting('fts_segment_version') !== FTS_SEGMENT_VERSION) {
    db.exec(`DELETE FROM pages_fts`);
    db.exec(`DELETE FROM files_fts`);
    const files = db
      .prepare(`SELECT id, name, text FROM files WHERE deleted = 0 AND text != ''`)
      .all() as { id: string; name: string; text: string }[];
    const insert = db.prepare(
      `INSERT INTO files_fts(name, content, file_id) VALUES(?, ?, ?)`
    );
    db.transaction(() => {
      for (const f of files) insert.run(ftsSegment(f.name), ftsSegment(f.text), f.id);
    })();
    setSetting('fts_segment_version', FTS_SEGMENT_VERSION);
  }

  // ---------- 搜索同义词预置（仅首次，用户改过/清空后不再覆盖） ----------
  // 单独用 seeded 标记判首次：用户把同义词清空为 '' 也算已自定义，不该被重置回预置表。
  // ponytail: 预置表升级（新增常用词）时旧库不会自动补——需要新词就让用户自己加，
  // 或将来加版本号按需合并；当前不做，避免覆盖用户编辑。
  if (getSetting('search_synonyms_seeded') !== '1') {
    if (getSetting('search_synonyms') === undefined) {
      setSetting('search_synonyms', DEFAULT_SEARCH_SYNONYMS);
    }
    setSetting('search_synonyms_seeded', '1');
  }
}

function dedupeReportIdentity() {
  const duplicates = db.prepare(
    `SELECT kind, issue_key, fingerprint, GROUP_CONCAT(id) ids
     FROM reports WHERE issue_key != '' AND fingerprint != ''
     GROUP BY kind, issue_key, fingerprint HAVING COUNT(*) > 1`
  ).all() as { ids: string }[];
  const remove = db.prepare(`DELETE FROM reports WHERE id = ?`);
  for (const duplicate of duplicates) {
    const ids = duplicate.ids.split(',').map(Number).sort((a, b) => b - a);
    ids.slice(1).forEach((id) => remove.run(id));
  }
}

function backfillReportIdentity() {
  const rows = db.prepare(
    `SELECT id, kind, payload FROM reports WHERE issue_key = '' OR fingerprint = ''`
  ).all() as { id: number; kind: string; payload: string }[];
  if (!rows.length) return;
  const update = db.prepare(`UPDATE reports SET issue_key = ?, fingerprint = ? WHERE id = ?`);
  for (const row of rows) {
    let payload: Record<string, any> = {};
    try { payload = JSON.parse(row.payload); } catch { /* retain fallback identity */ }
    const identity = deriveReportIdentity(row.kind, payload);
    update.run(identity.issueKey || `${row.kind}:${row.id}`, identity.fingerprint, row.id);
  }
}

/**
 * 存量 identity_ambiguity 报告按页面对归一:旧 issueKey 只含歧义页自身 id,
 * A→B 与 B→A 会各留一条。按新算法重算后,同一对只保留最早一条,其余删除
 * (归档页上的旧镜像不再有意义);迁移后 dedupeReportIdentity 兜底去重。
 */
function normalizeIdentityAmbiguityPairs() {
  const rows = db.prepare(
    `SELECT id, payload FROM reports WHERE kind = 'identity_ambiguity'`
  ).all() as { id: number; payload: string }[];
  if (!rows.length) return;
  const update = db.prepare(`UPDATE reports SET issue_key = ?, fingerprint = ? WHERE id = ?`);
  const remove = db.prepare(`DELETE FROM reports WHERE id = ?`);
  const byIssue = new Map<string, { id: number; fingerprint: string }[]>();
  for (const row of rows) {
    let payload: Record<string, any> = {};
    try { payload = JSON.parse(row.payload); } catch { /* keep row as-is */ }
    const identity = deriveReportIdentity('identity_ambiguity', payload);
    const key = identity.issueKey || `identity_ambiguity:${row.id}`;
    const entry = { id: row.id, fingerprint: identity.fingerprint };
    const list = byIssue.get(key);
    if (list) list.push(entry);
    else byIssue.set(key, [entry]);
  }
  for (const [key, entries] of byIssue) {
    // 保留最早一条(时间序最自然),镜像删除;先删后更避开唯一索引冲突
    entries.sort((a, b) => a.id - b.id);
    entries.slice(1).forEach((entry) => remove.run(entry.id));
    update.run(key, entries[0].fingerprint, entries[0].id);
  }
}

/**
 * 清扫陈旧歧义报告:open 的 identity_ambiguity 若涉页(歧义页或建议目标页)
 * 已不是活跃知识页(被合并归档/删除),继续挂着只会与死链等报告互相矛盾,
 * 统一标 dismissed(dismissed 可重开,误关有救济)。启动迁移与身份扫描前调用。
 */
export function closeStaleIdentityAmbiguityReports(): number {
  const rows = db.prepare(
    `SELECT id, payload FROM reports WHERE kind = 'identity_ambiguity' AND status = 'open'`
  ).all() as { id: number; payload: string }[];
  if (!rows.length) return 0;
  const activePage = db.prepare(
    `SELECT 1 FROM pages WHERE id = ? AND deleted = 0
       AND (path LIKE 'Wiki/概念/%' OR path LIKE 'Wiki/实体/%') LIMIT 1`
  );
  const close = db.prepare(
    `UPDATE reports SET status = 'dismissed' WHERE id = ? AND status = 'open'`
  );
  let closed = 0;
  for (const row of rows) {
    let payload: Record<string, any> = {};
    try { payload = JSON.parse(row.payload); } catch { continue; }
    const pageId = String(payload.pageId || '');
    const targetId = String(payload.suggestedTargetId || '');
    const pageActive = pageId && activePage.get(pageId);
    const targetActive = !targetId || activePage.get(targetId);
    if (!pageActive || !targetActive) {
      close.run(row.id);
      closed++;
    }
  }
  return closed;
}

function ensureColumn(table: string, column: string, definition: string) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!columns.some((entry) => entry.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

/** 清理历史版本遗留的 sqlite-vec 虚表与影子表；库缺失 vec0 扩展时按 unsafeMode + writable_schema 摘除登记 */
function dropLegacyVecChunks() {
  const exists = db
    .prepare(`SELECT 1 FROM sqlite_master WHERE name = 'vec_chunks' AND type = 'table'`)
    .get();
  if (exists) {
    try {
      db.exec(`DROP TABLE IF EXISTS vec_chunks`);
    } catch {
      // better-sqlite3 默认开启 SQLITE_DBCONFIG_DEFENSIVE，单靠 PRAGMA writable_schema = ON
      // 不会生效（保持 0），删 sqlite_master 会直接抛 SQLITE_ERROR: table sqlite_master may not be modified。
      // 必须短暂关闭防御模式，摘除无扩展的 vec0 虚表登记后立刻 RESET 并恢复防御模式。
      db.unsafeMode(true);
      try {
        db.pragma('writable_schema = ON');
        db.prepare(`DELETE FROM sqlite_master WHERE name = 'vec_chunks' AND type = 'table'`).run();
      } finally {
        try {
          db.pragma('writable_schema = RESET');
        } finally {
          db.unsafeMode(false);
        }
      }
    }
  }
  const shadows = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'vec_chunks_%'`)
    .all() as { name: string }[];
  for (const { name } of shadows) {
    if (/^vec_chunks_[A-Za-z0-9_]+$/.test(name)) {
      db.exec(`DROP TABLE IF EXISTS "${name}"`);
    }
  }
}

// ---------- settings helpers ----------
let getSettingStmt: Database.Statement | null = null;
let setSettingStmt: Database.Statement | null = null;

export function getSetting(key: string): string | undefined {
  if (!getSettingStmt) {
    getSettingStmt = db.prepare(`SELECT value FROM settings WHERE key = ?`);
  }
  const row = getSettingStmt.get(key) as
    | { value: string }
    | undefined;
  return row?.value;
}

export function setSetting(key: string, value: string) {
  if (!setSettingStmt) {
    setSettingStmt = db.prepare(
      `INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    );
  }
  setSettingStmt.run(key, value);
}

export function now(): string {
  return new Date().toISOString();
}

export function newId(): string {
  return crypto.randomUUID();
}
