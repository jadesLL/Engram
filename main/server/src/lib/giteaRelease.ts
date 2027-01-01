/**
 * 远端仓库（Gitea 兼容）Releases API 客户端：查最新 Release（版本检测 + 桌面端 exe 附件来源）。
 * 公开仓库无需凭据；私有仓库支持两种凭据：访问令牌 或 用户名密码（Basic Auth）。
 */

export interface ReleaseAsset {
  name: string;
  url: string;
  size: number;
}

export interface LatestRelease {
  tag: string;
  version: string | null;
  notes: string;
  assets: ReleaseAsset[];
}

/** 远端仓库访问凭据：token（访问令牌）或 password（用户名密码）二选一 */
export interface RepoAuth {
  type: 'token' | 'password';
  token?: string;
  username?: string;
  password?: string;
}

/** 按凭据方式生成 Authorization 头；无凭据返回空（匿名访问公开仓库） */
export function repoAuthHeaders(auth?: RepoAuth): Record<string, string> {
  if (!auth) return {};
  if (auth.type === 'password' && auth.username && auth.password) {
    return { Authorization: `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString('base64')}` };
  }
  if (auth.token) return { Authorization: `token ${auth.token}` };
  return {};
}

function normalizeVersion(tag: string): string | null {
  const m = tag.match(/v?(\d+(\.\d+)*)/i);
  return m ? m[1] : null;
}

/** Release 列表条目：版本选择器用（版本号 + 发布日期 + 说明摘要） */
export interface RepoReleaseListItem {
  tag: string;
  version: string | null;
  /** 去掉 v 前缀后的镜像 tag（release.yml 推的是 $IMAGE:<version>） */
  imageTag: string;
  name: string;
  publishedAt: string;
  notes: string;
  prerelease: boolean;
  draft: boolean;
}

/** Release 列表 API 地址（版本选择器用；按发布时间倒序由仓库返回） */
export function releasesUrl(giteaUrl: string, repo: string, limit = 40): string {
  return `${giteaUrl.replace(/\/+$/, '')}/api/v1/repos/${repo}/releases?limit=${Math.max(1, Math.min(100, limit))}`;
}

/** 解析 Releases 列表响应；404 返回空数组，其它错误抛出可读原因 */
export function parseReleasesResponse(status: number, body: string): RepoReleaseListItem[] {
  if (status === 404) return [];
  if (status < 200 || status >= 300) {
    let detail = '';
    try {
      detail = (JSON.parse(body) as { message?: string }).message || '';
    } catch {
      /* body 非 JSON */
    }
    throw new Error(`仓库 API ${status}${detail ? `: ${detail}` : ''}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    throw new Error('仓库 Releases 响应不是合法 JSON');
  }
  const rows = Array.isArray(data) ? data : [];
  return rows
    .map((row: any): RepoReleaseListItem => {
      const tag = String(row?.tag_name || '').trim();
      const version = tag ? normalizeVersion(tag) : null;
      return {
        tag,
        version,
        imageTag: version || '',
        name: String(row?.name || '').trim(),
        publishedAt: String(row?.published_at || row?.created_at || ''),
        notes: typeof row?.body === 'string' ? row.body.slice(0, 16_000) : '',
        prerelease: Boolean(row?.prerelease),
        draft: Boolean(row?.draft),
      };
    })
    .filter((row) => row.tag && row.version)
    .sort((a, b) => compareSemverDesc(a.version || '', b.version || ''));
}

/** 版本号倒序比较（1.10.0 > 1.9.0）；相同版本再按发布时间倒序 */
export function compareSemverDesc(a: string, b: string): number {
  const parse = (v: string) => v.replace(/^v/i, '').split('.').map((seg) => {
    const m = seg.match(/\d+/);
    return m ? Number(m[0]) : 0;
  });
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const d = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** 最新 Release 的 API 地址（直连与宿主机网络探针共用） */
export function latestReleaseUrl(giteaUrl: string, repo: string): string {
  return `${giteaUrl.replace(/\/+$/, '')}/api/v1/repos/${repo}/releases/latest`;
}

/** 远端分支「最新源码」信息（main 通道检查更新用） */
export interface BranchHead {
  branch: string;
  commit: string;
}

/** 分支 HEAD 的 API 地址（直连与宿主机网络探针共用） */
export function branchHeadUrl(giteaUrl: string, repo: string, branch: string): string {
  return `${giteaUrl.replace(/\/+$/, '')}/api/v1/repos/${repo}/branches/${encodeURIComponent(branch)}`;
}

/** 解析分支 API 响应；404（无该分支或无权限）返回 null */
export function parseBranchHeadResponse(status: number, body: string, branch = 'main'): BranchHead | null {
  if (status === 404) return null;
  if (status < 200 || status >= 300) {
    let detail = '';
    try {
      detail = (JSON.parse(body) as { message?: string }).message || '';
    } catch {
      /* body 非 JSON */
    }
    throw new Error(`仓库 API ${status}${detail ? `: ${detail}` : ''}`);
  }
  const data = JSON.parse(body) as { name?: string; commit?: { id?: string } };
  const commit = typeof data?.commit?.id === 'string' ? data.commit.id.trim() : '';
  if (!/^[0-9a-f]{40}$/i.test(commit)) throw new Error('仓库分支响应缺少合法的 commit.id');
  return { branch: data.name || branch, commit };
}

/** 解析 Releases API 响应；404（尚无 Release 或无权限）返回 null */
export function parseLatestReleaseResponse(status: number, body: string): LatestRelease | null {
  if (status === 404) return null;
  if (status < 200 || status >= 300) {
    let detail = '';
    try {
      detail = (JSON.parse(body) as { message?: string }).message || '';
    } catch {
      /* body 非 JSON */
    }
    throw new Error(`仓库 API ${status}${detail ? `: ${detail}` : ''}`);
  }
  const data = JSON.parse(body) as {
    tag_name?: string;
    body?: string;
    assets?: Array<{ name?: string; browser_download_url?: string; size?: number }>;
  };
  const tag = data.tag_name || '';
  return {
    tag,
    version: normalizeVersion(tag),
    notes: typeof data.body === 'string' ? data.body.slice(0, 12_000) : '',
    assets: (data.assets || [])
      .filter((a) => a.browser_download_url)
      .map((a) => ({ name: a.name || '', url: a.browser_download_url!, size: a.size || 0 })),
  };
}

/** 拉最新 Release（容器内直连）；404（尚无 Release 或无权限）返回 null */
export async function fetchLatestRelease(
  giteaUrl: string,
  repo: string,
  auth?: RepoAuth,
): Promise<LatestRelease | null> {
  const res = await fetch(latestReleaseUrl(giteaUrl, repo), {
    headers: repoAuthHeaders(auth),
    signal: AbortSignal.timeout(20_000),
    redirect: 'follow',
  });
  return parseLatestReleaseResponse(res.status, await res.text());
}
