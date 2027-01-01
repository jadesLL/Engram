import os from 'node:os';
import { FastifyInstance } from 'fastify';
import { requireAuth } from './auth.js';
import { requireSyncAccess } from './sync.js';
import { sse } from '../lib/sse.js';
import { currentVersion, compareVersions, codeIdentity } from '../lib/version.js';
import {
  docker,
  dockerSocketAvailable,
  type DockerPullEvent,
} from '../lib/dockerSocket.js';
import { isDesktopMode } from '../lib/runtimeMode.js';
import { DATA_DIR } from '../config.js';
import {
  readUpdateEnv,
  writeUpdateEnv,
  deriveDefaultImageRef,
  deriveDefaultImageTag,
  type UpdateEnv,
} from '../lib/updateConfig.js';
import {
  branchHeadUrl,
  latestReleaseUrl,
  parseBranchHeadResponse,
  parseLatestReleaseResponse,
  parseReleasesResponse,
  releasesUrl,
  repoAuthHeaders,
  type LatestRelease,
  type RepoAuth,
} from '../lib/giteaRelease.js';
import { fetchRemoteDigest } from '../lib/registryApi.js';
import { describeError } from '../lib/describeError.js';
import {
  buildCreateBody,
  buildSwitcherCreateBody,
  OLD_CONTAINER_NAME,
  resolveDataMount,
  SWITCHER_CONTAINER_NAME,
} from '../lib/updateSwitcher.js';
import {
  beginUpdateJob,
  finishUpdateJob,
  getActiveUpdateJob,
  getPublicUpdateStatus,
  isUpdateInProgress,
  patchUpdateJob,
  readSwitcherResultFile,
} from '../lib/updateState.js';
import { createPullProgressTracker } from '../lib/updateProgress.js';

/** 当前容器 ID：Docker 默认 hostname 即短容器 ID */
function selfContainerId(): string {
  return os.hostname();
}

/**
 * 解析生效的更新目标：镜像源 + 跟踪 tag（更新通道）。
 * 都从当前容器镜像推导——地址取自镜像名，tag 继承认滚动 tag
 * （容器跑在 :main 上就继续跟 main，在 :latest 或钉版本号上则回退 latest）。
 * UPDATE_IMAGE_TAG 可显式覆盖 tag（更新通道）；镜像地址不提供配置项，
 * 因为镜像从哪来由部署时的 docker pull/compose 决定，这里只是读回来。
 * overrideTag 用于「选择某个具体版本安装」：一次性覆盖本次目标 tag，不改保存的通道。
 */
function resolveUpdateTarget(
  cfg: UpdateEnv,
  currentImage: string,
  overrideTag?: string,
): { imageRef: string; tag: string } {
  return {
    imageRef: deriveDefaultImageRef(currentImage) || '',
    tag: overrideTag || cfg.imageTag || deriveDefaultImageTag(currentImage),
  };
}

/** 目标 tag → 可展示的目标版本号：版本号形式（1.5.28 / v1.5.28）才返回，latest/main 返回空 */
function targetVersionOf(tag: string): string | undefined {
  const normalized = String(tag || '').trim().replace(/^v(?=\d)/i, '');
  return /^\d+(?:\.\d+)*$/.test(normalized) ? normalized : undefined;
}

/** 允许的镜像 tag 字符（与 PUT /api/update/config 校验一致） */
function isValidImageTag(tag: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(tag);
}

/**
 * 拉取仓库 API（Release 与分支共用）：
 * 先容器内直连；失败（容器网络受限，如 IPv6-only 域名）时 Docker 环境改借宿主机
 * 网络的探针容器代查（与镜像 pull 同理），普通环境保持直连不变。
 */
async function fetchRepoApi(
  url: string,
  auth: RepoAuth,
  desktop: boolean,
  sock: boolean,
): Promise<{ status: number; body: string }> {
  const headers = repoAuthHeaders(auth);
  try {
    const res = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(20_000),
      redirect: 'follow',
    });
    return { status: res.status, body: await res.text() };
  } catch (directError) {
    if (desktop || !sock) throw directError;
    const inspect = await docker.inspectContainer(selfContainerId());
    const probeImage = inspect?.Config.Image || '';
    if (!probeImage) throw directError;
    try {
      return await docker.fetchViaHostNetwork({
        image: probeImage,
        url,
        authorization: headers.Authorization,
      });
    } catch (probeError) {
      throw new Error(`${describeError(directError)}；宿主机网络代查也失败: ${describeError(probeError)}`);
    }
  }
}

/**
 * 读取远端 main 分支 HEAD 提交号（短），用于 main 源码通道的「有没有新源码」展示。
 * 分支不存在返回空串；网络/接口错误向上抛，由调用方汇总为检查结果的 warning。
 */
export async function fetchMainBranchCommit(
  giteaUrl: string,
  repo: string,
  auth: RepoAuth,
  desktop: boolean,
  sock: boolean,
): Promise<string> {
  const res = await fetchRepoApi(branchHeadUrl(giteaUrl, repo, 'main'), auth, desktop, sock);
  const head = parseBranchHeadResponse(res.status, res.body, 'main');
  return head ? head.commit.slice(0, 7) : '';
}

/** 更新说明摘要：取前几行去掉 markdown 标记，给版本列表一行式预览 */
function previewNotes(notes: string): string {
  return String(notes || '')
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.replace(/^\s*#+\s*/, '').replace(/^\s*[-*]\s*/, '').trim())
    .filter(Boolean)
    .slice(0, 4)
    .join(' · ')
    .slice(0, 300);
}

/**
 * 应用内更新路由：
 *  - GET  /api/update/state          环境能力 + 当前版本 + 配置概览（不含令牌）
 *  - GET  /api/update/status         更新进度/结果/上次成功时间（公开，拦截页轮询用）
 *  - GET  /api/update/versions       可用版本列表（版本选择器）
 *  - GET  /api/update/config         更新源配置（含令牌明文，设置页所见即所得）
 *  - PUT  /api/update/config         保存更新源配置（写入 DATA_DIR/.env，空串即清除）
 *  - POST /api/update/check          检查新版本（Gitea latest + Registry digest 对比）
 *  - POST /api/update/apply          拉镜像并切换容器（SSE 进度流；body.tag 可指定安装某个版本）
 *
 * 鉴权分两档：state/check/apply/versions 是更新执行面，owner 与同步成员令牌（lsync_）均可——
 * 绑定了多端同步的本地桌面端经 routes/syncHubUpdate.ts 转发即可远程更新本中枢；
 * config 含更新源凭据明文读写，仅 owner。
 */
export async function updateRoutes(app: FastifyInstance) {
  app.get('/api/update/state', { preHandler: requireSyncAccess }, async () => {
    const cfg = readUpdateEnv();
    const sock = dockerSocketAvailable();
    const desktop = isDesktopMode();
    let supported = false;
    let reason = '';
    if (desktop) {
      reason = 'desktop';
    } else if (!sock) {
      reason = 'no-sock';
    } else {
      supported = true;
    }
    let containerName = '';
    let currentImage = '';
    if (supported) {
      const inspect = await docker.inspectContainer(selfContainerId());
      containerName = inspect?.Name.replace(/^\//, '') || '';
      currentImage = inspect?.Config.Image || '';
    }
    // 提交身份：版本号只在发版时变，提交号才是「更新有没有落地」的依据
    const identity = codeIdentity();
    const target = resolveUpdateTarget(cfg, currentImage);
    const updateStatus = getPublicUpdateStatus();
    return {
      supported,
      reason,
      desktop,
      currentVersion: currentVersion(),
      commit: identity.commit,
      commitSource: identity.source,
      imageTag: target.tag,
      imageTagConfigured: Boolean(cfg.imageTag),
      giteaConfigured: Boolean(cfg.giteaUrl && cfg.giteaRepo),
      busy: updateStatus.busy,
      containerName,
      currentImage,
      current: updateStatus.current,
      lastSuccess: updateStatus.lastSuccess,
      lastResult: updateStatus.lastResult,
    };
  });

  /**
   * 公开的更新状态口（无鉴权：更新期间拦截页/遮罩页需要在未登录时也能轮询进度）。
   * 只返回阶段、进度、目标版本、时间与结果，不含任何凭据。
   */
  app.get('/api/update/status', async (_req, reply) => {
    reply.header('cache-control', 'no-store');
    const status = getPublicUpdateStatus();
    const identity = codeIdentity();
    const desktop = isDesktopMode();
    const sock = dockerSocketAvailable();
    return {
      supported: !desktop && sock,
      desktop,
      identity: {
        currentVersion: currentVersion(),
        commit: identity.commit,
        commitSource: identity.source,
      },
      busy: status.busy,
      current: status.current,
      lastSuccess: status.lastSuccess,
      lastResult: status.lastResult,
    };
  });

  /**
   * 可用版本列表（来自远端仓库 Releases）：版本选择器用，替代「只有一串哈希码」。
   * 返回按版本号倒序的版本（含发布日期、是否当前/最新）；未配置仓库时给 configured=false。
   */
  app.get('/api/update/versions', { preHandler: requireSyncAccess }, async (_req, reply) => {
    const cfg = readUpdateEnv();
    const desktop = isDesktopMode();
    const sock = dockerSocketAvailable();
    const identity = codeIdentity();
    const current = currentVersion();
    let currentImage = '';
    let currentTag = cfg.imageTag || '';
    if (!desktop && sock) {
      try {
        const inspect = await docker.inspectContainer(selfContainerId());
        currentImage = inspect?.Config.Image || '';
        currentTag = resolveUpdateTarget(cfg, currentImage).tag;
      } catch {
        /* 取不到当前镜像不影响版本列表 */
      }
    }
    const base = {
      configured: Boolean(cfg.giteaUrl && cfg.giteaRepo),
      currentVersion: current,
      commit: identity.commit,
      imageTag: currentTag,
    };
    if (!base.configured) {
      return reply.send({ ...base, versions: [], latestVersion: null });
    }
    const auth: RepoAuth = cfg.giteaAuthType === 'password'
      ? { type: 'password', username: cfg.giteaUsername, password: cfg.giteaPassword }
      : { type: 'token', token: cfg.giteaToken };
    try {
      const res = await fetchRepoApi(releasesUrl(cfg.giteaUrl, cfg.giteaRepo), auth, desktop, sock);
      const list = parseReleasesResponse(res.status, res.body).filter((v) => !v.draft);
      const latest = list.find((v) => !v.prerelease) || list[0] || null;
      const latestVersion = latest?.version || null;
      const versions = list.map((v) => ({
        tag: v.tag,
        version: v.version,
        imageTag: v.imageTag,
        name: v.name,
        publishedAt: v.publishedAt,
        prerelease: v.prerelease,
        notesPreview: previewNotes(v.notes),
        isCurrent: Boolean(v.version && v.version === current),
        isLatest: Boolean(latestVersion && v.version === latestVersion),
      }));
      return reply.send({ ...base, latestVersion, versions });
    } catch (e) {
      return reply.code(502).send({ ...base, versions: [], latestVersion: null, error: describeError(e) });
    }
  });

  app.get('/api/update/config', { preHandler: requireAuth }, async () => {
    const cfg = readUpdateEnv();
    // 凭据明文回显：设置页所见即所得（接口在 owner 登录态之后才可访问）
    return {
      imageTag: cfg.imageTag,
      giteaUrl: cfg.giteaUrl,
      giteaRepo: cfg.giteaRepo,
      giteaAuthType: cfg.giteaAuthType,
      giteaToken: cfg.giteaToken,
      giteaUsername: cfg.giteaUsername,
      giteaPassword: cfg.giteaPassword,
    };
  });

  app.put('/api/update/config', { preHandler: requireAuth }, async (req, reply) => {
    const body = (req.body || {}) as {
      imageTag?: string;
      giteaUrl?: string;
      giteaRepo?: string;
      giteaAuthType?: string;
      giteaToken?: string;
      giteaUsername?: string;
      giteaPassword?: string;
    };
    const patch: Parameters<typeof writeUpdateEnv>[0] = {};
    // tag 只接受合法镜像 tag 字符（字母数字开头，字母数字._- 组成），空串即清除回默认通道
    if (body.imageTag !== undefined) {
      const tag = String(body.imageTag).trim().replace(/^:+/, '');
      if (tag && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(tag)) {
        return reply.code(400).send({ error: '不合法的镜像 tag（只允许字母数字与 . _ -，且字母数字开头）' });
      }
      patch.imageTag = tag;
    }
    if (body.giteaUrl !== undefined) patch.giteaUrl = String(body.giteaUrl).trim().replace(/\/+$/, '');
    if (body.giteaRepo !== undefined) patch.giteaRepo = String(body.giteaRepo).trim().replace(/^\/+|\/+$/g, '');
    if (body.giteaAuthType === 'token' || body.giteaAuthType === 'password') {
      patch.giteaAuthType = body.giteaAuthType;
    }
    if (body.giteaToken !== undefined) patch.giteaToken = String(body.giteaToken).trim();
    if (body.giteaUsername !== undefined) patch.giteaUsername = String(body.giteaUsername).trim();
    if (body.giteaPassword !== undefined) patch.giteaPassword = String(body.giteaPassword).trim();
    writeUpdateEnv(patch);
    return reply.send({ ok: true });
  });

  app.post('/api/update/check', { preHandler: requireSyncAccess }, async (_req, reply) => {
    const cfg = readUpdateEnv();
    const desktop = isDesktopMode();
    const sock = dockerSocketAvailable();
    const ver = currentVersion();
    const identity = codeIdentity();
    const result: {
      currentVersion: string;
      /** 当前运行的构建提交号（短）；版本号只在发版时变，源码通道看它 */
      commit: string;
      latestVersion: string | null;
      /** main 分支最新源码提交号（短）；仅源码通道且仓库可达时有值 */
      latestCommit: string;
      releaseTag: string;
      releaseNotes: string;
      hasUpdate: boolean;
      digestMatch: boolean | null;
      registryChecked: boolean;
      imageTag: string;
      exeAsset: { name: string; url: string; size: number } | null;
      error?: string;
    } = {
      currentVersion: ver,
      commit: identity.commit,
      latestVersion: null,
      latestCommit: '',
      releaseTag: '',
      releaseNotes: '',
      hasUpdate: false,
      digestMatch: null,
      registryChecked: false,
      imageTag: '',
      exeAsset: null,
    };

    // 先解析当前容器镜像与生效的更新通道：main 通道要额外查远端 main 源码提交号，
    // 这里查到的容器镜像也供下方 registry 检查复用，避免重复 inspect。
    let currentImage = '';
    if (!desktop && sock) {
      const inspect = await docker.inspectContainer(selfContainerId());
      currentImage = inspect?.Config.Image || '';
      result.imageTag = resolveUpdateTarget(cfg, currentImage).tag;
    }
    const sourceChannel = result.imageTag === 'main';

    const auth: RepoAuth = cfg.giteaAuthType === 'password'
      ? { type: 'password', username: cfg.giteaUsername, password: cfg.giteaPassword }
      : { type: 'token', token: cfg.giteaToken };

    // 1) 远端仓库 Releases：最新版本号（Docker 版与桌面版共用信号源）
    let giteaError = '';
    if (cfg.giteaUrl && cfg.giteaRepo) {
      try {
        const res = await fetchRepoApi(latestReleaseUrl(cfg.giteaUrl, cfg.giteaRepo), auth, desktop, sock);
        const release: LatestRelease | null = parseLatestReleaseResponse(res.status, res.body);
        if (release) {
          result.releaseTag = release.tag;
          result.latestVersion = release.version;
          result.releaseNotes = release.notes;
          result.exeAsset = release.assets.find((a) => a.name.endsWith('.exe')) || null;
          // main 通道跟踪的是主分支滚动镜像，Release 版本号通常与当前版本相同；
          // 版本号不能作为「有没有新源码」的判据（交给镜像 digest 与源码提交号）。
          if (!sourceChannel && release.version) {
            result.hasUpdate = compareVersions(ver, release.version) < 0;
          }
        } else {
          giteaError = '远端仓库上尚无 Release';
        }
      } catch (e) {
        giteaError = describeError(e);
      }
    }

    // 1b) main（源码）通道：读取远端 main 分支 HEAD 提交号。
    //     版本号在 main 通道不会变，必须告诉用户具体的源码版本（当前构建 → 远端最新）。
    let sourceError = '';
    if (sourceChannel && cfg.giteaUrl && cfg.giteaRepo) {
      try {
        result.latestCommit = await fetchMainBranchCommit(cfg.giteaUrl, cfg.giteaRepo, auth, desktop, sock);
        if (!result.latestCommit) sourceError = '远端仓库上未找到 main 分支';
      } catch (e) {
        sourceError = `远端 main 源码版本: ${describeError(e)}`;
      }
    }

    // 2) Registry digest 对比（仅 Docker；Gitea 缺失/失败时的兜底信号）
    //    优先由宿主机 daemon 代查（/distribution API）：与镜像 pull 同一条网络路径，
    //    容器自身无 IPv6/出站受限时依然可用；daemon 不可用时回退容器内匿名直连。
    //    凭据不经过应用：daemon 用宿主机 docker login 的登录态。
    let registryError = '';
    if (!desktop && sock) {
      const { imageRef, tag } = resolveUpdateTarget(cfg, currentImage);
      result.imageTag = tag;
      if (imageRef) {
        try {
          const local = await docker.inspectImage(`${imageRef}:${tag}`);
          let remote: string | null = null;
          try {
            remote = await docker.inspectRemoteImage(`${imageRef}:${tag}`);
          } catch (e) {
            // daemon 代查失败（端点不存在/daemon 联网受限）：回退容器内匿名直连 registry API
            try {
              remote = await fetchRemoteDigest(
                imageRef.split('/')[0],
                imageRef.split('/').slice(1).join('/'),
                { username: '', token: '' },
                tag,
              );
            } catch (e2) {
              throw new Error(`${describeError(e)}；容器直连回退也失败: ${describeError(e2)}`);
            }
          }
          if (remote) {
            result.registryChecked = true;
            const localDigests = local?.RepoDigests || [];
            const match = localDigests.some((d) => d.endsWith(remote));
            result.digestMatch = match;
            if (!match) result.hasUpdate = true;
          } else if (local) {
            // 远端 404：该 tag 尚未推送过（或无权限），不能判定
          }
        } catch (e) {
          registryError = describeError(e);
        }
      }
    }

    const errors: string[] = [];
    if (giteaError) errors.push(`远端仓库: ${giteaError}`);
    if (sourceError) errors.push(sourceError);
    if (registryError) errors.push(`Registry: ${registryError}`);
    if (errors.length && !result.latestVersion && result.digestMatch === null) {
      return reply.code(502).send({ ...result, error: errors.join('；') });
    }
    return reply.send({ ...result, warning: errors.length ? errors.join('；') : undefined });
  });

  app.post('/api/update/apply', { preHandler: requireSyncAccess }, async (req, reply) => {
    if (isDesktopMode()) return reply.code(400).send({ error: '桌面端模式不支持容器自更新，请在设置中下载安装包' });
    if (!dockerSocketAvailable()) {
      return reply.code(400).send({ error: '未挂载 Docker socket，无法自更新（需在 compose 中挂载 /var/run/docker.sock）' });
    }
    const body = (req.body || {}) as { tag?: string };
    const requestedTag = String(body.tag ?? '').trim().replace(/^:+/, '');
    if (requestedTag && !isValidImageTag(requestedTag)) {
      return reply.code(400).send({ error: '不合法的版本或镜像 tag（只允许字母数字与 . _ -，且字母数字开头）' });
    }
    if (isUpdateInProgress()) return reply.code(409).send({ error: '已有更新正在进行' });

    // 同步占锁：beginUpdateJob 在第一次 await 之前执行，两个并发请求只有一个能进来
    const job = beginUpdateJob({
      fromVersion: currentVersion(),
      fromCommit: codeIdentity().commit,
      targetTag: requestedTag || 'pending',
      targetVersion: requestedTag ? targetVersionOf(requestedTag) : undefined,
    });

    const stream = sse(reply);
    const send = (event: string, data: unknown) => {
      try {
        stream.send(event, data);
      } catch {
        /* 客户端已断开，更新流程继续 */
      }
    };
    let lastStep = '';
    let lastLog = '';
    const report = (phase: Parameters<typeof patchUpdateJob>[0]['phase'], percent: number | null, step: string, logLine?: string) => {
      patchUpdateJob({ phase, percent, step, ...(logLine ? { log: logLine } : {}) });
      if (logLine && logLine !== lastLog) {
        lastLog = logLine;
        send('progress', { text: logLine });
      } else if (step !== lastStep) {
        lastStep = step;
        send('progress', { text: step });
      }
    };

    // 更新流程脱离请求生命周期执行：响应在「容器即将重启」处结束，后续由 switcher 容器接管
    void (async () => {
      let handedOff = false;
      try {
        const cfg = readUpdateEnv();
        const oldId = selfContainerId();
        const inspect = await docker.inspectContainer(oldId);
        if (!inspect) throw new Error(`无法定位当前容器 (${oldId})`);

        const { imageRef, tag } = resolveUpdateTarget(cfg, inspect.Config.Image || '', requestedTag);
        if (!imageRef) throw new Error('无法从当前容器镜像推导更新地址（镜像名不含仓库前缀，如本地构建的 engram:1.2.6）');
        const targetRef = `${imageRef}:${tag}`;
        const targetVersion = targetVersionOf(tag);
        patchUpdateJob({ targetTag: tag, targetRef, targetVersion });

        report('preparing', 5, '已确认目标版本，准备更新…', `当前容器: ${inspect.Name.replace(/^\//, '')} (${oldId.slice(0, 12)})`);
        report('preparing', 8, '已确认目标版本，准备更新…', `目标镜像: ${targetRef}（通道: ${tag}）`);

        // 1) 拉取镜像（容忍失败：本地已有同名镜像时继续，支持离线/内网重放场景）。
        //    凭据不经过应用：daemon 用宿主机 docker login 的登录态拉取私有 Registry。
        let pulled = true;
        let targetImageId = '';
        try {
          report('pulling', 10, '开始拉取镜像…');
          const tracker = createPullProgressTracker({ start: 10, end: 60 });
          let lastPercent = -1;
          await docker.pullImage(imageRef, tag, undefined, (ev: DockerPullEvent) => {
            if (ev.error) throw new Error(ev.errorDetail?.message || ev.error);
            const snap = tracker.onEvent(ev);
            if (!snap) return;
            // 百分比有推进或关键日志才落盘/推 SSE，避免每个层事件刷屏
            if (snap.log || snap.percent !== lastPercent) {
              lastPercent = snap.percent;
              report('pulling', snap.percent, snap.step, snap.log);
            }
          });
          report('pulling', 60, '镜像拉取完成');
        } catch (e) {
          pulled = false;
          const msg = describeError(e);
          const local = await docker.inspectImage(targetRef);
          if (local) {
            report('pulling', 60, '镜像拉取失败，使用本地已有镜像继续', `拉取失败（${msg}），检测到本地已有 ${targetRef}，继续用它更新`);
          } else {
            throw new Error(`拉取镜像失败且本地无镜像: ${msg}`);
          }
        }
        // 目标镜像 ID：新容器启动后据此确认「自己是不是新版本」（require 新镜像已存在）
        try {
          const localTarget = await docker.inspectImage(targetRef);
          targetImageId = String(localTarget?.Id || '');
          if (targetImageId) patchUpdateJob({ targetImageId });
        } catch {
          /* 拿不到镜像 ID 时仍可依赖 switcher 结果文件结算 */
        }

        // 2) 清理可能残留的上次更新现场（同名的旧容器/switcher）。
        //    排除自身：上次更新若在改名后进程被杀，当前活服务就以 engram-old 运行，
        //    此时按名字强删等于自杀（挂载数据卷的服务直接下线）。
        report('creating', 64, '正在准备新容器…');
        try {
          const stale = await docker.inspectContainer(OLD_CONTAINER_NAME);
          if (stale && stale.Id !== oldId) await docker.removeContainer(stale.Id, true);
        } catch {
          /* 无残留 */
        }
        try {
          const staleSwitcher = await docker.inspectContainer(SWITCHER_CONTAINER_NAME);
          if (staleSwitcher) await docker.removeContainer(staleSwitcher.Id, true);
        } catch {
          /* 无残留 */
        }

        // 3) 旧容器重命名腾出名字，按原配置 + 新镜像创建新容器（保留原容器名）
        const originalName = inspect.Name.replace(/^\//, '');
        const newBody = buildCreateBody(inspect, targetRef);
        // 回滚状态：改名后的任一步骤失败（建新容器/起 switcher），局部 catch 据此恢复现场，
        // 避免活服务长期顶着 engram-old 名字运行（会被下次重试的残留清理误删）
        let renamedOld = false;
        let createdId: string | null = null;
        if (originalName !== OLD_CONTAINER_NAME) {
          await docker.renameContainer(oldId, OLD_CONTAINER_NAME);
          renamedOld = true;
          report('creating', 68, '正在创建新容器…', `已重命名旧容器为 ${OLD_CONTAINER_NAME}`);
        }
        let created;
        try {
          created = await docker.createContainer(newBody, originalName);
          createdId = created.Id;
        } catch (e) {
          // 创建失败立即回滚重命名，保持现状
          if (renamedOld) await docker.renameContainer(oldId, originalName).catch(() => {});
          throw e;
        }
        if (!targetImageId) {
          try {
            const createdInspect = await docker.inspectContainer(created.Id);
            targetImageId = String(createdInspect?.Image || '');
            if (targetImageId) patchUpdateJob({ targetImageId });
          } catch {
            /* ignore */
          }
        }
        report('creating', 72, '新容器已创建', `已创建新容器 (${created.Id.slice(0, 12)})`);

        // 4) 启动 switcher 临时容器接管切换（本进程即将被停止）。
        //    Image 用 targetRef：新容器刚用它 create 成功，存在性已验证；
        //    若用旧镜像 ImageID，旧镜像在本流程中途被清理（如同名 tag 被 rebuild 顶掉变 dangling 后回收）会导致 switcher 起不来。
        //    同时把数据目录挂进 switcher：它完成后写 update-result.json，新/旧容器启动时据此结算成功/失败。
        const switcherBody = buildSwitcherCreateBody(targetRef, oldId, created.Id, originalName, {
          jobId: job.jobId,
          dataDir: DATA_DIR,
          dataMount: resolveDataMount(inspect, DATA_DIR),
        });
        try {
          const s = await docker.createContainer(switcherBody);
          try {
            await docker.startContainer(s.Id);
          } catch (e) {
            await docker.removeContainer(s.Id, true).catch(() => {});
            throw e;
          }
        } catch (e) {
          // switcher 未起来：新容器占着原名，删掉它再把旧容器名字改回来，服务原样继续
          if (createdId) await docker.removeContainer(createdId, true).catch(() => {});
          if (renamedOld) await docker.renameContainer(oldId, originalName).catch(() => {});
          throw e;
        }
        report('switching', 80, '正在切换容器，服务即将重启…', '切换容器已启动，服务即将重启…');
        handedOff = true;

        // 兜底：正常路径下旧进程马上被 switcher 停止；若 switcher 停旧失败/回滚且旧进程仍在运行，
        // 轮询结果文件把失败结算掉，避免进程一直卡在「更新中」拦截态。
        const handoffTimer = setInterval(() => {
          const active = getActiveUpdateJob();
          if (!active || active.jobId !== job.jobId) {
            clearInterval(handoffTimer);
            return;
          }
          const res = readSwitcherResultFile(job.jobId);
          if (res && !res.ok) {
            clearInterval(handoffTimer);
            finishUpdateJob({
              ok: false,
              error: res.error || '更新切换失败，已恢复原版本',
              rolledBack: true,
              toVersion: currentVersion(),
              toCommit: codeIdentity().commit,
            });
          }
        }, 1500);
        handoffTimer.unref?.();
        const handoffTimeout = setTimeout(() => {
          clearInterval(handoffTimer);
          const active = getActiveUpdateJob();
          if (active && active.jobId === job.jobId) {
            finishUpdateJob({
              ok: false,
              error: '更新切换超时，已恢复原版本',
              rolledBack: true,
              toVersion: currentVersion(),
              toCommit: codeIdentity().commit,
            });
          }
        }, 5 * 60_000);
        handoffTimeout.unref?.();

        send('done', { message: '更新已交由切换容器执行，服务即将重启', pulled });
        try { stream.close(); } catch { /* ignore */ }
      } catch (e) {
        // 改名之后的失败已在 step 3/4 就地回滚（新容器删除 + 旧容器恢复原名）；
        // 走到这里的其余失败都发生在改名前，服务保持原样。
        const message = describeError(e);
        if (!handedOff) {
          finishUpdateJob({
            ok: false,
            error: message,
            toVersion: currentVersion(),
            toCommit: codeIdentity().commit,
          });
        }
        send('error', { error: message });
        try { stream.close(); } catch { /* ignore */ }
      }
    })();
  });
}
