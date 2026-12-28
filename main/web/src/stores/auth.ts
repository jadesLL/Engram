import { defineStore } from 'pinia';
import { api, redirectToLogin } from '../api';

/** 并发 check() 共享同一条在途请求，避免首次进入或连点导航重复探活 */
let checkInflight: Promise<void> | null = null;

export const useAuthStore = defineStore('auth', {
  state: () => ({
    initialized: true,
    authed: false,
    checked: false,
  }),
  actions: {
    check(): Promise<void> {
      if (this.checked) return Promise.resolve();
      if (checkInflight) return checkInflight;
      let run: Promise<void> | undefined;
      run = (async () => {
        try {
          const { data } = await api.get('/api/auth/status');
          this.initialized = Boolean(data?.initialized);
          if (!this.initialized) {
            this.authed = false;
            this.checked = true;
            return;
          }
          // 探测登录态：请求一个受保护接口
          await api.get('/api/pages/tags');
          this.authed = true;
          this.checked = true;
        } catch (e: any) {
          this.authed = false;
          // 仅收到权威 401 才确认未登录；网络超时或 5xx 不锁死 checked，允许后续导航重试
          if (e?.response?.status === 401) {
            this.checked = true;
          }
        } finally {
          if (checkInflight === run) checkInflight = null;
        }
      })();
      checkInflight = run;
      return run;
    },
    async login(password: string, isSetup: boolean) {
      await api.post(isSetup ? '/api/auth/setup' : '/api/auth/login', { password });
      this.authed = true;
      this.initialized = true;
      this.checked = true;
    },
    async logout() {
      await api.post('/api/auth/logout');
      this.authed = false;
      this.checked = true;
      redirectToLogin();
    },
  },
});
