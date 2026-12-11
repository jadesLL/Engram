import { AppIcon } from '../components/AppIcon';
import { AppButton, EmptyState, LoadingRow, UI } from '../components/Ui';
import { Nav } from '../app/Nav';
import { Repo } from '../data/Repo';
import { GraphEdge, GraphNode } from '../data/Models';
import { FS, R, S, T } from '../theme/Tokens';

interface GraphPos {
  id: string;
  label: string;
  group: string;
  raw: boolean;
  words: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  degree: number;
  radius: number;
}

interface GraphLink {
  from: number;
  to: number;
  label: string;
}

interface LinkMatch {
  title: string;
}

@Component
export struct GraphView {
  @StorageProp('dark') dark: boolean = false;
  @StorageProp('authMode') mode: string = 'local';
  @State loading: boolean = true;
  @State error: string = '';
  @State hideRaw: boolean = false;
  @State nodeCount: number = 0;
  @State edgeCount: number = 0;
  @State truncated: boolean = false;
  @State sourceLabel: string = '本机库';
  private ctxSettings: RenderingContextSettings = new RenderingContextSettings(true);
  private ctx: CanvasRenderingContext2D = new CanvasRenderingContext2D(this.ctxSettings);
  private allNodes: GraphPos[] = [];
  private allLinks: GraphLink[] = [];
  private viewNodes: GraphPos[] = [];
  private viewLinks: GraphLink[] = [];
  private canvasWidth: number = 360;
  private canvasHeight: number = 420;
  private canvasReady: boolean = false;

  aboutToAppear(): void {
    void this.load();
  }

  async load(): Promise<void> {
    this.loading = true;
    this.error = '';
    try {
      if (this.mode === 'hub') {
        await this.loadHub();
      } else {
        await this.loadLocal();
      }
      this.layout();
      this.applyFilter();
      if (this.canvasReady) this.draw();
    } catch (e) {
      this.error = e instanceof Error ? e.message : '图谱数据加载失败';
    } finally {
      this.loading = false;
    }
  }

  private async loadHub(): Promise<void> {
    this.sourceLabel = '中枢全库';
    const payload = await Repo.session.hub.graph('global', '', 2, 0);
    this.allNodes = [];
    this.allLinks = [];
    const index = new Map<string, number>();
    this.ingest(payload.nodes, payload.edges, index);
    this.truncated = payload.meta.truncated;
  }

  private async loadLocal(): Promise<void> {
    this.sourceLabel = this.mode === 'member' ? '本机同步库' : '本机库';
    this.allNodes = [];
    this.allLinks = [];
    const index = new Map<string, number>();
    const rows = await Repo.local.pageLinkRows(300);
    const nodes: GraphNode[] = [];
    for (const row of rows) {
      nodes.push({
        id: row.id, label: row.title, group: this.groupOfPath(row.path),
        raw: row.path.startsWith('原始资料/'), words: row.content.length, tags: [], updatedAt: ''
      });
    }
    const edges: GraphEdge[] = [];
    const byTitle = new Map<string, GraphNode>();
    for (const node of nodes) byTitle.set(node.label, node);
    for (const row of rows) {
      const matches = this.linksOf(row.content);
      for (const match of matches) {
        const target = byTitle.get(match.title);
        if (target === undefined) {
          edges.push({ from: row.id, to: 'dead:' + match.title });
        } else if (target.id !== row.id) {
          edges.push({ from: row.id, to: target.id });
        }
      }
    }
    this.ingest(nodes, edges, index);
    this.truncated = rows.length >= 300;
  }

  private linksOf(content: string): LinkMatch[] {
    const out: LinkMatch[] = [];
    const pattern = /\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g;
    let match = pattern.exec(content);
    while (match !== null) {
      let title = match[1].trim();
      if (title !== '') {
        const slash = title.lastIndexOf('/');
        if (slash >= 0) title = title.substring(slash + 1);
        if (title.endsWith('.md')) title = title.substring(0, title.length - 3);
        out.push({ title: title });
      }
      match = pattern.exec(content);
    }
    return out;
  }

  private ingest(nodes: GraphNode[], edges: GraphEdge[], index: Map<string, number>): void {
    for (const node of nodes) {
      const pos: GraphPos = {
        id: node.id,
        label: node.label,
        group: node.group,
        raw: node.raw,
        words: node.words,
        x: 0, y: 0, vx: 0, vy: 0,
        degree: 0,
        radius: this.radiusOf(node)
      };
      index.set(node.id, this.allNodes.length);
      this.allNodes.push(pos);
    }
    const seen = new Set<string>();
    for (const edge of edges) {
      const from = index.get(edge.from);
      const to = index.get(edge.to);
      if (from === undefined || to === undefined || from === to) continue;
      const key = from.toString() + ':' + to.toString() + ':' + (edge.label === undefined ? '' : edge.label);
      if (seen.has(key)) continue;
      seen.add(key);
      this.allLinks.push({ from: from, to: to, label: edge.label === undefined ? '' : edge.label });
    }
  }

  private radiusOf(node: GraphNode): number {
    if (node.group === 'dead') return 4.5;
    const words = Math.max(0, node.words);
    return Math.min(13, 4 + Math.sqrt(words) / 9);
  }

  private groupOfPath(path: string): string {
    if (path.startsWith('原始资料/')) return 'raw-file';
    if (path.indexOf('客户') >= 0) return 'customer';
    if (path.indexOf('概念') >= 0) return 'concept';
    if (path.indexOf('人物') >= 0) return 'person';
    if (path.indexOf('项目') >= 0) return 'project';
    return 'note';
  }

  private applyFilter(): void {
    this.viewNodes = [];
    this.viewLinks = [];
    if (!this.hideRaw) {
      this.viewNodes = this.allNodes;
      this.viewLinks = this.allLinks;
    } else {
      const remap = new Map<number, number>();
      for (let i = 0; i < this.allNodes.length; i++) {
        const node = this.allNodes[i];
        if (node.raw) continue;
        remap.set(i, this.viewNodes.length);
        this.viewNodes.push(node);
      }
      for (const link of this.allLinks) {
        const from = remap.get(link.from);
        const to = remap.get(link.to);
        if (from === undefined || to === undefined) continue;
        this.viewLinks.push({ from: from, to: to, label: link.label });
      }
    }
    for (const node of this.viewNodes) node.degree = 0;
    for (const link of this.viewLinks) {
      this.viewNodes[link.from].degree += 1;
      this.viewNodes[link.to].degree += 1;
    }
    this.nodeCount = this.viewNodes.length;
    this.edgeCount = this.viewLinks.length;
  }

  private layout(): void {
    const nodes = this.viewNodes;
    const count = nodes.length;
    if (count === 0) return;
    const w = Math.max(320, this.canvasWidth);
    const h = Math.max(360, this.canvasHeight);
    const radius = Math.min(w, h) * 0.34;
    for (let i = 0; i < count; i++) {
      const angle = (i / count) * Math.PI * 2 + 0.6;
      const ring = radius * (0.55 + (i % 7) * 0.07);
      nodes[i].x = w / 2 + Math.cos(angle) * ring;
      nodes[i].y = h / 2 + Math.sin(angle) * ring;
      nodes[i].vx = 0;
      nodes[i].vy = 0;
    }
    const area = w * h;
    const k = Math.sqrt(area / Math.max(1, count)) * 0.62;
    const iterations = count > 160 ? 90 : 150;
    for (let step = 0; step < iterations; step++) {
      const cooling = 1 - step / (iterations + 1);
      for (let i = 0; i < count; i++) {
        const a = nodes[i];
        for (let j = i + 1; j < count; j++) {
          const b = nodes[j];
          let dx = a.x - b.x;
          let dy = a.y - b.y;
          let dist = Math.sqrt(dx * dx + dy * dy);
          if (dist < 0.01) {
            dx = 0.1;
            dy = 0.1;
            dist = 0.14;
          }
          if (dist > k * 2.6) continue;
          const force = (k * k) / dist * 0.018 * cooling;
          const fx = dx / dist * force;
          const fy = dy / dist * force;
          a.vx += fx;
          a.vy += fy;
          b.vx -= fx;
          b.vy -= fy;
        }
      }
      for (const link of this.viewLinks) {
        const a = nodes[link.from];
        const b = nodes[link.to];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.max(0.1, Math.sqrt(dx * dx + dy * dy));
        const force = (dist - k) * 0.05 * cooling;
        const fx = dx / dist * force;
        const fy = dy / dist * force;
        a.vx += fx;
        a.vy += fy;
        b.vx -= fx;
        b.vy -= fy;
      }
      const cx = w / 2;
      const cy = h / 2;
      for (const node of nodes) {
        node.vx += (cx - node.x) * 0.004;
        node.vy += (cy - node.y) * 0.004;
        node.vx *= 0.82;
        node.vy *= 0.82;
        node.x += Math.max(-18, Math.min(18, node.vx));
        node.y += Math.max(-18, Math.min(18, node.vy));
        node.x = Math.max(24, Math.min(w - 24, node.x));
        node.y = Math.max(24, Math.min(h - 24, node.y));
      }
    }
  }

  build() {
    Column() {
      Scroll() {
        Column({ space: 12 }) {
          Row() {
            Column({ space: 4 }) {
              Text('关系图谱')
                .fontSize(25)
                .fontWeight(650)
                .fontColor(T.ink(this.dark))
              Text(this.sourceLabel + ' · ' + this.nodeCount.toString() + ' 节点 · ' +
                this.edgeCount.toString() + ' 条连线')
                .fontSize(FS.small)
                .fontColor(T.ink2(this.dark))
            }
            .alignItems(HorizontalAlign.Start)
            .layoutWeight(1)
            AppButton({
              label: this.hideRaw ? '显示原始资料' : '隐藏原始资料',
              kind: 'secondary',
              onTap: (): void => {
                this.hideRaw = !this.hideRaw;
                this.applyFilter();
                this.layout();
                this.draw();
              }
            })
          }
          .width('100%')

          if (this.loading) {
            LoadingRow({ text: '正在整理关系…' })
          } else if (this.error !== '') {
            Text(this.error)
              .fontSize(FS.small)
              .fontColor(T.danger(this.dark))
              .backgroundColor(T.dangerSoft(this.dark))
              .borderRadius(R.control)
              .padding(S.sm)
              .width('100%')
          } else if (this.nodeCount === 0) {
            EmptyState({
              icon: 'graph',
              title: '还没有可展示的关系',
              detail: '页面之间用 [[双链]] 关联后，这里会画出知识网络。'
            })
          } else {
            Stack({ alignContent: Alignment.TopEnd }) {
              Canvas(this.ctx)
                .width('100%')
                .height(430)
                .backgroundColor(T.pane(this.dark))
                .borderRadius(R.card)
                .border({ width: 1, color: T.rule(this.dark) })
                .onReady((): void => {
                  this.canvasReady = true;
                  this.draw();
                })
                .onAreaChange((oldValue: Area, newValue: Area): void => {
                  const w = Number(newValue.width);
                  const h = Number(newValue.height);
                  if (w > 0 && Math.abs(w - this.canvasWidth) > 1) {
                    this.canvasWidth = w;
                    this.layout();
                    this.draw();
                  }
                  if (h > 0 && Math.abs(h - this.canvasHeight) > 1) {
                    this.canvasHeight = h;
                  }
                })
                .onClick((event: ClickEvent): void => {
                  this.hitTest(event.x, event.y);
                })

              Row({ space: 6 }) {
                AppButton({
                  label: '重新布局',
                  kind: 'secondary',
                  onTap: (): void => {
                    this.layout();
                    this.draw();
                  }
                })
              }
              .padding({ right: 8, top: 8 })
            }
            .width('100%')

            Row({ space: 14 }) {
              this.legend(T.clay(this.dark), '客户')
              this.legend(T.slate(this.dark), '概念')
              this.legend(T.pine(this.dark), '人物/组织')
              this.legend(T.warn(this.dark), '项目')
              this.legend(T.danger(this.dark), '死链')
            }
            .width('100%')

            if (this.truncated) {
              Text('节点较多，当前只展示关系最密的一部分；点节点可打开页面继续下钻。')
                .fontSize(FS.caption)
                .fontColor(T.ink3(this.dark))
                .width('100%')
            }

            Row({ space: 6 }) {
              AppIcon({ name: 'info', iconSize: 14, color: T.ink3(this.dark), weight: 1.6 })
              Text(this.mode === 'member'
                ? '成员端展示本机同步到的页面关系；中枢全库视图在桌面端浏览。'
                : '节点大小按字数，连线表示页面间的 [[双链]]；点节点打开页面。')
                .fontSize(FS.caption)
                .fontColor(T.ink3(this.dark))
                .lineHeight(17)
                .layoutWeight(1)
            }
            .width('100%')
            .alignItems(VerticalAlign.Top)
          }
          Column().height(24)
        }
        .width('100%')
        .padding({ left: S.lg, right: S.lg, top: S.lg })
      }
      .layoutWeight(1)
      .width('100%')
      .align(Alignment.Top)
      .scrollBar(BarState.Off)
    }
    .width('100%')
    .height('100%')
  }

  @Builder
  legend(color: string, label: string): void {
    Row({ space: 5 }) {
      Column().width(8).height(8).borderRadius(4).backgroundColor(color)
      Text(label).fontSize(FS.caption).fontColor(T.ink3(this.dark))
    }
  }

  private draw(): void {
    if (!this.canvasReady) return;
    const w = this.canvasWidth;
    const h = this.canvasHeight;
    this.ctx.clearRect(0, 0, w, h);
    this.ctx.fillStyle = T.pane(this.dark);
    this.ctx.fillRect(0, 0, w, h);

    for (const link of this.viewLinks) {
      const a = this.viewNodes[link.from];
      const b = this.viewNodes[link.to];
      if (a === undefined || b === undefined) continue;
      this.ctx.beginPath();
      if (a.group === 'dead' || b.group === 'dead') {
        this.ctx.strokeStyle = T.danger(this.dark);
        this.ctx.setLineDash([3, 3]);
      } else if (link.label !== '') {
        this.ctx.strokeStyle = T.rule2(this.dark);
        this.ctx.setLineDash([2, 2]);
      } else {
        this.ctx.strokeStyle = T.rule2(this.dark);
        this.ctx.setLineDash([]);
      }
      this.ctx.lineWidth = 1;
      this.ctx.moveTo(this.offsetX(a.x), this.offsetY(a.y));
      this.ctx.lineTo(this.offsetX(b.x), this.offsetY(b.y));
      this.ctx.stroke();
    }
    this.ctx.setLineDash([]);

    const labeled: GraphPos[] = [];
    for (const node of this.viewNodes) {
      if (node.label !== '') labeled.push(node);
    }
    labeled.sort((a: GraphPos, b: GraphPos): number => b.degree - a.degree);
    const labelLimit = Math.min(14, labeled.length);
    for (let i = 0; i < this.viewNodes.length; i++) {
      const node = this.viewNodes[i];
      const x = this.offsetX(node.x);
      const y = this.offsetY(node.y);
      const color = this.colorOf(node);
      this.ctx.beginPath();
      this.ctx.arc(x, y, node.radius, 0, Math.PI * 2);
      if (node.group === 'dead') {
        this.ctx.strokeStyle = color;
        this.ctx.lineWidth = 1.4;
        this.ctx.stroke();
      } else {
        this.ctx.fillStyle = color;
        this.ctx.fill();
        if (node.raw) {
          this.ctx.strokeStyle = T.ink3(this.dark);
          this.ctx.lineWidth = 0.8;
          this.ctx.stroke();
        }
      }
    }
    this.ctx.font = '10px sans-serif';
    this.ctx.fillStyle = T.ink2(this.dark);
    this.ctx.textAlign = 'center';
    for (let i = 0; i < labelLimit; i++) {
      const node = labeled[i];
      const x = this.offsetX(node.x);
      const y = this.offsetY(node.y) + node.radius + 12;
      this.ctx.fillText(this.shortLabel(node.label, 8), x, y);
    }
  }

  private offsetX(value: number): number {
    return value;
  }

  private offsetY(value: number): number {
    return value;
  }

  private colorOf(node: GraphPos): string {
    if (node.group === 'dead') return T.danger(this.dark);
    if (node.group === 'customer') return T.clay(this.dark);
    if (node.group === 'concept') return T.slate(this.dark);
    if (node.group === 'person' || node.group === 'org') return T.pine(this.dark);
    if (node.group === 'project') return T.warn(this.dark);
    if (node.group === 'raw-file') return T.clayDeep(this.dark);
    return T.ink3(this.dark);
  }

  private shortLabel(value: string, max: number): string {
    return value.length > max ? value.substring(0, max) + '…' : value;
  }

  private hitTest(x: number, y: number): void {
    let best: GraphPos | null = null;
    let bestDistance = 22;
    for (const node of this.viewNodes) {
      const dx = this.offsetX(node.x) - x;
      const dy = this.offsetY(node.y) - y;
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (dist < bestDistance) {
        bestDistance = dist;
        best = node;
      }
    }
    if (best === null) return;
    if (best.group === 'dead') {
      UI.toast('死链：' + best.label);
      return;
    }
    if (best.id.startsWith('ent:')) {
      UI.toast('实体：' + best.label);
      return;
    }
    Nav.openPage(best.id);
  }
}
