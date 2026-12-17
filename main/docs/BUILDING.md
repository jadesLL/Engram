# 构建与部署指南（BUILDING）

本文是 Engram 从源码到安装包、再到部署运行的**完整构建手册**，面向两类读者：

- **其他用户**：拿到源码后想自己构建 Docker 镜像 / Windows 安装包，或把系统部署到自己的服务器；
- **AI Agent / 维护者**：需要快速执行「发新版本」「本地构建」「部署」等操作，本文提供可直接复制执行的命令清单（见 §7）。

CI 流水线的维护细节（Runner 搭建、Secrets、历史踩坑）见 [`GITEA-CI.md`](./GITEA-CI.md)；开发工作流（worktree / 验证 / 合并）见 [`../AGENTS.md`](../AGENTS.md) 与 [`../WORKTREES.md`](../WORKTREES.md)。

---

## 0. 全景：为什么「本地生成安装包」却「由 workflow 生成」

本项目的发布方式初看矛盾：**安装包是在开发者本机生成的，但触发和编排它的是 Gitea Actions workflow**。原因在 Runner 的部署方式——act_runner 以 **Windows 宿主机模式**注册，runner 进程就跑在开发者的 Windows 开发机上（不是 NAS 上的容器）。于是整条链路是：

```
 ① 推送标签              ② 派发任务               ③ 在本机构建                      ④ 产物推回 NAS
┌────────────┐ v* tag  ┌────────────────┐  job   ┌──────────────────────────┐  push  ┌────────────────┐
│ 开发者本机   │ ──────▶ │ Gitea（NAS）    │ ─────▶ │ act_runner（本机进程，     │ ─────▶ │ Gitea（NAS）    │
│ git push    │         │ .gitea/        │        │ Windows 宿主机模式）       │         │ Registry 镜像   │
│ gitea v1.1.7│         │ workflows/     │        │  └ Docker Desktop         │         │ :<版本> + :latest│
└────────────┘         │ release.yml 触发│        │    └ Linux 容器内构建：     │         │ + Release 页面  │
                       └────────────────┘        │      · 服务端 Docker 镜像  │         │ (正文=CHANGELOG)│
                       （发版补产：exe/APK        │      · wine 交叉打 exe*   │         └────────────────┘
                        必须勾选构建；tar.gz      │      · docker save tar.gz*│
                        按需；补挂对应 Release）  └──────────────────────────┘
                                                 * 不随 tag 自动构建：exe/APK 每次发版必产，tar.gz 按需
```

要点：

- **Gitea 与 Runner 分离**：Gitea（含镜像 Registry 和 Release 页面）在 NAS 上；构建执行发生在开发本机。runner 离线时 workflow 会排队等待。
- **Windows 宿主机 runner + Docker Desktop**：workflow 的 `runs-on: windows` 命中本机 runner，所有构建命令经本机 Docker Desktop 跑 **Linux 容器**——服务端镜像直接 `docker build`，Windows 安装包则在 `electronuserland/builder:wine` 容器里用 **wine 交叉编译**。
- **产物统一回推 NAS**：发版时镜像推到 Gitea 内置 Registry、Release 正文=CHANGELOG 段落；**exe/APK 每次发版必经 dispatch 构建并补挂 Release（三件套）**，tar.gz 按需，本地不留依赖残留。

### 三条构建路径总览

| 路径 | 适用场景 | 需要 Gitea？ | 详见 |
|---|---|---|---|
| **A. workflow 标准发版** | 正式版本发布，产物进 Registry + Release | 是（打 tag 触发） | §3 |
| **B. 本地 Docker 手动构建** | 其他用户从源码构建；CI 不可用时应急 | **否**，仅需本机 Docker | §4 |
| **C. Windows 宿主机直接打包** | 维护者在 Windows 上调试打包本身 | 否 | §5 |

路径 A 和路径 B 产出**完全相同**的产物——workflow 内部跑的就是路径 B 的那几条 docker 命令。其他用户没有这套 CI 环境时，直接照 §4 操作即可。

---

## 1. 产物一览

发版（`v*` 标签）触发后自动产出下面的镜像与 Release——tag 本身不含二进制附件：

| 产物 | 名称 / 地址 | 用途 |
|---|---|---|
| Docker 镜像 | `gitea.example.com/example/engram/engram:<版本>` 和 `:latest` | Docker 部署（push 到 Gitea 内置 Registry）；应用内一键更新的版本信号源 |
| Docker 滚动镜像 | `.../engram:main` | 每次 main 推送由 ci.yml 构建；发版前测试通道，合 main 即更新、无需发版本号（应用内「更新通道」选 `main`） |
| Gitea Release | `v<版本>`，正文=CHANGELOG 版本段落 | 版本记录与更新检测信号源 |

**每次发版必须补齐 exe/APK**（发版三件套 = Android 端 + Windows 桌面版 + Docker 镜像，2026-09-27 起，取代 2026-09-08 的「二进制不随发版」口径）：tag 不会自动构建二进制，推完标签后**立刻**经 CI dispatch（Actions → Release → Run workflow，输入本次标签 + 勾选 `binaries`）构建并自动补挂 Release，或走路径 B/C 本地构建；离线 tar.gz 等额外产物仍按需：

| 产物 | 名称 / 地址 | 用途 |
|---|---|---|
| Windows 安装包 | `Engram Setup <版本>.exe`（约 110 MB） | NSIS 安装器，装出 Electron 打包版桌面端（自用机器走源码模式，无需 exe） |
| Android 安装包 | `Engram <版本>.apk` | 安卓本地优先客户端（内置本地库、离线编辑与成员同步；无法源码自更新，是 Android 端唯一分发通道；未配置签名 secrets 时为未签名包） |
| Docker 镜像离线包 | `engram-<版本>.tar.gz`（`docker save`，约 160 MB） | 无 Registry 环境离线部署（`docker load`） |
| 校验值文件 | `sha256-<版本>.txt` | 本次所构建产物的 sha256 |

镜像地址是**三层路径**（`owner/repo/imagename`，归属 Engram 仓库）。历史上曾用两层路径（`example/engram`），NAS 实测拉取异常，**不要改回**。

版本号的**唯一权威来源是 `main/desktop/package.json` 的 `version` 字段**：发版 tag、镜像 tag、exe 文件名、镜像内 `/app/VERSION`（应用内自更新的比对依据）全部由它派生。

---

## 2. 发版前置门禁：版本号与 CHANGELOG

workflow 会在构建前自动校验以下内容，**任何一条不满足直接失败**，不会产出半成品：

1. **tag 与版本号一致**：`v<版本>` 标签必须等于 `main/desktop/package.json` 的 `version`（如 tag `v1.1.7` ↔ version `1.1.7`）。
2. **CHANGELOG 段落存在**：仓库根 `CHANGELOG.md` 必须有 `## v<版本>（YYYY-MM-DD）` 格式的段落（标题到下一个 `## ` 之前），记录距上次发布以来的全部新功能。该段落会被自动提取为 Gitea Release 正文。**安卓端要补齐自上一个 Android 版本以来累积的全部改动**（安卓端不能源码自更新、可能一次跨过多个版本，不能只写本版增量）。

版本号需在**三处同步 bump**（同一提交）：

| 文件 | 位置 | 作用 |
|---|---|---|
| `main/desktop/package.json` | `"version"` 字段 | 版本号权威来源（CI 硬校验） |
| `main/web/src/version.ts` | `APP_VERSION` | 软件内页面显示的版本号 |
| `main/docker-compose.yml` | `image: engram:<版本>` | 本地开发 compose 的镜像 tag |

> 版本号只在发版时变；**当前提交号**另有来源，不随发版节奏走（对齐 hermes-agent `build_info.py` 的 build-file 路线）：
> Docker 镜像由 release.yml 以 `--build-arg ENGRAM_GIT_SHA=<提交>` 烤入镜像内 `/app/GIT_SHA`（镜像里没有 `.git`）；
> 源码检出由 server 直接读 `.git`（不 spawn git）；桌面端源码模式由 Electron 主进程注入 `ENGRAM_GIT_SHA`。
> 设置页「应用版本」显示 `版本号 · 提交号 [· 提交日期]`，版本与更新页右上角与源码模式「检查更新」同样带提交号。

---

## 3. 路径 A：标准发版（Gitea Actions workflow）

### 3.1 触发方式

`.gitea/workflows/release.yml` 有两种触发：

| 触发 | 行为 |
|---|---|
| 推送 `v*` 标签（如 `v1.1.7`） | **发版第一步**：构建推送镜像（`:<版本>` + `:latest`）→ 创建 Gitea Release（正文=CHANGELOG 段落，tag 本身无二进制附件） |
| 网页手动触发（workflow_dispatch） | **发版第二步（必做）**：输入本次标签 + 勾选 binaries（Android APK + Windows exe）→ verify 门禁 → 构建所选产物 → 上传 Artifact（保留 7 天）并自动补挂到对应版本 Release；不推镜像。离线包 offline_image（tar.gz）仍按需 |

日常推送 main 分支只触发 `ci.yml` 做 verify（build + typecheck + test），**不构建镜像**——Registry 里的版本 tag 永远只对应发版产物。

**三端一致性门禁（2026-11-02 起，发版前必做）**：先跑 `bash main/scripts/platform-parity-check.sh --strict`，确认版本号三处一致、能力位/原生桥/内嵌 Web 构建链契约成立，且 `main/docs/MOBILE-SYNC-LEDGER.md` 中目标版本 ≤ 本次版本的手机待办已清零。契约与同步节奏见 [`PLATFORM-PARALLEL-DEV.md`](./PLATFORM-PARALLEL-DEV.md)。

### 3.2 操作步骤

```bash
# 1. bump 三处版本号 + 写 CHANGELOG 段落（同一提交）
git commit -am "chore: bump 版本号至 <版本>"
git push gitea main                 # ci.yml 只做 verify
# 2. 确认 Actions 里 ci.yml 通过
# 3. 打标签触发发版
git tag v<版本>
git push gitea v<版本>              # release.yml 启动
# 4. 到 Gitea 网页 Actions 页盯 release.yml 直到全绿
# 5. 校验产物：Release 页面出现 v<版本>，正文=CHANGELOG 段落；
#    镜像可 docker pull（:<版本> 与 :latest）
# 6. 补齐三件套（每次发版必做，不是按需）：
#    Actions → Release → Run workflow → 输入 v<版本>、勾选 binaries → 运行，
#    APK/exe 自动补挂 Release；下载归档到 releases/<版本>/（记录提交 ID、构建时间、sha256）
#    APK 必须来自本次发版提交、版本号与发版一致，发版说明要补齐自上次安卓更新以来的全部内容
#    离线包（offline_image）与 sha256 校验文件仍按需
```

**铁律**：bump 版本号的提交必须**立即推送** gitea——版本号是镜像 tag 和 Release 标签的来源，留在本地会导致远端镜像与版本号脱节。

### 3.3 workflow 内部做了什么（release.yml）

1. **检出代码**（dispatch 按输入标签检出）；
2. **提取版本号**：从 `main/desktop/package.json` sed 出 `version`；
3. **校验标签 = v<版本>**（tag 推送取 `GITHUB_REF_NAME`，dispatch 取输入标签）；dispatch 还校验至少勾选一项产物；
4. **提取 CHANGELOG 段落**：awk 截取 `## v<版本>` 到下一个 `## ` 的内容，缺失即失败；
5. **verify 门禁**：`docker build --target verify` 跑完整 build+typecheck+test，红即失败；
6. **构建并推送 Docker 镜像**（仅 tag 触发）：`docker build --label org.opencontainers.image.version=<版本> -t $IMAGE:<版本> -t $IMAGE:latest main`，login 后连推两个 tag；
7. **构建本地镜像**（仅 dispatch + 勾选 offline_image，不推送，供 `docker save`）；
8. **构建 Windows 安装包**（仅 dispatch + 勾选 binaries）：`cd main && docker build -f desktop/Dockerfile.ci -t engram-desktop-builder .`（wine 容器内跑 `scripts/build-desktop-ci.sh`，详见 §4.2），再 `docker create` + `docker cp` 把 `/work/desktop/dist/` 拷出来；
9. **构建 Android APK**（仅 dispatch + 勾选 binaries）：`docker build -f mobile/Dockerfile.ci -t engram-android-builder .`（Node + JDK 21 + Android SDK 容器内跑 `mobile/scripts/build-apk-ci.sh`，签名密钥经 secrets 注入），`docker cp` 拷出 APK（详见 [`ANDROID.md`](./ANDROID.md)）；
10. **整理产物**（dispatch）：按勾选收集 exe/APK/tar.gz → `sha256sum` 生成校验文件 → 上传 Artifact；
11. **发布**：tag 触发则用 gitea-release-action 创建 Release（正文 = CHANGELOG 段落 + 镜像地址说明，无附件）；dispatch 则把产物补挂到对应版本 Release（正文重传 CHANGELOG 段落，防被覆盖为空）。

> **发版是两步、缺一不算完成**：推 `v*` 标签只跑第 1–6 与 11 步（镜像 + Release）；第 8/9 步的 exe/APK 只能由 workflow_dispatch 触发，所以**推完标签必须紧接着 dispatch 勾选 `binaries`**，把这两件补挂到本次 Release。三件套齐了才是发版完成（2026-09-27 起）。

### 3.4 一次性环境前置（已配置，复现细节见 GITEA-CI.md）

- **Windows 宿主机 runner**：act_runner 注册到 Gitea，label `windows`，宿主机装好 Docker Desktop；
- **三个 Repository Secrets**：`REGISTRY_USERNAME` + `REGISTRY_TOKEN`（推镜像，token 需 **package 写权限**）、`RELEASE_TOKEN`（建 Release，repository 写权限）；
- **网络**：runner 需能访问 DaoCloud 镜像源（拉 `electronuserland/builder:wine` 基础镜像）和 npmmirror（npm 依赖、electron 二进制）。

私有化用户自建 Gitea + act_runner 复现这套 CI 的完整说明（含 Windows runner 的 MSYS 路径转换、Z 盘 bind mount 限制等坑）见 [`GITEA-CI.md`](./GITEA-CI.md)。

---

## 4. 路径 B：本地 Docker 手动构建（推荐其他用户使用）

**不需要 Gitea、不需要 CI 环境**，任何装了 Docker 的机器（Linux / macOS / Windows + Docker Desktop）都能构建出与发版完全相同的产物。脚本内部统一走 npmmirror / DaoCloud 国内源；若你的网络可直连 Docker Hub，基础镜像可自行换回官方名。

### 4.1 构建服务端 Docker 镜像

```bash
cd main
docker build -t engram:<版本> .
```

`main/Dockerfile` 是多阶段构建：`build`（装依赖 + 编译 server/web + 写入 `/app/VERSION`）→ `deps`（生产依赖 + better-sqlite3 原生编译）→ `test` / `verify`（跑测试，CI 用）→ 最终运行时镜像（`node:24-slim`，`CMD node dist/index.js`，暴露 8080，数据卷 `/data`）。

只想验证代码而不出镜像时，可以只构建 verify 阶段（typecheck + test 在 `docker build` 期间执行，失败即构建失败）：

```bash
docker build --target verify -t engram:verify .
docker run --rm engram:verify     # 打印 Engram verification passed 即全部通过
```

### 4.2 构建 Windows 安装包（wine 容器交叉打包）

```bash
cd main
docker build -f desktop/Dockerfile.ci -t engram-desktop-builder .
CID=$(docker create engram-desktop-builder)
mkdir -p ../desktop-dist
docker cp "$CID:/work/desktop/dist/." ../desktop-dist
docker rm "$CID"
ls -la ../desktop-dist     # → Engram Setup <版本>.exe + win-unpacked/
```

> Windows 上用 Git Bash 执行时，若 `docker cp` 的容器路径被转义成 `C:/Program Files/...`，在命令前加 `MSYS_NO_PATHCONV=1`。

容器内实际执行的是 `main/scripts/build-desktop-ci.sh`，全自动完成：

1. corepack 激活 pnpm@10.20.0，registry 设 npmmirror；
2. `pnpm install` → 编译 server（tsc）+ web（vite）→ `prepare-desktop.js` 把产物复制进 `desktop/`；
3. 给 `desktop/server` 按 **win32-x64** 交叉安装生产依赖（`--node-linker=hoisted` 保证原生模块是真实目录而非 symlink）；
4. `prebuild-install` 显式拉 better-sqlite3 的 **Electron win32-x64** 预编译，并做 **MZ 头断言**（必须是 Windows PE 二进制，防止被装成 Linux ELF 装进 exe 导致本地模式必崩）；
5. 删 `server/node_modules` 的 `.bin` 与悬空 symlink（避免 NSIS 的 7za 扫描报错）；
6. `npx electron-builder --win nsis --config.npmRebuild=false` 打 NSIS 安装包（`npmRebuild=false` 防止 EB 按当前 Linux 平台重编原生模块，覆盖第 4 步预放的 win32 二进制）。

### 4.3 产物验证（每次构建后必做）

```bash
# 1. 安装包存在且原生模块是 Windows PE 二进制（头两字节 = MZ）
ls "../desktop-dist/Engram Setup <版本>.exe"
head -c 2 "../desktop-dist/win-unpacked/resources/app.asar.unpacked/server/node_modules/better-sqlite3/build/Release/better_sqlite3.node"
# → 应输出 MZ

# 2. 在 Windows 上 fork 内嵌 server 起服务（exe 只能在 Windows 运行）
cd ../desktop-dist/win-unpacked
PORT=18080 ELECTRON_RUN_AS_NODE=1 "./Engram.exe" resources/app.asar/server/dist/index.js &
curl http://localhost:18080/health        # → 200
# 3. 确认 asar 里是本次版本号（返回计数 > 0 即命中）
grep -c "<版本>" resources/app.asar
```

三项全过才算构建通过；只看构建命令不报错不算验证。

---

## 5. 路径 C：Windows 宿主机直接打包（维护者场景）

在 Windows 上不经过 Docker、直接用本机 Node 环境打包（调试打包流程本身时用）：

```bash
cd main
pnpm build:desktop
```

该命令依次：构建 server → 构建 web → `prepare-desktop.js` 复制产物 → 装 server 生产依赖 → `electron-builder --win nsis` 产出安装包到 `desktop/dist/`。

**主要障碍是 Windows Defender**：实时扫描会锁定 `electron.exe` 导致 `EPERM rename` 失败。绕行方案是「手动两步法」——`Expand-Archive` 直接解压 electron zip 组装 win-unpacked → `desktop/scripts/pack-asar.js` 手动打 asar → `electron-builder --prepackaged` 出 NSIS 包，外加手动补 better-sqlite3 的 native 二进制等十余条细节。完整踩坑记录见仓库根 `AGENTS.md` 的「Windows 桌面端打包」章节。

**与路径 B 的取舍**：路径 C 需要 Windows 宿主环境 + 处理 Defender，步骤多坑多；路径 B 一条 docker 命令出同样的产物，**优先走路径 B**，除非你要调试的正是打包流程本身。

---

## 6. 部署

### 6.1 Docker 部署（四种方式）

**方式一：源码构建部署**（开发 / 内网无 Registry）

```bash
git clone https://github.com/jadesLL/Engram.git
cd Engram/main
docker compose up -d --build
```

**方式二：从 Registry 拉取**（生产，模板 `main/docker-compose.pull.yml`）

```bash
# Docker 镜像未公开发布（原私有 Registry 不对外）
docker compose -f docker-compose.pull.yml up -d     # 模板默认拉 :latest
```

**方式三：离线部署**（目标机无法访问 Registry）

```bash
# 在有网机器上（或直接用 Release 附件 engram-<版本>.tar.gz）
docker load < engram-<版本>.tar.gz
# 载入的镜像名是完整三层路径 :<版本>；compose 模板引用 :latest，二选一：
docker tag gitea.example.com/example/engram/engram:<版本> \
           gitea.example.com/example/engram/engram:latest
# 或者把 compose 里的 image 固定为 :<版本>
docker compose -f docker-compose.pull.yml up -d
```

**方式四：NAS 部署**（极空间 / 群晖 / 威联通等，模板 `main/docker-compose.nas.yml`）

与方式二同源，按 NAS 环境适配：宿主端口可调（默认 18080，避开 NAS 上常被占用的 8080）、镜像地址与数据目录使用 compose 变量、网络 MTU 默认 1500。**只需 `docker-compose.nas.yml` 一个文件**（不必克隆整个仓库），仅启动 Engram 单容器，无需 Office 服务或 JWT 配置。

> **`ENGRAM_IMAGE` 默认就是本仓库真实地址**（`gitea.example.com/example/engram/engram:latest`），照原样可直接启动。只有换 Registry 或改镜像路径时才需要覆盖：在项目「环境变量」里设 `ENGRAM_IMAGE=<三层路径>:latest`，或直接改 compose 字面值。

```bash
# 登录私有 Registry（地址同上，即 DOCKER_REGISTRY）并启动
docker login <你的Registry地址> -u <用户名> -p <package权限token>
docker compose -f docker-compose.nas.yml up -d
```

访问 `http://<NAS_IP>:18080`，首次进入在页面设置初始密码。

> **图形界面部署（极空间 / 群晖）**：把 `docker-compose.nas.yml` 内容粘贴到 NAS 的 Compose 项目里时，**界面不会加载同目录的 `.env` 文件**，需要在项目的「环境变量」设置里逐项填写，或直接改 compose 文件里的字面值。例如 `ENGRAM_IMAGE` 填真实镜像地址、`ENGRAM_DATA_DIR=/你的存储路径/engram/data`（不填则用项目目录下的 `./data`）。

需要覆盖默认值时（`.env` 仅对命令行 `docker compose` 生效）：

| 键 | 必填 | 说明 |
|---|---|---|
| `ENGRAM_IMAGE` | 否 | 镜像地址，三层路径 `registry/owner/repo/imagename:latest`。默认已是本仓库真实地址，可直接用；换 Registry 时覆盖 |
| `ENGRAM_HOST_PORT` | 否 | 宿主映射端口，默认 18080 |
| `ENGRAM_DATA_DIR` | 否 | 数据目录的宿主路径（`wiki.db` + `brain/` 全在此），默认 compose 同目录 `./data` |
| `DEFAULT_PASSWORD` | 否 | 首次启动预置的登录密码；留空则首次登录页面设置 |
| `SYNC_ROLE` | 否 | 无头部署的角色初值：`hub` = 首次启动即成为同步中枢（DDNS 只在中枢上运行）。只在本机还没有角色设置时生效，之后以界面选择为准 |
| `DDNS_TOKEN` | 否 | Cloudflare API Token（权限 Zone → DNS → Edit）。与 `DDNS_RECORD` 一起配好即首次启动自动维护解析，等价于设置页 多端同步 → DDNS 直连域名 里填表保存 |
| `DDNS_RECORD` | 否 | 要维护的记录（如 `home.xxx.com`）；服务端每 5 分钟探测本机公网地址，变化才写（不存在则创建，TTL 60、仅 DNS），并用公共解析器核验外网能否解析到本机 |
| `DDNS_TYPE` | 否 | `auto`（默认：A + AAAA 双栈一起维护，探不到哪一族就只维护另一族）/ `aaaa` / `a` |
| `DDNS_INTERVAL_MIN` | 否 | 同步间隔分钟数，默认 5 |
| `ENGRAM_NETWORK_MTU` | 否 | bridge MTU，默认 1500；NAS 跨公网链路 PMTU 异常时改 1400 |

**一条命令配好直连域名（可选，零点击）**：把「本机设为同步中枢 + 自动维护一条指向本机公网 IP 的域名」一次做完：

```dotenv
# .env（NAS 图形界面的 Compose 项目则在「环境变量」里逐项填）
DEFAULT_PASSWORD=<你的密码>
SYNC_ROLE=hub
DDNS_TOKEN=<Cloudflare API Token，Zone → DNS → Edit>
DDNS_RECORD=home.xxx.com
```

`docker compose -f docker-compose.nas.yml up -d` 之后容器启动即成为中枢并开始维护该域名（IP 变化才写，记录不存在自动创建）。
宿主端口需在路由器放行，成员设备把中枢地址填成 `http://home.xxx.com:<端口>`；想上 HTTPS 再加
`TLS_DOMAIN=home.xxx.com` + `TLS_DNS_API_TOKEN=<同一个 Token>`（内置 ACME 自动签证书，无需开 80 端口）。

**NAS 上的应用内一键更新**：模板已挂 `/var/run/docker.sock`，启动后在网页 设置 → 版本与更新 → 更新源配置 填一次即可（配置落在 `/data/.env`，容器重建不丢）：

| 配置项 | 值 |
|---|---|
| Gitea 服务地址 | `https://gitea.example.com` |
| Gitea 仓库 | `example/Engram` |
| Gitea 访问令牌 | 能读 Release 的 token |
| 更新通道 | `latest`（正式发版线）或 `main`（主分支滚动，发版前测试用） |

镜像地址与拉取凭据不必填：地址自动从当前容器镜像推导，拉取用宿主 Docker 的登录态。

之后发版后点「一键更新」即可。手动更新等价命令：`docker compose -f docker-compose.nas.yml pull && docker compose -f docker-compose.nas.yml up -d`。

**NAS 常见坑**：

1. 镜像架构：Registry 里的镜像由普通 `docker build` 构建，**只有 `linux/amd64`**。x86_64 机型（极空间 Z4 系列、群晖 DS920+ 等）可直接用；ARM 机型需先给 release.yml 加 buildx 多架构构建。
2. `ENGRAM_IMAGE` 与 Registry 不一致：默认值已是本仓库真实地址，只有手改错或指向别的 Registry 时才会 `docker pull` 失败（报 `request canceled while waiting for connection` 或 404）。核对 compose 里 `ENGRAM_IMAGE` 与本仓库 Registry 三层路径一致即可。
3. Registry 只有 AAAA 记录（IPv6-only）时，NAS 必须有可用的 IPv6 出口才能 `docker login` / `docker pull`；纯 IPv4 环境下改用局域网 IP 形式的 Registry 地址，或先在别的机器 `docker save` 后离线导入。
4. 图形界面不读 `.env`：极空间 / 群晖的 Compose 项目界面只解析 compose 文件本身，`${VAR}` 未在项目环境变量里设置时会用模板默认值。变量要在项目设置里填，或直接改 compose 字面值。
5. 极空间 / 群晖的 Docker 管理界面若不允许挂 `/var/run/docker.sock`，删掉该行（只损失网页内更新，其他功能不受影响）。
6. 私有 Registry 用自签证书时，需在 NAS 的 Docker 配置里加 `insecure-registries` 或导入 CA，否则 `docker login` 报 `x509`。

**部署三条铁律**：

1. 镜像地址用三层路径 `example/engram/engram`，不要写两层的 `example/engram`（NAS 拉取异常）；
2. **不要写 `pull_policy: never`**——它禁止拉取，本地无镜像时必报「找不到镜像」，曾多次被误判为 Registry 故障；
3. `docker-compose.pull.yml` / `docker-compose.nas.yml` 里的 `/var/run/docker.sock` 挂载是**应用内自更新**（设置 → 版本与更新 → 服务器更新，网页一键拉新镜像重建容器）所需；不需要该功能可删掉这行。

部署后访问端口按所用 compose 而定：方式一源码构建（`docker-compose.yml`）映射宿主 **18080**，方式二/三（`docker-compose.pull.yml`）映射 **8080**，方式四 NAS（`docker-compose.nas.yml`）默认 **18080** 且可用 `ENGRAM_HOST_PORT` 改。初始密码由 compose 的 `DEFAULT_PASSWORD` 环境变量指定。Docker 版取消 Office 在线编辑，文档导入、文本提取与预览照常可用。旧部署更新镜像后同样禁用在线编辑；挂载 Docker socket 且属于同一 Compose 项目的旧 Office 容器会自动移除，历史数据卷保留。手动更新新版 Compose 时可使用 `up -d --remove-orphans` 清理旧服务容器，勿删除 Office 数据卷。

### 6.2 Windows 桌面端

直接安装 Release 附件里的 `Engram Setup <版本>.exe`（NSIS，可选安装目录）。桌面端内嵌完整后端，零服务器即可使用；需要多设备协作时加入多端同步群组，详见 [`../desktop/README.md`](../desktop/README.md)。

### 6.3 应用内更新

Docker 部署在网页「设置 → 版本与更新 → 服务器更新」一键更新（拉目标 tag 镜像 → switcher 容器接管重建 → 失败自动回滚）；桌面端在「桌面端更新」分组下载新 exe 覆盖安装；**Android App 在「安卓端更新」分组检查 Release → 后台下载 APK → 调起系统安装器**（安装需用户点一次系统确认，源地址可本机手填或跟随同步中枢下发的那一份）。更新源与令牌在设置页配置，存数据目录 `.env`（手机端存本机设置与 Android Keystore）。机制与安全说明见 [`GITEA-CI.md`](./GITEA-CI.md) 的「应用内自更新」章节与 [`ANDROID.md`](./ANDROID.md) 的「应用内在线更新（OTA）」章节。

**更新通道**（设置 → 版本与更新 → 服务器更新）：`latest`（默认）跟正式发版线；`main` 跟主分支滚动构建，合 main 即更新、不发版即可测试。发版前想提早在 Docker 上验证最新代码，就把测试部署切到 `main`，验证完切回 `latest`。

检查更新时，`latest` 通道显示新版本号；`main` 是源码通道，版本号通常与当前相同，所以会额外显示当前构建提交号与远端 `main` 分支最新源码提交号（需要配置更新源仓库），用来判断是否已经跑到最新源码。

---

## 7. AI 快速部署清单（可直接照做的操作卡）

以下清单面向 AI Agent / 自动化脚本，命令可直接复制执行。`<版本>` 为占位符（当前示例 `1.1.7`）。

### 卡 1：发新版本（需要 Gitea CI 环境）

```text
前置检查：
  · git status 干净，main 已与 gitea/main 同步，待发功能已全部合并
  · Gitea 网页 Actions 页面 runner 显示在线（离线则 workflow 排队）
  · 距上次发布的新功能已盘点（CHANGELOG 段落要写全；安卓端要补齐自上一个 Android 版本以来的全部改动）
命令序列：
  1. 同步 bump 三处版本号：
     main/desktop/package.json 的 "version"
     main/web/src/version.ts 的 APP_VERSION
     main/docker-compose.yml 的 image: engram:<版本>
  2. CHANGELOG.md 顶部新增 "## v<版本>（YYYY-MM-DD）" 段落，写入全部新功能
  3. git commit + git push gitea main → 等 ci.yml（verify）全绿
  4. git tag v<版本> && git push gitea v<版本>
  5. 盯 release.yml 至全绿（这一步只出镜像 + Release）
  6. 补齐三件套（必做，不是按需）：Actions → Release → Run workflow → 输入 v<版本> 勾选 binaries → 运行，
     构建 APK + exe 并补挂本次 Release（离线包 offline_image 按需）
结果验证：
  · Release 页面出现 v<版本>，正文 = CHANGELOG 段落
  · docker pull 镜像 :<版本> 成功
  · APK 与 exe 已补挂同一 Release，下载归档到 releases/<版本>/（记录提交 ID、构建时间、sha256）
  · 三件缺一（镜像 / exe / APK）视为本次发版未完成
常见失败对照：
  · 校验步失败 "标签与版本号不一致"     → tag 必须严格等于 v + desktop/package.json version
  · 校验步失败 "缺少 v<版本> 版本段落"  → CHANGELOG 段落标题格式必须是 ## v<版本>（YYYY-MM-DD）
  · 补挂产物 413                      → 调大 Gitea app.ini [attachment] MAX_SIZE 后重启 Gitea
  · workflow 一直排队                  → runner 离线，检查本机 act_runner 与 Docker Desktop
```

### 卡 2：从源码构建安装包（本机 Docker，无需 Gitea）

```text
前置检查：
  · docker version 正常（Windows 需 Docker Desktop 已启动）
  · 能访问 docker.m.daocloud.io 与 registry.npmmirror.com（国内源）
命令序列：
  · 服务端镜像：cd main && docker build -t engram:<版本> .
  · Windows 安装包：
      cd main
      docker build -f desktop/Dockerfile.ci -t engram-desktop-builder .
      CID=$(docker create engram-desktop-builder)
      docker cp "$CID:/work/desktop/dist/." ../desktop-dist
      docker rm "$CID"
    （Windows Git Bash 下 docker cp 前缀加 MSYS_NO_PATHCONV=1）
结果验证：
  · ../desktop-dist/Engram Setup <版本>.exe 存在
  · better_sqlite3.node 头两字节 = MZ（§4.3 命令）
  · Windows 上 fork server：PORT=18080 ELECTRON_RUN_AS_NODE=1 "./Engram.exe" \
    resources/app.asar/server/dist/index.js 后 curl /health 返回 200
常见失败对照：
  · 基础镜像拉不动            → 网络可达 Docker Hub 时把 Dockerfile.ci 基础镜像换回官方名
  · docker cp 报路径不存在    → Git Bash 路径转义问题，加 MSYS_NO_PATHCONV=1
  · asar 内版本号不对          → 构建前未提交版本号改动，检查 desktop/package.json 后重建
```

### 卡 3：部署到 Docker 服务器

```text
前置检查：
  · 目标机 docker + docker compose 可用
  · 镜像可及：能 docker login Registry，或已拿到 engram-<版本>.tar.gz
命令序列：
  · 在线：docker login <registry> → docker compose -f docker-compose.pull.yml up -d
  · 离线：docker load < engram-<版本>.tar.gz → retag 到 :latest（或改 compose 镜像 tag）→ up -d
结果验证：
  · curl http://<主机IP>:8080/health 返回 200
  · 浏览器打开出现登录页，登录后设置页版本号 = <版本>
常见失败对照：
  · "pull access denied / 找不到镜像" → 检查三层路径写法 + 是否误加 pull_policy: never + 是否 docker login
  · 页面慢                           → 先看 /health 是否快，区分网络/磁盘问题与版本问题
```

---

## 8. 常见问题排查

**镜像拉不到 / 找不到**
依次检查：① 地址是三层路径 `example/engram/engram`（两层 `example/engram` 是废弃路径，Registry 里残留旧版本但不再更新）；② 没写 `pull_policy: never`；③ 私有 Registry 先 `docker login`（token 需 **package 权限**，repository-only 权限的 token 过不了认证）。

**Release 附件上传 413**
exe 约 110 MB、tar.gz 约 160 MB，超出 Gitea 默认附件上限。调大 `app.ini` 的 `[attachment] MAX_SIZE` 后重启 Gitea。

**exe 安装后本地模式启动即崩（dlopen 失败）**
几乎总是 `better_sqlite3.node` 不是 Windows PE 二进制（被装成了 Linux ELF）。用 §4.3 的 MZ 头检查确认；构建脚本内置了断言会主动报错，绕过脚本手动组装时容易踩。另一常见原因是改了 `server/src/lib/db.ts` 后没重新 build server 就打包。

**Windows runner 特有坑**（自建 CI 复现时必读，详见 GITEA-CI.md）
① 所有 run 步骤必须显式 `shell: bash`（默认是 pwsh/cmd）；② 必须设 `MSYS_NO_PATHCONV: '1'`，否则 Git Bash 把参数里的 `main` 转成 `C:/Program Files/Git/main`；③ 网络驱动器（如 Z 盘）不支持 docker bind mount，一律「源码 COPY 进镜像 + docker create/cp 拷出产物」；④ 构建上下文用 `cd main && docker build .`（相对路径），不要传 `main` 参数。

**Windows Defender EPERM（仅路径 C）**
`electron-builder` 解压 electron 时 Defender 锁 `electron.exe` 致 rename 失败。关实时扫描 / 加排除项，或直接改走路径 B / 手动两步法（根 AGENTS.md）。

---

## 9. 构建相关文件索引

| 文件 | 作用 |
|---|---|
| `.gitea/workflows/release.yml` | 发版 workflow：版本/CHANGELOG 校验 → 镜像构建推送 → wine 打 exe → 建 Release |
| `.gitea/workflows/ci.yml` | main 推送触发的 verify（build + typecheck + test，不碰镜像） |
| `main/Dockerfile` | 服务端镜像多阶段构建（build / deps / test / verify / 运行时） |
| `main/desktop/Dockerfile.ci` | wine 交叉打包容器（基础镜像 + COPY 源码 + 调构建脚本） |
| `main/scripts/build-desktop-ci.sh` | 容器内打包全流程脚本（路径 B 的核心，含三个关键修复点） |
| `main/desktop/scripts/prepare-desktop.js` | 复制 server/web 产物到 desktop/，生成 server 运行时依赖清单 |
| `main/desktop/scripts/pack-asar.js` | 路径 C 手动打 asar（绕 Defender，CI 不用） |
| `main/desktop/package.json` | 版本号权威来源 + electron-builder 配置（asar / asarUnpack / NSIS） |
| `main/desktop/build/installer.nsh` | NSIS 定制：安装时显示详情与阶段日志 |
| `main/docker-compose.yml` | 本地开发 compose（本地构建镜像） |
| `main/docker-compose.pull.yml` | 生产部署模板（Registry 拉取 + docker.sock 挂载） |
| `main/docker-compose.nas.yml` | NAS 部署模板（端口可调 + JWT 走 .env + 卷名固定，仅需 compose + .env 两个文件） |
| `main/docker-compose.local-deploy.yml` | 内部部署辅助片段（叠加本地镜像用） |
| `CHANGELOG.md` | 版本段落 = 发版硬门禁 + Release 正文来源 |
