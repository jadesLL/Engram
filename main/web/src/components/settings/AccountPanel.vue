<template>
  <section class="settings-panel settings-native">
    <SettingsGroup anchor="account-credentials" title="账户" hint="登录密码与当前会话" :default-open="true" flush>
      <!-- 登录密码：上下带固定可见标签的两个输入 + 右对齐主按钮（不再只靠会消失的 placeholder） -->
      <div class="setting-row setting-row-form">
        <div class="setting-copy">
          <strong>修改登录密码</strong>
          <span>新密码至少 6 位；修改后其他设备的登录态将失效。</span>
        </div>
        <div class="setting-control password-fields">
          <label class="password-field">
            <span class="password-label">原密码</span>
            <SecretField v-model="pwd.old" autocomplete="current-password" placeholder="输入当前密码" aria-label="原密码" />
          </label>
          <label class="password-field">
            <span class="password-label">新密码</span>
            <SecretField v-model="pwd.next" autocomplete="new-password" placeholder="至少 6 位" aria-label="新密码" />
          </label>
          <div class="password-submit">
            <button class="btn primary" type="button" @click="changePwd">修改密码</button>
          </div>
        </div>
        <p v-if="pwdMsg" class="setting-message" :class="pwdOk ? 'ok' : 'err'">{{ pwdMsg }}</p>
      </div>

      <div class="setting-row">
        <div class="setting-copy">
          <strong>当前会话</strong>
          <span>退出后需要重新输入密码。</span>
        </div>
        <!-- 退出会话是普通次按钮（不是危险红字），红色留给破坏数据的操作 -->
        <button class="btn" type="button" @click="logout">退出登录</button>
      </div>

      <!-- 系统解锁（只有装了 Android 壳的手机端有这条桥；桌面/网页端整行不出现） -->
      <div v-if="biometricVisible" class="setting-row">
        <div class="setting-copy">
          <strong>指纹 / 人脸解锁</strong>
          <span>登录页可用系统解锁直接进入，密码由系统钥匙串保管。</span>
        </div>
        <div class="setting-actions">
          <span class="setting-value" :class="biometricSaved ? 'tone-ok' : ''">
            {{ biometricSaved ? '已开启' : '未开启' }}
          </span>
          <button v-if="biometricSaved" class="btn" type="button" @click="disableBiometric">关闭</button>
        </div>
      </div>
      <p v-if="biometricVisible && !biometricSaved" class="setting-note">
        在登录页输入一次密码并勾选「记住密码」即可开启。
      </p>
    </SettingsGroup>

    <!-- 连接通道：服务器经 /health 通告直连地址时才存在（Android 本地版没有这条链路）；
         整组只有这一行，所以显隐必须与导航登记用同一个条件，否则会留下点不动的死锚点 -->
    <SettingsGroup
      v-if="connectionVisible"
      anchor="account-connection"
      title="连接通道"
      hint="当前访问路径与直连可用性"
      flush
    >
      <div class="setting-row">
        <div class="setting-copy">
          <strong>当前链路</strong>
          <span>当前走的路线，以及直连是否可用。</span>
        </div>
        <div class="setting-actions">
          <span class="setting-value" :class="connTone">{{ connBadgeText }}</span>
          <button v-if="connState === 'tunnel-ok'" class="btn primary" type="button" @click="switchToDirect">
            使用直连访问
          </button>
          <button v-else-if="connState !== 'direct'" class="btn" type="button" @click="probeConn">重新检测</button>
        </div>
      </div>
      <p v-if="directUrl && connState !== 'direct'" class="setting-note conn-direct-note">
        直连地址可填入 APP / 桌面端的「直连地址」：
        <code>{{ directUrl }}</code>
        <button class="text-action" type="button" @click="copyDirect">{{ directCopied ? '已复制' : '复制' }}</button>
      </p>
    </SettingsGroup>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { api } from '../../api';
import SecretField from '../SecretField.vue';
import SettingsGroup from './SettingsGroup.vue';
import { useAuthStore } from '../../stores/auth';
import { useRuntimeCapabilities, isLocalShellRuntime } from '../../lib/capabilities';
import { biometricStatus, forgetPassword } from '../../lib/biometric';
import { useSettingsAnchorVisible } from '../../lib/settingsNavVisibility';

/**
 * 「账户与访问」大类：账户凭据 + 连接通道。
 *
 * 2026-09-28 改版（方案 A「一事一类」）：
 *  - 「外观」拆到 AppearanceSection.vue，归「界面与检索」；
 *  - 「应用版本」拆到 AppVersionSection.vue，归「本机应用」；
 *  - 原来混装的「连接与版本」只剩连接通道，改名为「连接通道」，留在本大类。
 */
const auth = useAuthStore();
const { capabilities, load: loadCapabilities } = useRuntimeCapabilities();

const pwd = ref({ old: '', next: '' });
const pwdMsg = ref('');
const pwdOk = ref(false);

/**
 * 系统解锁（指纹 / 人脸）的开关状态。
 * 只有 Android 壳里有原生桥；网页端 / 桌面端读到 null，整行不渲染。
 * 开启动作只能在登录页做（那里才有明文密码），这里只负责查看与关闭。
 */
const biometricStatusInfo = ref(biometricStatus());
const biometricVisible = computed(() => biometricStatusInfo.value !== null);
const biometricSaved = computed(() => Boolean(biometricStatusInfo.value?.saved));

function disableBiometric() {
  forgetPassword();
  biometricStatusInfo.value = biometricStatus();
}

async function changePwd() {
  pwdMsg.value = '';
  try {
    await api.post('/api/auth/password', {
      oldPassword: pwd.value.old,
      newPassword: pwd.value.next,
    });
    pwdOk.value = true;
    pwdMsg.value = '密码已修改';
    pwd.value = { old: '', next: '' };
    // 记住的旧密码立刻作废：留着它只会让下次指纹解锁撞 401
    if (biometricSaved.value) {
      disableBiometric();
      pwdMsg.value = '密码已修改，指纹 / 人脸解锁已重新关闭（可在登录页重新开启）';
    }
  } catch (error: any) {
    pwdOk.value = false;
    pwdMsg.value = error.response?.data?.error || '修改失败';
  }
}

function logout() {
  auth.logout();
}

// ---------- 连接通道状态（服务器经 /health 通告直连地址；未通告则整组隐藏） ----------
const connState = ref<'loading' | 'unconfigured' | 'direct' | 'tunnel-ok' | 'tunnel'>('loading');
const directUrl = ref('');
const directLatency = ref<number | null>(null);
const directCopied = ref(false);

/** 组是否存在：Android 本地版没有直连/隧道这条链路；服务端没通告直连地址时也没有可讲的内容。
 *  探测中（loading）也按不存在算——否则隧道部署下导航里会先闪出一条「连接通道」再消失。 */
const connectionVisible = computed(
  () => !isLocalShellRuntime(capabilities.value.runtime)
    && (connState.value === 'direct' || connState.value === 'tunnel-ok' || connState.value === 'tunnel'),
);
// 导航里的「连接通道」与上面的渲染条件同源（隐藏时二级项一起消失）
useSettingsAnchorVisible('account-connection', connectionVisible);

const connBadgeText = computed(() => {
  switch (connState.value) {
    case 'loading':
      return '检测中…';
    case 'direct':
      return 'IPv6 直连';
    case 'tunnel-ok':
      return `隧道（直连可用 ${directLatency.value ?? '?'}ms）`;
    case 'tunnel':
      return '隧道';
    default:
      return '';
  }
});

/** 行尾状态色：已直连 = 已完成；隧道且直连可用 = 可切换的机会；纯隧道 = 普通值不上色 */
const connTone = computed(() => {
  if (connState.value === 'direct') return 'tone-ok';
  if (connState.value === 'tunnel-ok') return 'tone-accent';
  return '';
});

async function probeConn() {
  connState.value = 'loading';
  directCopied.value = false;
  try {
    // 同源请求：/health 未配置 DIRECT_ACCESS_URL 时是纯文本 'ok'，视为未通告
    const res = await api.get('/health');
    const h = res.data;
    const direct =
      typeof h === 'object' && h !== null ? String((h as any).direct || '').replace(/\/+$/, '') : '';
    if (!direct) {
      connState.value = 'unconfigured';
      directUrl.value = '';
      return;
    }
    directUrl.value = direct;
    if (location.origin === direct) {
      connState.value = 'direct';
      return;
    }
    // 当前走隧道：测直连可达性与延迟（no-cors opaque，resolve 即可达，3.5s 硬超时）
    const t0 = performance.now();
    const ok = await new Promise<boolean>((resolve) => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 3500);
      fetch(direct + '/health', { mode: 'no-cors', cache: 'no-store', signal: ctrl.signal })
        .then(() => resolve(true))
        .catch(() => resolve(false))
        .finally(() => clearTimeout(timer));
    });
    directLatency.value = ok ? Math.round(performance.now() - t0) : null;
    connState.value = ok ? 'tunnel-ok' : 'tunnel';
  } catch {
    connState.value = 'unconfigured';
  }
}

async function copyDirect() {
  try {
    await navigator.clipboard.writeText(directUrl.value);
    directCopied.value = true;
    setTimeout(() => (directCopied.value = false), 2000);
  } catch {
    /* 剪贴板不可用时忽略 */
  }
}

/** 一键切直连：仅直连探测可用时展示；跳转直连域（登录态随父域 Cookie 共享，免重登） */
function switchToDirect() {
  if (directUrl.value) location.href = directUrl.value + '/';
}

onMounted(async () => {
  await loadCapabilities();
  if (!isLocalShellRuntime(capabilities.value.runtime)) probeConn();
});
</script>

<style scoped>
/* 直连地址行：一句说明 + 可整段选中的地址 + 复制按钮，窄列自动换行 */
.conn-direct-note {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.conn-direct-note code {
  user-select: all;
}
.password-fields {
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-width: 100%;
}
.password-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.password-label {
  font-size: var(--fs-caption);
  color: var(--text-secondary);
}
.password-fields :deep(.secret-input-wrap) {
  width: 100%;
}
.password-submit {
  display: flex;
  justify-content: flex-end;
}
</style>
