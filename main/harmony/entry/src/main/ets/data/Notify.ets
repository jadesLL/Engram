import { common, Want, WantAgent, wantAgent } from '@kit.AbilityKit';
import { notificationManager } from '@kit.NotificationKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { ChatQuestion } from './Models';
import { Prefs } from './Prefs';

const DOMAIN: number = 0x0001;
const TAG: string = 'EngramNotify';
const QUESTION_NOTIFICATION_ID: number = 1201;

interface NotifyWantParameters {
  engramRoute: string;
  engramSessionId: string;
}

/**
 * Agent 提问通知：应用在后台时，Agent 需要用户拍板就发一条本地通知。
 * 只在后台发，避免用户正看着对话时被自己的通知打扰；点通知回到 Agent 页。
 */
export class Notify {
  private static ctx: common.UIAbilityContext | null = null;
  private static enabled: boolean = true;
  private static lastQuestionId: string = '';
  private static requesting: boolean = false;

  static init(context: common.UIAbilityContext): void {
    Notify.ctx = context;
    Prefs.getBool('notifyAgentQuestion', true).then((value: boolean): void => {
      Notify.enabled = value;
    }).catch((): void => {
      Notify.enabled = true;
    });
  }

  static async setEnabled(value: boolean): Promise<void> {
    Notify.enabled = value;
    await Prefs.put('notifyAgentQuestion', value);
    if (value) {
      await Notify.ensurePermission();
    } else {
      await Notify.clear();
    }
  }

  static isEnabled(): boolean {
    return Notify.enabled;
  }

  /** 系统通知开关；没开时拉起一次授权弹窗（系统只会弹一次，之后由用户在系统设置里改）。 */
  static async ensurePermission(): Promise<boolean> {
    if (Notify.ctx === null) return false;
    try {
      try {
        await notificationManager.addSlot(notificationManager.SlotType.SERVICE_INFORMATION);
      } catch (e) {
        // 渠道已存在或系统不允许新建时忽略，发布时仍会走默认渠道
      }
      if (await notificationManager.isNotificationEnabled()) return true;
      if (Notify.requesting) return false;
      Notify.requesting = true;
      try {
        await notificationManager.requestEnableNotification(Notify.ctx);
      } finally {
        Notify.requesting = false;
      }
      return await notificationManager.isNotificationEnabled();
    } catch (error) {
      hilog.warn(DOMAIN, TAG, 'notification permission failed: %{public}s',
        error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  /**
   * 有新提问时调用。前台不弹；同一条提问只提醒一次。
   * 返回是否真的发了一条通知（设置页可据此提示系统权限状态）。
   */
  static async question(question: ChatQuestion): Promise<boolean> {
    if (!Notify.enabled || Notify.ctx === null) return false;
    const foreground = AppStorage.get<boolean>('appForeground');
    if (foreground === true) return false;
    if (Notify.lastQuestionId === question.id) return false;
    if (!await Notify.ensurePermission()) return false;
    const title = question.header === '' ? 'Agent 正在等你回答' : question.header;
    const text = question.question.length > 160 ? question.question.substring(0, 160) + '…' : question.question;
    const params: NotifyWantParameters = {
      engramRoute: 'agent',
      engramSessionId: question.sessionId
    };
    try {
      const agent: WantAgent = await Notify.buildAgent(params);
      const request: notificationManager.NotificationRequest = {
        id: QUESTION_NOTIFICATION_ID,
        content: {
          notificationContentType: notificationManager.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
          normal: { title: title, text: text, additionalText: 'Engram' }
        },
        wantAgent: agent,
        notificationSlotType: notificationManager.SlotType.SERVICE_INFORMATION
      };
      await notificationManager.publish(request);
      Notify.lastQuestionId = question.id;
      return true;
    } catch (error) {
      hilog.warn(DOMAIN, TAG, 'publish question notification failed: %{public}s',
        error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  static async clear(): Promise<void> {
    try {
      await notificationManager.cancel(QUESTION_NOTIFICATION_ID);
    } catch (e) {
      // 没发过或系统不支持时忽略
    }
  }

  private static async buildAgent(params: NotifyWantParameters): Promise<WantAgent> {
    const want: Want = {
      bundleName: Notify.ctx === null ? 'com.engram.app' : Notify.ctx.abilityInfo.bundleName,
      abilityName: 'EntryAbility',
      parameters: {
        engramRoute: params.engramRoute,
        engramSessionId: params.engramSessionId
      }
    };
    return await wantAgent.getWantAgent({
      wants: [want],
      actionType: wantAgent.OperationType.START_ABILITY,
      requestCode: 1201,
      actionFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG]
    });
  }
}
