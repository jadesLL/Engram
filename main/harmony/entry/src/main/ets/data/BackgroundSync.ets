import { backgroundTaskManager } from '@kit.BackgroundTasksKit';
import { common, Want, WantAgent, wantAgent } from '@kit.AbilityKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { SyncLog } from './SyncLog';

const DOMAIN: number = 0x0001;
const TAG: string = 'EngramBgSync';

/** 与安卓 BackgroundSyncPolicy.GRACE_MS 同口径：退到后台后最多再同步 10 分钟。 */
export const BACKGROUND_SYNC_GRACE_MS: number = 10 * 60 * 1000;
export const BACKGROUND_SYNC_GRACE_MINUTES: number = 10;

/**
 * 成员同步的后台保活：退到后台后向系统申请 dataTransfer 长时任务（系统通知栏会出现一条
 * 常驻任务通知），让 SyncService 在最多 10 分钟的宽限窗口里继续把这一轮对上/推完。
 *
 * 为什么需要它：鸿蒙应用退到后台后进程很快会被挂起，ArkTS 的计时器与网络请求一起停，
 * 只靠 SyncService 自己计时撑不满窗口。长时任务只能由 UIAbility 申请（见 EntryAbility.onBackground），
 * 所以由壳层在退后台时调用这里；窗口结束、轮次收敛、失败、到期或回到前台立即 stop，不常驻。
 */
export class BackgroundSync {
  private static running: boolean = false;
  private static context: common.UIAbilityContext | null = null;
  private static taskId: number = -1;
  private static progressTimer: number = -1;
  private static progressWarned: boolean = false;
  private static listenerBound: boolean = false;
  private static cancelHandler: (() => void) | null = null;

  static isRunning(): boolean {
    return BackgroundSync.running;
  }

  /** 系统取消长时任务（用户删掉通知 / 系统校验失败）时通知 SyncService 收尾。 */
  static setCancelHandler(handler: (() => void) | null): void {
    BackgroundSync.cancelHandler = handler;
  }

  /** 申请 dataTransfer 长时任务；返回 true 表示系统已受理（窗口内进程不被冻结）。 */
  static async start(context: common.UIAbilityContext): Promise<boolean> {
    if (BackgroundSync.running) return true;
    BackgroundSync.context = context;
    BackgroundSync.bindCancelListener();
    try {
      const agent: WantAgent = await BackgroundSync.buildAgent(context);
      const modes: string[] = ['dataTransfer'];
      const notification = await backgroundTaskManager.startBackgroundRunning(context, modes, agent);
      BackgroundSync.running = true;
      BackgroundSync.taskId = notification.continuousTaskId === undefined
        ? -1
        : notification.continuousTaskId;
      BackgroundSync.startProgressUpdates();
      return true;
    } catch (error) {
      BackgroundSync.running = false;
      BackgroundSync.taskId = -1;
      hilog.warn(DOMAIN, TAG, 'startBackgroundRunning failed: %{public}s',
        error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  /** 停止长时任务（宽限完成 / 到期 / 回前台 / 系统已取消时幂等）。 */
  static async stop(): Promise<void> {
    BackgroundSync.stopProgressUpdates();
    const wasRunning = BackgroundSync.running;
    const context = BackgroundSync.context;
    BackgroundSync.running = false;
    BackgroundSync.taskId = -1;
    if (!wasRunning || context === null) return;
    try {
      await backgroundTaskManager.stopBackgroundRunning(context);
    } catch (error) {
      hilog.warn(DOMAIN, TAG, 'stopBackgroundRunning failed: %{public}s',
        error instanceof Error ? error.message : String(error));
    }
  }

  private static async buildAgent(context: common.UIAbilityContext): Promise<WantAgent> {
    const want: Want = {
      bundleName: context.abilityInfo.bundleName,
      abilityName: 'EntryAbility'
    };
    return await wantAgent.getWantAgent({
      wants: [want],
      actionType: wantAgent.OperationType.START_ABILITY,
      requestCode: 18186,
      actionFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG]
    });
  }

  private static bindCancelListener(): void {
    if (BackgroundSync.listenerBound) return;
    BackgroundSync.listenerBound = true;
    try {
      backgroundTaskManager.on('continuousTaskCancel',
        (info: backgroundTaskManager.ContinuousTaskCancelInfo): void => {
          if (!BackgroundSync.running) return;
          BackgroundSync.running = false;
          BackgroundSync.taskId = -1;
          BackgroundSync.stopProgressUpdates();
          hilog.warn(DOMAIN, TAG, 'continuous task cancelled: reason=%{public}d id=%{public}d',
            info.reason, info.id);
          SyncLog.add('warn', 'bg-sync-service-cancelled',
            '系统停止了后台同步长时任务：本轮可能提前中断，回到前台会立即补一轮');
          const handler = BackgroundSync.cancelHandler;
          BackgroundSync.cancelHandler = null;
          if (handler !== null) handler();
        });
    } catch (error) {
      hilog.warn(DOMAIN, TAG, 'continuousTaskCancel listener failed: %{public}s',
        error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * dataTransfer 长时任务要求持续更新进度：超过 10 分钟不更新会被系统取消。
   * 我们的宽限窗口正好最多 10 分钟，仍每分钟刷新一次，避免边界上被系统先一步收走。
   * updateDataTransferProgress 是 API 26.0.1 的能力；低版本或校验失败时只记一次 warn，不影响停止。
   */
  private static startProgressUpdates(): void {
    BackgroundSync.stopProgressUpdates();
    BackgroundSync.progressWarned = false;
    BackgroundSync.progressTimer = setInterval((): void => {
      BackgroundSync.updateProgress();
    }, 60000);
    BackgroundSync.updateProgress();
  }

  private static stopProgressUpdates(): void {
    if (BackgroundSync.progressTimer >= 0) {
      clearInterval(BackgroundSync.progressTimer);
      BackgroundSync.progressTimer = -1;
    }
  }

  private static updateProgress(): void {
    const context = BackgroundSync.context;
    if (context === null || BackgroundSync.taskId < 0) return;
    try {
      const progress: backgroundTaskManager.DataTransferProgress = {
        continuousTaskId: BackgroundSync.taskId,
        progressInfo: {
          title: 'Engram 正在后台同步',
          fileName: '最多再同步 10 分钟，完成或到点自动停止',
          isMute: true
        }
      };
      backgroundTaskManager.updateDataTransferProgress(context, progress);
    } catch (error) {
      if (!BackgroundSync.progressWarned) {
        BackgroundSync.progressWarned = true;
        hilog.warn(DOMAIN, TAG, 'updateDataTransferProgress failed: %{public}s',
          error instanceof Error ? error.message : String(error));
      }
    }
  }
}
