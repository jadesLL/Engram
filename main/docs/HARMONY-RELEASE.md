# 鸿蒙端发布与随时更新（AGC 内部测试）

面向自用/小范围真机：用 **华为应用市场 AppGallery Connect 内部测试** 分发 HAP。首次装一次，之后每次上传新版本，手机在 AppGallery 里更新，不再需要 DevEco 和数据线。

> 普通 HarmonyOS 应用没有「下载 HAP 自己安装」的权限；真正的随时更新只能走应用市场（或企业 MDM）。DevEco Run / `hdc install` 只用于开发调试。

## 1. 前置

- 华为开发者账号，完成实名认证。
- DevEco Studio 26.0.1 + HarmonyOS 7 / API 26 SDK（工程已配置）。
- 手机是 HarmonyOS 7，已登录同一个华为账号。

## 2. 在 AGC 创建应用

1. 打开 [AppGallery Connect](https://developer.huawei.com/consumer/cn/service/josp/agc/index.html) → 我的应用 → 新建应用。
2. 平台选 HarmonyOS，包名填：
   ```text
   com.engram.app
   ```
   包名一旦上传不能改；如果该包名已被占用，需要换一个唯一包名并同步改 `harmony/AppScope/app.json5` 的 `bundleName`。
3. 创建应用时的应用图标直接用 `main/docs/brand/engram-agc-icon-1024.png`（1024×1024，和桌面端 `desktop/build/icon.png` 同一张图放大；AGC 会自动套蒙层），216×216 版本在同目录 `-216.png`。
4. 应用创建后，在「证书、APP ID 和 Profile」里准备发布签名材料。

## 3. 生成 release 签名

1. DevEco 菜单 `Build → Generate Key and CSR`，生成并保存：
   - `.p12` 密钥库
   - `.csr` 证书请求
   - 记住 `keyAlias`、`storePassword`、`keyPassword`
2. AGC →「证书、APP ID 和 Profile」→ 证书 → 新增证书，上传 `.csr`，下载 `.cer`。
3. AGC → Profile → 新增 Profile：
   - 类型选 **Release**
   - 选择刚创建的应用和证书
   - 下载 `.p7b`
4. 签名材料放仓库外（默认用户主目录）：
   ```text
   ~/engram.p12    密钥库
   ~/engram.cer    AGC 下载的发布证书（含证书链）
   ~/engram.p7b    AGC 下载的 Release Profile
   ```
   `build-profile.json5` 保持 `signingConfigs: []`，签名由构建脚本调用 SDK 自带 `hap-sign-tool` 完成（见 §4），密码不会进仓库。
5. 签名密码写进仓库外的环境文件 `~/.engram/harmony-sign.env`：
   ```bash
   HARMONY_KEYSTORE_PWD=你的密钥库密码
   HARMONY_KEY_PWD=你的密钥密码   # 与密钥库密码相同可省略
   ```
   `keyAlias` 默认 `engram`，材料路径可用 `HARMONY_CERT` / `HARMONY_PROFILE` / `HARMONY_KEYSTORE` 覆盖。

## 4. 构建 AGC 可上传的 HAP

```bash
cd main/harmony
bash scripts/build-harmony-release.sh
```

脚本先用 hvigor 产出未签名 release HAP 和 App Pack 壳，再用 AGC 证书 / Profile 签名并校验：
HAP 先签名，再装回 `.app` 整体签名（AGC 内部测试只收 `.app`，单个 `.hap` 会被拒）。成功时输出：

```text
entry/build/default/outputs/default/entry-default-signed.hap
build/outputs/default/harmony-default-signed.app   ← 上传这个
```

材料缺失或密码未配置时脚本会失败并给出缺哪一项。

## 5. 上传内部测试

1. AGC → 我的应用 → Engram → **内部测试** → 版本 → 上传软件包，选择上面生成的 `.app`。
2. 上传时「使用场景」选 **仅测试**（内部测试包不进正式上架）。
3. 填版本说明（用户能看懂的更新内容，≤30 字）。
4. 在「测试用户」里添加你的华为账号（可加少量同事）。
5. 提交后先预审（约 30–40 分钟）再等待审核；状态变为可测试后，用 AGC 生成的测试链接/二维码，在手机上通过 AppGallery 安装一次。

## 6. 以后怎么「随时更新」

每次要发新版本：

0. **先对齐 PC 更新**：如果自上一个鸿蒙版本以来 PC（`main/web` + `main/server`）有功能更新，先按 [`HARMONY-SYNC-LEDGER.md`](./HARMONY-SYNC-LEDGER.md) 把鸿蒙端补齐；目标版本 ≤ 本次版本的待办必须清零。鸿蒙只能靠应用市场更新，版本说明要写自上一个鸿蒙版本以来的累积改动。
1. 修改 `harmony/AppScope/app.json5`：
   - `versionName`：如 `1.5.25`
   - `versionCode`：必须比上一版大；当前规则 `major*1000000 + minor*1000 + patch`
     - `1.5.24` → `1005024`
     - `1.5.25` → `1005025`
     - `1.6.0` → `1006000`
2. 跑 `bash scripts/build-harmony-release.sh`。
3. AGC 内部测试上传新的 `.app`，提交并等审核通过。
4. 手机打开 AppGallery → 我的 → 更新，即可升级；开启自动更新后会自动装。

应用数据（本机 `engram/brain`）在覆盖升级时保留；卸载才会清空。

## 7. 注意事项

- `versionCode` 只能递增，不能重复上传同一个版本号。
- 内部测试包和正式上架包都必须是 **release 签名**；debug 签名不能用于分发。
- HarmonyOS 普通应用不能应用内静默安装 HAP；应用内「检查更新」最多只能提示并跳转应用市场，真正的安装由 AppGallery 完成。
- 签名证书、`.p7b`、`.p12` 和密码只放本地安全目录，禁止提交仓库。
