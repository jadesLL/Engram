import { preferences } from '@kit.ArkData';
import { common } from '@kit.AbilityKit';

/** 本机轻量键值（会话、主题、壳层偏好）。内容数据走 LocalStore / 中枢 API。 */
export class Prefs {
  private static store: preferences.Preferences | null = null;

  static async init(context: common.UIAbilityContext): Promise<void> {
    Prefs.store = await preferences.getPreferences(context, 'engram_harmony');
  }

  static async get(key: string, fallback: string = ''): Promise<string> {
    if (Prefs.store === null) return fallback;
    const value = await Prefs.store.get(key, fallback);
    return typeof value === 'string' ? value : fallback;
  }

  static async getBool(key: string, fallback: boolean = false): Promise<boolean> {
    if (Prefs.store === null) return fallback;
    const value = await Prefs.store.get(key, fallback);
    return typeof value === 'boolean' ? value : fallback;
  }

  static async getNumber(key: string, fallback: number = 0): Promise<number> {
    if (Prefs.store === null) return fallback;
    const value = await Prefs.store.get(key, fallback);
    return typeof value === 'number' ? value : fallback;
  }

  static async put(key: string, value: string | boolean | number): Promise<void> {
    if (Prefs.store === null) return;
    await Prefs.store.put(key, value);
    await Prefs.store.flush();
  }

  static async remove(key: string): Promise<void> {
    if (Prefs.store === null) return;
    await Prefs.store.delete(key);
    await Prefs.store.flush();
  }
}
