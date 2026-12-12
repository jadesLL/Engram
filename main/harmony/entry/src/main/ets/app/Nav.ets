import { promptAction } from '@kit.ArkUI';
import { WebContentBack } from '../data/WebContentBack';

/** 单栈导航：Tab 切换重置栈，页面下钻入栈；系统返回键由 EntryAbility 委托给 handleBack。 */
export interface NavEntry {
  route: string;
  param: string;
}

const DEFAULT_STACK: string = '[{"route":"home","param":""}]';

export class Nav {
  static read(): NavEntry[] {
    const raw = AppStorage.get<string>('navStack');
    if (raw === undefined || raw === '') return Nav.parse(DEFAULT_STACK);
    return Nav.parse(raw);
  }

  static parse(raw: string): NavEntry[] {
    try {
      const list = JSON.parse(raw) as NavEntry[];
      if (Array.isArray(list) && list.length > 0) return list;
    } catch (e) {
      // 损坏的栈按首页处理
    }
    return [{ route: 'home', param: '' }];
  }

  static apply(stack: NavEntry[]): void {
    AppStorage.setOrCreate('navStack', JSON.stringify(stack));
  }

  static current(): NavEntry {
    const stack = Nav.read();
    return stack[stack.length - 1];
  }

  static depth(): number {
    return Nav.read().length;
  }

  static go(route: string, param: string = ''): void {
    const stack = Nav.read();
    const top = stack[stack.length - 1];
    if (top.route === route && top.param === param) return;
    stack.push({ route: route, param: param });
    Nav.apply(stack);
  }

  static replace(route: string, param: string = ''): void {
    const stack = Nav.read();
    stack[stack.length - 1] = { route: route, param: param };
    Nav.apply(stack);
  }

  /** 底部 Tab：保留「首页 → Tab」的单层栈，避免 Tab 之间越堆越深。 */
  static tab(route: string): void {
    const current = Nav.current();
    if (current.route === route && current.param === '') return;
    Nav.apply([{ route: route, param: '' }]);
  }

  /** 返回上一层；已在根层返回 false，交给系统退到后台。 */
  static back(): boolean {
    const stack = Nav.read();
    if (stack.length <= 1) return false;
    stack.pop();
    Nav.apply(stack);
    return true;
  }

  /** 侧栏选页：保留「首页 → 阅读」两层，返回键回首页。 */
  static openPage(pageId: string): void {
    Nav.apply([{ route: 'home', param: '' }, { route: 'reader', param: pageId }]);
  }

  /** 返回上一层；编辑页有未保存内容时先确认，避免误触丢掉正文。 */
  static confirmBack(): boolean {
    if (AppStorage.get<boolean>('editorDirty') !== true) return Nav.back();
    promptAction.showDialog({
      title: '还有未保存的修改',
      message: '离开后这次编辑的内容会丢失。',
      buttons: [
        { text: '继续编辑', color: '#565247' },
        { text: '放弃并离开', color: '#B4553F' }
      ]
    }).then((result: promptAction.ShowDialogSuccessResponse): void => {
      if (result.index === 1) {
        AppStorage.setOrCreate('editorDirty', false);
        Nav.back();
      }
    }).catch((): void => {
      // 弹窗失败时留在编辑页，避免静默丢内容
    });
    return true;
  }

  static handleBack(): boolean {
    // ArkWeb 内容页：先把页面历史退完，再退原生导航栈（与安卓 WebView 一致）
    const webBack = WebContentBack.goBack();
    if (webBack) return true;
    // 栈底但不在首页（例如从底部 Tab 直接进的网页内容）：退回首页，
    // 不要直接退到后台——否则网页内容隐藏原生 chrome 后没有回到设置/首页的路径
    if (Nav.depth() <= 1 && Nav.current().route !== 'home') {
      Nav.tab('home');
      return true;
    }
    return Nav.confirmBack();
  }
}
