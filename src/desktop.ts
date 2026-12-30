import { Message, sessionBus, type MessageBus } from "dbus-next";
import { warn } from "./log.ts";

export interface CommandResult {
  readonly code: number;
  readonly output: string;
  readonly errors: string;
}

/** Runs a command to completion. Resolves to null when it cannot start or exceeds its timeout. */
export type Command = (argv: string[], timeout?: number, stdin?: Uint8Array) => Promise<CommandResult | null>;

/** An input method engine that composes keystrokes, such as Rime or Pinyin. */
export interface InputMethod {
  active(): Promise<boolean>;
  setActive(active: boolean): Promise<void>;
}

export interface DesktopPort {
  locked(): Promise<boolean>;
  /** Types text at the current cursor position. Rejects when the text could not be typed completely. */
  type(text: string): Promise<void>;
}

export const command: Command = async (argv, timeout = 1000, stdin) => {
  const signal = AbortSignal.timeout(timeout);
  let child;
  try {
    child = Bun.spawn(argv, { stdin: stdin ?? "ignore", stdout: "pipe", stderr: "pipe", signal });
  } catch {
    return null;
  }
  const [code, output, errors] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
  return signal.aborted ? null : { code, output: output.trim(), errors: errors.trim() };
};

function describe(error: unknown): string {
  const { message, type } = error as Partial<Error> & { type?: string };
  return message || type || String(error);
}

// Simulated typing maps every character to a keyboard symbol. Control characters would press
// keys such as Enter or Tab, and symbols beyond the Basic Multilingual Plane have no keyboard symbol.
export function typeable(text: string): string {
  return text.replace(/[\p{C}\u{10000}-\u{10ffff}]/gu, "");
}

// wtype numbers the distinct characters of one invocation as key 1, key 2 and so on. Measured
// in a Chromium text field: key 14 acts as Backspace unless its symbol is ASCII, which deleted
// a character of every Chinese sentence with fourteen or more distinct ones. An invocation
// therefore never reaches that key, whatever the application is made of.
const KEYS_PER_INVOCATION = 13;

/** Consecutive pieces of `text`, none with more distinct characters than one invocation may type. */
export function pieces(text: string): string[] {
  const result: string[] = [];
  let seen = new Set<string>();
  let current = "";
  for (const character of text) {
    if (!seen.has(character) && seen.size === KEYS_PER_INVOCATION) {
      result.push(current);
      current = "";
      seen = new Set();
    }
    seen.add(character);
    current += character;
  }
  if (current) result.push(current);
  return result;
}

/** The session counts as locked unless Hyprland explicitly reports that it is not. */
export async function isLocked(run: Command = command): Promise<boolean> {
  return (await run(["hyprctl", "locked"]))?.output !== "false";
}

/**
 * Types text through a virtual keyboard, which an active input method engine would otherwise
 * intercept: Rime and Pinyin turn simulated Latin letters into candidates. The engine is paused
 * for the duration of the keystrokes and resumed afterwards.
 */
export async function typeText(text: string, method: InputMethod, run: Command = command,
  log: (message: string) => void = warn): Promise<void> {
  const typed = typeable(text);
  if (!typed) return;
  let active = false;
  try {
    active = await method.active();
    if (active) await method.setActive(false);
  } catch (cause) {
    // Text without Latin letters is still typed correctly, so keep going and explain the risk.
    log(`${active ? "无法暂时停用" : "无法查询"}输入法${active ? "" : "状态"}，英文和数字可能被输入法改写：${describe(cause)}`);
  }
  try {
    for (const piece of pieces(typed)) {
      // The text goes through stdin: as an argument, a leading "-" would be read as an option.
      const result = await run(["wtype", "-"], 2000 + 25 * piece.length, new TextEncoder().encode(piece));
      if (!result || result.code !== 0) {
        throw new Error(["模拟键盘没有完成输入", result?.errors].filter(Boolean).join("："));
      }
    }
  } finally {
    if (active) {
      await method.setActive(true).catch((cause: unknown) =>
        log(`无法恢复输入法的激活状态，请手动重新打开输入法：${describe(cause)}`));
    }
  }
}

const FCITX = ["org.fcitx.Fcitx5", "/controller"] as const;
const CONTROLLER = "org.fcitx.Fcitx.Controller1";
const FCITX_ACTIVE = 2;
const ABSENT = new Set(["org.freedesktop.DBus.Error.NameHasNoOwner", "org.freedesktop.DBus.Error.ServiceUnknown"]);

function request<T>(bus: MessageBus, member: string, timeout = 500): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("D-Bus 请求超时")), timeout);
    bus.call(new Message({ destination: FCITX[0], path: FCITX[1], interface: CONTROLLER, member })).then(
      (message) => { clearTimeout(timer); resolve(message?.body[0] as T); },
      (error: unknown) => { clearTimeout(timer); reject(error); },
    );
  });
}

/** Fcitx5 keeps the activation state per application, so pausing and resuming concern the focused application. */
export function fcitx(bus: MessageBus): InputMethod {
  return {
    async active() {
      try {
        return await request<number>(bus, "State") === FCITX_ACTIVE;
      } catch (error) {
        // Without Fcitx5 there is no engine to pause.
        if (ABSENT.has((error as { type?: string }).type ?? "")) return false;
        throw error;
      }
    },
    setActive(active) {
      return request<void>(bus, active ? "Activate" : "Deactivate");
    },
  };
}

export class Desktop implements DesktopPort {
  private constructor(private readonly session: MessageBus, private readonly method: InputMethod) {}

  static async create(): Promise<Desktop> {
    for (const executable of ["hyprctl", "wtype"]) {
      if (!Bun.which(executable)) throw new Error(`缺少命令 ${executable}`);
    }
    const state = (await command(["hyprctl", "locked"]))?.output;
    if (state !== "false" && state !== "true") throw new Error("无法连接当前 Hyprland 会话。");
    const session = sessionBus();
    session.on("error", () => {});
    return new Desktop(session, fcitx(session));
  }

  close(): void {
    this.session.disconnect();
  }

  locked(): Promise<boolean> {
    return isLocked();
  }

  type(text: string): Promise<void> {
    return typeText(text, this.method);
  }
}
