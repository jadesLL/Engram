import { AppRoot } from '../app/AppRoot';
import { Nav } from '../app/Nav';

@Entry
@Component
struct Index {
  /**
   * 系统返回键：页面级 onBackPress 的返回值才会被页面栈尊重
   * （UIAbility.onBackPressed 里返回 true 在部分系统版本上仍会被退到后台）。
   */
  onBackPress(): boolean {
    return Nav.handleBack();
  }

  build() {
    Column() {
      AppRoot()
    }
    .width('100%')
    .height('100%')
  }
}
