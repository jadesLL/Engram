import { getNativeModelsConfig, saveNativeModelsConfig } from './nativeConfig.js';
import {
  VIDEO_MODEL_API,
  VIDEO_MODEL_ID,
  VIDEO_PROVIDER_BASE_URL,
  VIDEO_PROVIDER_DISPLAY_NAME,
  VIDEO_PROVIDER_ID,
  VIDEO_PROVIDER_KEY_ENV,
} from '../lib/videoModel.js';
import { getSetting, setSetting } from '../lib/db.js';

/**
 * 视频理解模型的默认提供商播种：幂等地确保 SQLite 原生模型配置里预置了 DashScope 提供商，
 * 用户只需填一个 DashScope API Key 即可开启视频理解。
 */

const SEEDED_SETTING = 'video_provider_seeded';

export interface VideoProviderSeedResult {
  ok: boolean;
  seeded: boolean;
  skipped: boolean;
  error?: string;
}

export async function ensureVideoProviderSeeded(_origin: string | null): Promise<VideoProviderSeedResult> {
  if (getSetting(SEEDED_SETTING) === '1') return { ok: true, seeded: false, skipped: true };
  try {
    const cfg = getNativeModelsConfig();
    const exists = Boolean(cfg.providers[VIDEO_PROVIDER_ID])
      || Object.values(cfg.providers).some((p) => p.models.some((m) => m.id === VIDEO_MODEL_ID));
    if (exists) {
      setSetting(SEEDED_SETTING, '1');
      return { ok: true, seeded: false, skipped: true };
    }
    cfg.providers[VIDEO_PROVIDER_ID] = {
      displayName: VIDEO_PROVIDER_DISPLAY_NAME,
      api: VIDEO_MODEL_API,
      baseURL: VIDEO_PROVIDER_BASE_URL,
      apiKeyEnv: VIDEO_PROVIDER_KEY_ENV,
      models: [{ id: VIDEO_MODEL_ID, name: 'Qwen3.8 Omni Flash', contextWindow: 128000, input: ['text', 'image', 'video'] }],
    };
    saveNativeModelsConfig(cfg);
    setSetting(SEEDED_SETTING, '1');
    return { ok: true, seeded: true, skipped: false };
  } catch (error) {
    return {
      ok: false,
      seeded: false,
      skipped: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
