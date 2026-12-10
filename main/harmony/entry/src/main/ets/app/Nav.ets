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

  static handleBack(): boolean {
    return Nav.back();
  }
}
