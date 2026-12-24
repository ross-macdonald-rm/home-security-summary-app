/** Just enough of a browser to build the page and read it back. It has no layout, so sizes and looks are checked by eye. */
export class Node_ {
  attrs: Record<string, string> = {}
  kids: Array<Node_ | string> = []
  style: Record<string, string> = {}
  on: Record<string, (e: unknown) => void> = {}
  hidden = false
  disabled = false
  clientWidth = 0
  scrollTop = 0
  classList = { toggle: () => undefined }
  constructor(readonly tag: string) {}
  setAttribute(k: string, v: string) {
    this.attrs[k] = String(v)
    if (k === 'hidden') this.hidden = true
  }
  removeAttribute(k: string) { Reflect.deleteProperty(this.attrs, k) }
  addEventListener(k: string, f: (e: unknown) => void) { this.on[k] = f }
  append(...kids: Array<Node_ | string | number>) { this.kids.push(...kids.map((k) => (k instanceof Node_ ? k : String(k)))) }
  replaceChildren(...kids: Array<Node_ | string>) { this.kids = []; this.append(...kids) }
  remove() { this.hidden = true }
  focus() { /* nothing to focus */ }
  showModal() { this.attrs['open'] = '' }
  set textContent(t: string) { this.kids = [t] }
  get text(): string { return this.kids.map((k) => (typeof k === 'string' ? k : k.hidden ? '' : `${k.text}${['span', 'strong', 'a'].includes(k.tag) ? '' : ' '}`)).join('').replace(/\s+/g, ' ') }
  all(match: (n: Node_) => boolean): Node_[] { return this.kids.flatMap((k) => (typeof k === 'string' ? [] : [...(match(k) ? [k] : []), ...k.all(match)])) }
  tagged(tag: string) { return this.all((n) => n.tag === tag) }
  classed(name: string) { return this.all((n) => (n.attrs['class'] ?? '').split(' ').includes(name)) }
  id(id: string): Node_ | undefined { return this.all((n) => n.attrs['id'] === id)[0] }
}

/** Loads the real page script. `document` exists only once it has loaded, so that nothing starts by itself. */
export async function loadPage() {
  const file = '../../assets/dashboard/app.js'
  const app = (await import(file)) as {
    page: (d: unknown, now?: number) => Node_[]
    headline: (d: unknown, now: number) => string
    gaps: (spans: unknown) => Array<{ from: number; to: number; kind: string }>
    clusters: (events: Array<{ x: number }>, width: number) => Array<Array<{ x: number }>>
    position: (e: { at?: number; time: string; exact?: string }, hours: string) => number
    labelSide: (px: number, width: number, taken: number[][]) => number
    nightName: (title: string) => string
    scaleTop: (max: number) => number
    start: () => Promise<void>
  }
  const byId = new Map<string, Node_>()
  const document = { createElement: (t: string) => new Node_(t), createElementNS: (_: string, t: string) => new Node_(t), getElementById: (id: string) => byId.get(id) ?? null, activeElement: null }
  Object.assign(globalThis, { document, ResizeObserver: class { observe() { /* no layout */ } } })
  const render = (d: unknown, now?: number) => {
    const root = new Node_('root')
    root.append(...app.page(d, now))
    return root
  }
  return { ...app, render, byId }
}
