import type { SettingsDomain, SettingsDomainId } from './settingsDomains';

/**
 * 设置页搜索索引（纯数据 + 纯函数，便于单测）。
 *
 * 设置项分散在 20 多个面板组件里，行级内容没有统一注册表；为了搜索「备份」「端口」「模型 Key」
 * 这类具体设置项，这里维护两份人工登记表（锚点必须指向 settingsDomains 里已登记的分组）：
 *  - SETTINGS_GROUP_KEYWORDS：给分组本身补充别名 / 旧叫法（避免在行表里重复登记同名分组）；
 *  - SETTINGS_ROW_ENTRIES：只登记标题不同于所属分组名的具体行级设置项。
 *
 * 规则：
 *  - 每条必须落在真实的 domain + group 上，group 就是跳转落点（分组卡会高亮一下）；
 *  - keywords 写别名 / 旧叫法（「梦境思考」「智能体」），不写描述性长句；
 *  - 分组本身自动来自 settingsDomains，行表不再重复登记与分组同名的条目。
 */
export interface SettingsSearchEntry {
  /** 结果标题（用户看到的设置项名） */
  title: string;
  /** 跳转落点的分组锚点（必须存在于 settingsDomains） */
  group: string;
  domain: SettingsDomainId;
  /** 额外检索词：别名、旧叫法、英文名 */
  keywords?: string;
}

/** 分组级别名 / 英文检索词（按 settingsDomains 的 group.id 索引，与分组命中合并） */
export const SETTINGS_GROUP_KEYWORDS: Readonly<Record<string, string>> = {
  'account-connection': '直连 隧道 IPv6 IPv4 局域网',
  'data-synonyms': '同义 近义 召回 搜索',
  'data-location': '数据目录 仓库 路径',
  'storage-trash': '删除 恢复 清空 trash',
  'storage-assets': '图片 占用 清理 附件',
  'panel-sync': '中枢 成员 绑定 二维码 邀请',
  'sync-content': '同步范围 设置 会话 资料',
  'sync-lan': 'lan 局域网 直连',
  'sync-dualstack': 'ipv6 ipv4 双栈 回退',
  'sync-ddns': 'ddns 域名 动态解析 cloudflare',
  'peripheral-speech': '语音 转写 听写 sensevoice asr whisper 麦克风',
  'peripheral-doxent': '办公本 讯飞 doxent 笔记 电子纸',
  'peripheral-feishu': '飞书 多维表格 bitable 授权 同步表',
  'panel-update-server': 'docker 镜像 更新 通道',
  'panel-update-desktop': 'windows 源码 增量 版本',
  'panel-update-source': 'gitea 源 地址 镜像仓库',
  'panel-update-android': 'apk ota 手机 安装包',
  'app-version': '版本号 提交 commit',
  'app-uninstall': '卸载 删除 安装目录',
  'agent-builtin': 'dsh 聊天 抽屉 工作目录 权限',
  'agent-console': '模型 api key 插件 预设 console',
  'panel-video': '视频 b站 抖音 提炼 多模态',
  'agent-dream': '梦境 dream 定时 整理 纠错',
  'agent-board': '看板 提炼 间隔',
  'agent-target': 'claude code codex 接入 cli skill 令牌',
  'agent-tools': '命令 engram cli 手册 指南',
};

/** 行级设置项索引（按大类顺序排列，只登记标题不同于分组名的具体设置项） */
export const SETTINGS_ROW_ENTRIES: readonly SettingsSearchEntry[] = [
  // 账户与访问
  { title: '修改密码', group: 'account-credentials', domain: 'account', keywords: 'password 登录密码 密码' },
  { title: '退出登录', group: 'account-credentials', domain: 'account', keywords: 'logout 登出 会话' },

  // 界面与检索
  { title: '主题', group: 'account-appearance', domain: 'interface', keywords: 'theme 深色 浅色 跟随系统 外观' },
  { title: '界面缩放', group: 'account-appearance', domain: 'interface', keywords: 'zoom 缩放 大小 比例 全局缩放 软件缩放' },
  { title: '悬停提示严格避让', group: 'account-appearance', domain: 'interface', keywords: 'tooltip 提示 悬浮' },
  { title: '显示 AI 工作区', group: 'account-appearance', domain: 'interface', keywords: 'aiworks 侧栏 日志 索引' },
  { title: '触觉反馈', group: 'account-appearance', domain: 'interface', keywords: '振动 轻振 haptics 手机' },

  // 知识库数据
  { title: '本地服务端口', group: 'data-location', domain: 'data', keywords: 'port 端口 18180' },
  { title: '整库备份', group: 'data-backup', domain: 'data', keywords: '导出 下载 zip 备份' },
  { title: '从备份恢复', group: 'data-backup', domain: 'data', keywords: '恢复 还原 导入 zip' },
  { title: '清空操作日志与关系库', group: 'data-danger', domain: 'data', keywords: '日志 关系库 AIWorks 清空' },
  { title: '一键清除知识数据', group: 'data-danger', domain: 'data', keywords: '清库 删除全部 危险' },

  // 外设接入
  { title: '本机离线识别（SenseVoice）', group: 'peripheral-speech', domain: 'peripheral', keywords: '离线 模型 语音 sensevoice' },
  { title: '专用语音识别模型（ASR）', group: 'peripheral-speech', domain: 'peripheral', keywords: 'asr whisper qwen 语音 接口 key' },
  { title: '麦克风', group: 'peripheral-speech', domain: 'peripheral', keywords: '录音 音频输入 mic' },
  { title: '办公本类型', group: 'peripheral-doxent', domain: 'peripheral', keywords: '讯飞 doxent 绑定' },
  { title: '飞书应用凭据', group: 'peripheral-feishu', domain: 'peripheral', keywords: 'feishu app id secret 授权' },

  // 本机应用
  { title: '开机自启', group: 'panel-app', domain: 'app', keywords: '启动 托盘 登录 windows' },
  { title: '桌面快捷方式', group: 'panel-app', domain: 'app', keywords: '快捷方式 图标 重建' },
];

/** 搜索结果：附带面包屑与分组标签，供界面直接渲染 */
export interface SettingsSearchHit extends SettingsSearchEntry {
  /** 面包屑：大类 · 分组 */
  path: string;
  /** 是否分组本身（分组命中排在行命中之后） */
  isGroup: boolean;
}

/**
 * 把「分组」与「行级设置项」合并成搜索索引。
 * 分组条目来自 settingsDomains（永远与导航一致），行级条目来自上面的登记表。
 */
export function buildSettingsSearchIndex(domains: readonly SettingsDomain[]): SettingsSearchHit[] {
  const hits: SettingsSearchHit[] = [];
  for (const domain of domains) {
    for (const group of domain.groups) {
      hits.push({
        title: group.label,
        group: group.id,
        domain: domain.id,
        keywords: SETTINGS_GROUP_KEYWORDS[group.id] || '',
        path: domain.label + ' · ' + group.label,
        isGroup: true,
      });
    }
  }
  const groups = new Map(
    domains.flatMap((domain) => domain.groups.map((group) => [group.id, { domain, group }] as const)),
  );
  /* 行条目与分组同名时（例如「同步群组」既是分组又是行）只保留分组条目：
     搜索结果里不该出现两条一模一样的标题，跳转落点也完全相同。 */
  const seen = new Set(hits.map((hit) => hit.domain + '|' + hit.title));
  for (const entry of SETTINGS_ROW_ENTRIES) {
    const hit = groups.get(entry.group);
    if (!hit) continue; // 运行端看不见的分组（能力位过滤后）不参与搜索
    const key = entry.domain + '|' + entry.title;
    if (seen.has(key)) continue;
    seen.add(key);
    hits.push({ ...entry, path: hit.domain.label + ' · ' + hit.group.label, isGroup: false });
  }
  return hits;
}

/**
 * 检索：子串匹配标题 / 别名 / 面包屑；标题命中排前面，分组条目排在行条目后面。
 * 空查询返回空数组（调用方自己决定展示「常用入口」）。
 */
export function searchSettings(query: string, index: SettingsSearchHit[]): SettingsSearchHit[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  return index
    .map((hit) => {
      const title = hit.title.toLowerCase();
      const haystack = (hit.title + ' ' + (hit.keywords || '') + ' ' + hit.path).toLowerCase();
      if (!haystack.includes(q)) return null;
      const titleScore = title.includes(q) ? 0 : 1;
      const groupScore = hit.isGroup ? 1 : 0;
      return { hit, score: titleScore * 2 + groupScore };
    })
    .filter((item): item is { hit: SettingsSearchHit; score: number } => item !== null)
    .sort((a, b) => a.score - b.score || a.hit.title.length - b.hit.title.length)
    .map((item) => item.hit)
    .slice(0, 24);
}
