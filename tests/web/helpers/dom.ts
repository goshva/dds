/**
 * FE-4.4.4.1: минимальный DOM-фейк для проверки реальных делегированных событий Shop Selector.
 *
 * Поддерживает ровно те возможности, которые использует приложение:
 * `closest`/`contains`/`querySelector`, `outerHTML`/`innerHTML`, `setAttribute`/`textContent`,
 * `remove`, `classList.toggle` и `value` поля ввода.
 */
export class FakeDom {
  readonly tag: string;
  readonly attrs: Record<string, string>;
  children: FakeDom[] = [];
  parent: FakeDom | null = null;
  #text: string;

  constructor(tag = "div", attrs: Record<string, string> = {}, text = "") {
    this.tag = tag;
    this.attrs = { ...attrs };
    this.#text = text;
  }

  get id(): string { return this.attrs.id ?? ""; }
  get className(): string { return this.attrs.class ?? ""; }
  get value(): string { return this.attrs.value ?? ""; }
  set value(next: string) { this.attrs.value = next; }

  get textContent(): string {
    return this.children.length > 0 ? this.children.map((child) => child.textContent).join("") : this.#text;
  }
  set textContent(next: string) { this.children = []; this.#text = next; }

  get innerHTML(): string { return this.children.map(serialize).join(""); }
  set innerHTML(html: string) {
    this.children = [];
    for (const node of parseHtml(html)) this.append(node);
  }

  get outerHTML(): string { return serialize(this); }
  set outerHTML(html: string) {
    const [first] = parseHtml(html);
    if (!first || !this.parent) return;
    const index = this.parent.children.indexOf(this);
    if (index === -1) return;
    first.parent = this.parent;
    this.parent.children[index] = first;
  }

  append(child: FakeDom): FakeDom {
    child.parent = this;
    this.children.push(child);
    return child;
  }

  setAttribute(name: string, value: string): void { this.attrs[name] = value; }
  getAttribute(name: string): string | null { return name in this.attrs ? this.attrs[name] : null; }
  hasAttribute(name: string): boolean { return name in this.attrs; }

  remove(): void {
    if (!this.parent) return;
    const index = this.parent.children.indexOf(this);
    if (index !== -1) this.parent.children.splice(index, 1);
  }

  contains(node: FakeDom | null): boolean {
    for (let current = node; current; current = current.parent) if (current === this) return true;
    return false;
  }

  closest(selector: string): FakeDom | null {
    for (let current: FakeDom | null = this; current; current = current.parent) if (current.matches(selector)) return current;
    return null;
  }

  querySelector(selector: string): FakeDom | null {
    for (const child of this.children) {
      if (child.matches(selector)) return child;
      const nested = child.querySelector(selector);
      if (nested) return nested;
    }
    return null;
  }

  querySelectorAll(selector: string): FakeDom[] {
    const found: FakeDom[] = [];
    for (const child of this.children) {
      if (child.matches(selector)) found.push(child);
      found.push(...child.querySelectorAll(selector));
    }
    return found;
  }

  get classList() {
    const self = this;
    const names = (): string[] => self.className.split(/\s+/).filter((name) => name !== "");
    return {
      contains: (name: string) => names().includes(name),
      add: (name: string) => { if (!names().includes(name)) self.attrs.class = [...names(), name].join(" "); },
      remove: (name: string) => { self.attrs.class = names().filter((item) => item !== name).join(" "); },
      toggle: (name: string) => { if (names().includes(name)) self.classList.remove(name); else self.classList.add(name); },
    };
  }

  matches(selector: string): boolean {
    return selector.split(",").some((part) => this.matchesSimple(part.trim()));
  }

  private matchesSimple(selector: string): boolean {
    if (selector === "") return false;
    const tag = /^([a-zA-Z][\w-]*)/.exec(selector);
    if (tag && this.tag !== tag[1]) return false;
    const classes = selector.match(/\.([\w-]+)/g) ?? [];
    for (const item of classes) if (!this.className.split(/\s+/).includes(item.slice(1))) return false;
    const id = /#([\w-]+)/.exec(selector);
    if (id && this.id !== id[1]) return false;
    for (const attr of selector.match(/\[([^\]]+)\]/g) ?? []) {
      const [name, raw] = attr.slice(1, -1).split("=");
      if (!(name in this.attrs)) return false;
      if (raw !== undefined && this.attrs[name] !== raw.replace(/^["']|["']$/g, "")) return false;
    }
    return true;
  }
}

/** Разбор простой разметки компонентов DSS: теги, атрибуты, текст; без комментариев и скриптов. */
export function parseHtml(html: string): FakeDom[] {
  const root = new FakeDom("#root");
  const stack: FakeDom[] = [root];
  const token = /<\/?([a-zA-Z][\w-]*)((?:\s+[\w:-]+(?:="[^"]*")?)*)\s*\/?>|([^<]+)/g;
  let match: RegExpExecArray | null;
  while ((match = token.exec(html)) !== null) {
    const [full, tagName, attrText, text] = match;
    if (text !== undefined) {
      if (text.trim() !== "") stack[stack.length - 1].append(new FakeDom("#text", {}, text));
      continue;
    }
    if (full.startsWith("</")) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const attrs: Record<string, string> = {};
    const attrRe = /([\w:-]+)(?:="([^"]*)")?/g;
    let attr: RegExpExecArray | null;
    while ((attr = attrRe.exec(attrText ?? "")) !== null) if (attr[1]) attrs[attr[1]] = attr[2] ?? "";
    const node = new FakeDom(tagName, attrs);
    stack[stack.length - 1].append(node);
    const selfClosing = full.endsWith("/>") || ["input", "br", "img", "hr", "meta", "link"].includes(tagName);
    if (!selfClosing) stack.push(node);
  }
  return root.children;
}

function serialize(node: FakeDom): string {
  if (node.tag === "#text") return node.textContent;
  const attrs = Object.entries(node.attrs).map(([name, value]) => (value === "" ? ` ${name}` : ` ${name}="${value}"`)).join("");
  return `<${node.tag}${attrs}>${node.children.map(serialize).join("")}</${node.tag}>`;
}
