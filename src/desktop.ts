import { Message, sessionBus, type MessageBus, type Variant } from "dbus-next";

export interface Window {
  readonly address: string;
  readonly title: string;
  readonly app: string;
  readonly pid: number;
}

export interface Target {
  readonly address: string;
  readonly pid: number;
  readonly destination: string;
  readonly path: string;
}

export class InsertionUncertain extends Error {}

type Ref = readonly [destination: string, path: string];
type Node = { ref: Ref; parent: Ref; interfaces: string[]; name: string; role: number; states: number[] };
type CacheItem = [Ref, Ref, Ref, number, number, string[], string, number, string, number[]];

const ROOT = "/org/a11y/atspi/accessible/root";
const REGISTRY = ["org.a11y.atspi.Registry", ROOT] as const;
const DBUS = ["org.freedesktop.DBus", "/org/freedesktop/DBus"] as const;
const ACCESSIBLE = "org.a11y.atspi.Accessible";
const APPLICATION = "org.a11y.atspi.Application";
const TEXT = "org.a11y.atspi.Text";
const EDITABLE_TEXT = "org.a11y.atspi.EditableText";
const COMPONENT = "org.a11y.atspi.Component";
const COLLECTION = "org.a11y.atspi.Collection";
const ADDRESS = /^0x[0-9a-f]+$/iu;

// AT-SPI wire values from atspi-constants.h.
const State = {
  Active: 1, Defunct: 6, Editable: 7, Focusable: 11, Focused: 12,
  Sensitive: 24, Showing: 25, Visible: 30, ReadOnly: 43,
} as const;
const Role = { Password: 40 } as const;
const LABELLED_BY = 2;
const CHROMIUM_APPS = /^(?:google-chrome|chromium|brave-browser|microsoft-edge)$/iu;

function hasState(states: number[], state: number): boolean {
  return Boolean((states[state >>> 5] ?? 0) & (1 << (state & 31)));
}

function validRef([destination, path]: Ref): boolean {
  return Boolean(destination && path !== "/org/a11y/atspi/null");
}

export function cachedMatches(root: Node, cache: CacheItem[], wanted: number[]): Node[] | null {
  const children = new Map<string, Node[]>();
  const childCounts = new Map<string, number>();
  for (const item of cache) {
    // Older bridges use a different tuple layout. Walk the tree in that case.
    if (item.length !== 10) continue;
    const [ref, , parent, , count, interfaces, name, role, , states] = item;
    if (!validRef(ref)) continue;
    childCounts.set(ref.join(" "), count);
    const key = parent.join(" ");
    const siblings = children.get(key) ?? [];
    siblings.push({ ref, parent, name, role, states, interfaces });
    children.set(key, siblings);
  }

  const queue = [root];
  const seen = new Set<string>();
  const matches = [];
  for (let index = 0; index < queue.length; index++) {
    const node = queue[index]!;
    const key = node.ref.join(" ");
    if (seen.has(key)) continue;
    seen.add(key);
    const cachedChildren = children.get(key) ?? [];
    // Toolkits can cache a container before any of its descendants are queried.
    if (childCounts.get(key) !== cachedChildren.length) return null;
    if (wanted.every((state) => hasState(node.states, state))) matches.push(node);
    for (const child of cachedChildren) queue.push(child);
  }
  return matches;
}

function sameWindow(a: Window | null, b: { address: string; pid: number }): boolean {
  return a !== null && a.address === b.address && a.pid === b.pid;
}

function sameTarget(a: Target | null, b: Target): boolean {
  return a !== null && a.address === b.address && a.pid === b.pid &&
    a.destination === b.destination && a.path === b.path;
}

function targetFor(window: Window, [destination, path]: Ref): Target {
  return { address: window.address, pid: window.pid, destination, path };
}

function editable(node: Node, focused: boolean): boolean {
  const required = [State.Editable, State.Sensitive,
    focused ? State.Showing : State.Visible, focused ? State.Focused : State.Focusable];
  return node.role !== Role.Password && !hasState(node.states, State.Defunct) &&
    !hasState(node.states, State.ReadOnly) && required.every((state) => hasState(node.states, state)) &&
    node.interfaces.includes(TEXT);
}

function labelKey(label: string): string {
  return label.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

export function matchField<T>(fields: readonly { field: T; labels: string[] }[], name: string, app = ""): T | null {
  const key = labelKey(name);
  if (!key) return null;
  const exact = [];
  const aliased = [];
  const partial = [];
  const browser = /^(?:google-chrome|chromium|firefox|brave-browser|microsoft-edge)$/iu.test(app);
  const addressBar = browser && /^(?:地址栏|地址欄)$/u.test(key);
  for (const { field, labels } of fields) {
    const normalized = labels.map(labelKey);
    if (normalized.includes(key)) exact.push(field);
    else if (addressBar && normalized.some((label) => /^(?:地址和搜索栏|地址和搜尋列|addressandsearchbar|addressbar|searchwith.+orenteraddress)$/u.test(label))) {
      aliased.push(field);
    }
    else if (normalized.some((label) => label.includes(key))) partial.push(field);
  }
  const matches = exact.length ? exact : aliased.length ? aliased : partial;
  return matches.length === 1 ? matches[0]! : null;
}

export function insertionLength(toolkit: string, version: string, text: string): number | null {
  if (toolkit.toLowerCase().startsWith("qt")) return text.length;
  if (/^gtk\+?$/iu.test(toolkit)) {
    if (version.startsWith("4.")) return Array.from(text).length;
    if (version.startsWith("3.")) return Buffer.byteLength(text);
  }
  return /^[\x01-\x7f]*$/u.test(text) ? text.length : null;
}

async function run(argv: string[], timeout = 1000, stdin?: Uint8Array): Promise<string | null> {
  try {
    const child = Bun.spawn(argv, { stdin: stdin ?? "ignore", stdout: "pipe", stderr: "ignore", signal: AbortSignal.timeout(timeout) });
    const [code, output] = await Promise.all([child.exited, child.stdout.text()]);
    return code === 0 ? output.trim() : null;
  } catch {
    return null;
  }
}

async function call<T>(bus: MessageBus, [destination, path]: Ref, iface: string, member: string,
  signature = "", body: unknown[] = [], timeout = 500): Promise<T> {
  const response = await new Promise<Message | null>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("D-Bus 请求超时")), timeout);
    bus.call(new Message({ destination, path, interface: iface, member, signature, body })).then(
      (message) => { clearTimeout(timer); resolve(message); },
      (error: unknown) => { clearTimeout(timer); reject(error); },
    );
  });
  if (response === null) throw new Error("D-Bus 未回复");
  return response.body[0] as T;
}

function asWindow(value: unknown): Window | null {
  if (!value || typeof value !== "object" || !("address" in value) ||
      typeof value.address !== "string" || !ADDRESS.test(value.address) || value.address === "0x0" ||
      !("pid" in value) || typeof value.pid !== "number" || value.pid <= 0) return null;
  return {
    address: value.address, pid: value.pid,
    title: "title" in value && typeof value.title === "string" ? value.title : "",
    app: "class" in value && typeof value.class === "string" ? value.class : "",
  };
}

async function hyprlandJson(command: string): Promise<unknown> {
  const output = await run(["hyprctl", "-j", command]);
  try { return output === null ? null : JSON.parse(output); } catch { return null; }
}

export class Desktop {
  private constructor(private readonly bus: MessageBus, private readonly luaDispatch: boolean) {}

  static async create(): Promise<Desktop> {
    for (const executable of ["hyprctl", "notify-send", "wtype"]) {
      if (!Bun.which(executable)) throw new Error(`缺少命令 ${executable}`);
    }
    const [lock, lua] = await Promise.all([
      run(["hyprctl", "locked"]),
      run(["hyprctl", "repl", "type(hl.dsp.focus)"]),
    ]);
    if (lock !== "false" && lock !== "true") throw new Error("无法连接当前 Hyprland 会话。");

    const session = sessionBus();
    session.on("error", () => {});
    let address: string;
    try {
      address = await call<string>(session, ["org.a11y.Bus", "/org/a11y/bus"],
        "org.a11y.Bus", "GetAddress", "", [], 1500);
    } catch (cause) {
      throw new Error("无法连接 AT-SPI 无障碍总线。请检查 at-spi2-core 是否已安装。", { cause });
    } finally {
      session.disconnect();
    }

    const bus = sessionBus({ busAddress: address });
    bus.on("error", () => {});
    try {
      await call<Ref[]>(bus, REGISTRY, ACCESSIBLE, "GetChildren", "", [], 1500);
      return new Desktop(bus, lua === "function");
    } catch (cause) {
      bus.disconnect();
      throw new Error("无法读取 AT-SPI 无障碍注册表。", { cause });
    }
  }

  close(): void {
    this.bus.disconnect();
  }

  async locked(): Promise<boolean> {
    return await run(["hyprctl", "locked"]) !== "false";
  }

  private async activeWindow(): Promise<Window | null> {
    return await this.locked() ? null : asWindow(await hyprlandJson("activewindow"));
  }

  async windows(): Promise<Window[]> {
    if (await this.locked()) return [];
    const data = await hyprlandJson("clients");
    if (!Array.isArray(data)) return [];
    return data.flatMap((item) => {
      const window = item?.mapped && !item.hidden ? asWindow(item) : null;
      return window ? [window] : [];
    });
  }

  private async getProperty<T>(ref: Ref, iface: string, name: string): Promise<T> {
    const property = await call<Variant<T>>(this.bus, ref, "org.freedesktop.DBus.Properties", "Get", "ss", [iface, name]);
    return property.value;
  }

  private async nodes(refs: Ref[], parent: Ref): Promise<Node[]> {
    return Promise.all(refs.filter(validRef).map(async (ref) => {
      const [name, states, role, interfaces] = await Promise.all([
        this.getProperty<string>(ref, ACCESSIBLE, "Name"),
        call<number[]>(this.bus, ref, ACCESSIBLE, "GetState"),
        call<number>(this.bus, ref, ACCESSIBLE, "GetRole"),
        call<string[]>(this.bus, ref, ACCESSIBLE, "GetInterfaces"),
      ]);
      return { ref, parent, name, states, role, interfaces };
    }));
  }

  private async root(window: Window): Promise<Node | null> {
    const refs = await call<Ref[]>(this.bus, REGISTRY, ACCESSIBLE, "GetChildren");
    const matches = await Promise.all(refs.filter(validRef).map(async (ref) => {
      const pid = await call<number>(this.bus, DBUS, DBUS[0], "GetConnectionUnixProcessID", "s", [ref[0]])
        .catch(() => null);
      return pid === window.pid ? ref : null;
    }));
    const roots = (await Promise.all(matches.flatMap((app) => app ? [
      call<Ref[]>(this.bus, app, ACCESSIBLE, "GetChildren").then((children) => this.nodes(children, app)),
    ] : []))).flat();
    const titled = roots.filter((node) => window.title && node.name === window.title);
    if (titled.length === 1) return titled[0]!;
    const active = (titled.length ? titled : roots).filter((node) => hasState(node.states, State.Active));
    return active.length === 1 ? active[0]! : null;
  }

  private async subtree(root: Node, wanted: number[]): Promise<Node[]> {
    if (root.interfaces.includes(COLLECTION)) {
      const states = [0, 0];
      for (const state of wanted) states[state >>> 5]! |= 1 << (state & 31);
      const all = 1;
      const rule = [states, all, {}, all, [], all, [], all, false];
      const matches = await call<Ref[]>(this.bus, root.ref, COLLECTION, "GetMatches", "(aiia{ss}iaiiasib)uib",
        [rule, 1, 0, true]).catch(() => null);
      if (matches?.length) return this.nodes(matches, root.ref);
    }

    const cache = await call<CacheItem[]>(this.bus, [root.ref[0], "/org/a11y/atspi/cache"],
      "org.a11y.atspi.Cache", "GetItems").catch(() => []);
    const cached = cachedMatches(root, cache, wanted);
    if (cached !== null) return cached;

    let level = [root];
    const matches: Node[] = [];
    const seen = new Set<string>();
    const deadline = performance.now() + 400;
    while (level.length) {
      if (seen.size + level.length > 800 || performance.now() > deadline) return [];
      const next = await Promise.all(level.flatMap((node) => {
        const key = node.ref.join(" ");
        if (seen.has(key)) return [];
        seen.add(key);
        if (wanted.every((state) => hasState(node.states, state))) matches.push(node);
        return [call<Ref[]>(this.bus, node.ref, ACCESSIBLE, "GetChildren")
          .then((children) => ({ children, parent: node.ref }))];
      }));
      if (seen.size + next.reduce((count, branch) => count + branch.children.length, 0) > 800) return [];
      level = (await Promise.all(next.map(({ children, parent }) => this.nodes(children, parent)))).flat();
    }
    return matches;
  }

  async current(): Promise<Target | null> {
    const window = await this.activeWindow();
    if (window === null) return null;
    try {
      const root = await this.root(window);
      if (root === null) return null;
      const fields = (await this.subtree(root, [State.Focused, State.Editable])).filter((node) => editable(node, true));
      let chosen = fields.length === 1 ? fields[0] : undefined;
      if (fields.length > 1 && CHROMIUM_APPS.test(window.app)) {
        // Chromium can keep the webpage field focused in its separate accessibility tree.
        const omniboxes = (await Promise.all(fields.map(async (field) => ({
          field, attrs: await call<Record<string, string>>(this.bus, field.ref, ACCESSIBLE, "GetAttributes"),
        })))).filter(({ attrs }) => attrs.class === "OmniboxViewViews" && !attrs.tag);
        if (omniboxes.length === 1) chosen = omniboxes[0]!.field;
      }
      if (!chosen) return null;
      const [field] = await this.nodes([chosen.ref], chosen.parent);
      return field && editable(field, true) && sameWindow(await this.activeWindow(), window) ?
        targetFor(window, field.ref) : null;
    } catch {
      return null;
    }
  }

  private async labels(node: Node): Promise<string[]> {
    const [attrs, relations] = await Promise.all([
      call<Record<string, string>>(this.bus, node.ref, ACCESSIBLE, "GetAttributes").catch((): Record<string, string> => ({})),
      call<Array<[number, Ref[]]>>(this.bus, node.ref, ACCESSIBLE, "GetRelationSet").catch(() => []),
    ]);
    const names = await Promise.all(relations.flatMap(([type, refs]) => type === LABELLED_BY ?
      refs.filter(validRef).map((ref) => this.getProperty<string>(ref, ACCESSIBLE, "Name").catch(() => "")) : []));
    return [node.name, attrs["placeholder-text"] ?? "", ...names];
  }

  private async toolkit(ref: Ref): Promise<[string, string]> {
    const app = await call<Ref>(this.bus, ref, ACCESSIBLE, "GetApplication");
    return Promise.all([
      this.getProperty<string>(app, APPLICATION, "ToolkitName").catch(() => ""),
      this.getProperty<string>(app, APPLICATION, "Version").catch(() => ""),
    ]);
  }

  async focus(window: Window, field?: string | null): Promise<Target | null> {
    if (!ADDRESS.test(window.address) || await this.locked()) return null;
    if (!sameWindow(await this.activeWindow(), window)) {
      const address = `address:${window.address}`;
      if (this.luaDispatch) await run(["hyprctl", "dispatch", `hl.dsp.focus({ window = "${address}" })`]);
      else await run(["hyprctl", "dispatch", "focuswindow", address]);
    }

    let focusedWindow = await this.activeWindow();
    if (!sameWindow(focusedWindow, window)) {
      await Bun.sleep(80);
      focusedWindow = await this.activeWindow();
    }
    if (focusedWindow === null || !sameWindow(focusedWindow, window)) return null;
    try {
      if (!field) {
        const current = await this.current();
        if (current !== null && current.address === window.address && current.pid === window.pid) return current;
      }
      const root = await this.root(focusedWindow);
      if (root === null) return null;
      const candidates = (await this.subtree(root, [State.Editable, State.Focusable]))
        .filter((node) => editable(node, false));
      let chosen: Node | null;
      if (field) {
        const labels = await Promise.all(candidates.map(async (candidate) => ({
          field: candidate, labels: await this.labels(candidate),
        })));
        chosen = matchField(labels, field, focusedWindow.app);
      } else {
        chosen = candidates.length === 1 ? candidates[0]! : null;
      }
      if (!chosen || !sameWindow(await this.activeWindow(), window)) return null;
      const target = targetFor(window, chosen.ref);
      if (sameTarget(await this.current(), target)) return target;
      const chromeAttributes = CHROMIUM_APPS.test(window.app) ?
        await call<Record<string, string>>(this.bus, chosen.ref, ACCESSIBLE, "GetAttributes").catch(() => null) : null;
      // Chromium's location shortcut also activates the browser-side keyboard receiver.
      const moved = chromeAttributes?.class === "OmniboxViewViews" && !chromeAttributes.tag ?
        await run(["wtype", "-M", "ctrl", "-k", "l", "-m", "ctrl"]) !== null :
        chosen.interfaces.includes(COMPONENT) &&
          await call<boolean>(this.bus, chosen.ref, COMPONENT, "GrabFocus").catch(() => false);

      if (moved) {
        for (const delay of [0, 65, 150]) {
          if (delay) await Bun.sleep(delay);
          if (sameTarget(await this.current(), target)) return target;
        }
      } else {
        const [toolkit, version] = await this.toolkit(chosen.ref);
        if (/^gtk\+?$/iu.test(toolkit) && version.startsWith("4.")) {
          // GTK4 uses Ctrl+Tab to move focus even from a multiline text control.
          for (let step = 0; step < 8; step++) {
            if (!sameWindow(await this.activeWindow(), window)) return null;
            if (await run(["wtype", "-M", "ctrl", "-k", "Tab", "-m", "ctrl"]) === null) return null;
            await Bun.sleep(55);
            if (sameTarget(await this.current(), target)) return target;
          }
        }
      }
    } catch {
      return null;
    }
    return null;
  }

  async insert(target: Target, text: string): Promise<boolean> {
    if (!text || text.includes("\0") || !sameTarget(await this.current(), target)) return false;
    const ref = [target.destination, target.path] as const;
    let position = 0;
    let before = 0;
    let length = null;
    try {
      const interfaces = await call<string[]>(this.bus, ref, ACCESSIBLE, "GetInterfaces");
      if (interfaces.includes(EDITABLE_TEXT)) {
        const [toolkit, version] = await this.toolkit(ref);
        length = insertionLength(toolkit, version, text);
        if (length !== null) {
          [position, before] = await Promise.all([
            this.getProperty<number>(ref, TEXT, "CaretOffset"),
            this.getProperty<number>(ref, TEXT, "CharacterCount"),
          ]);
          if (position < 0 || position > before) return false;
        }
      }
      if (!sameTarget(await this.current(), target)) return false;
    } catch {
      return false;
    }
    if (length === null) {
      // wtype supports BMP text. Skip control keys and wider code points.
      if (/[\p{C}\u{10000}-\u{10ffff}]/u.test(text)) return false;
      // The empty keysym initializes the Wayland keymap before the first printable key.
      if (await run(["wtype", "-k", "VoidSymbol", "-"], 2000, new TextEncoder().encode(text)) === null) {
        throw new InsertionUncertain("应用未确认写入结果。");
      }
      const after = await this.current();
      if ((after !== null && !sameTarget(after, target)) || !sameWindow(await this.activeWindow(), target)) {
        throw new InsertionUncertain("写入期间输入焦点发生变化。");
      }
      return true;
    }

    try {
      if (!await call<boolean>(this.bus, ref, EDITABLE_TEXT, "InsertText", "isi", [position, text, length])) return false;
    } catch (cause) {
      throw new InsertionUncertain("应用未确认写入结果。", { cause });
    }
    try {
      const [after, caret] = await Promise.all([
        this.getProperty<number>(ref, TEXT, "CharacterCount"),
        this.getProperty<number>(ref, TEXT, "CaretOffset"),
      ]);
      if (after > before && caret === position) {
        await call<boolean>(this.bus, ref, TEXT, "SetCaretOffset", "i", [position + after - before]);
      }
    } catch {
      // Insertion already succeeded. A caret failure must not cause a retry.
    }
    return true;
  }

  async notify(message: string): Promise<void> {
    const body = message.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    if (await run(["notify-send", "--app-name=Wspeaker", "--", "Wspeaker", body]) === null) {
      console.error("无法显示 Wspeaker 桌面通知。");
    }
  }
}
