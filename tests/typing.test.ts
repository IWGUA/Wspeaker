import { expect, test } from "bun:test";
import type { MessageBus } from "dbus-next";
import type { InputMethod } from "../src/desktop.ts";
import { command, fcitx, isLocked, pieces, typeable, typeText, type Command, type CommandResult } from "../src/desktop.ts";

const done: CommandResult = { code: 0, output: "", errors: "" };
const distinct = (text: string) => new Set(text).size;

/** A record of every side effect one typed sentence caused, in order. */
function typist(options: {
  active?: boolean;
  stateError?: Error;
  pauseError?: Error;
  resumeError?: Error;
  result?: CommandResult | null;
  failing?: string;
} = {}) {
  const calls: string[] = [];
  const sent: string[] = [];
  const timeouts: number[] = [];
  const method: InputMethod = {
    async active() {
      calls.push("query");
      if (options.stateError) throw options.stateError;
      return options.active ?? false;
    },
    async setActive(active) {
      calls.push(active ? "resume" : "pause");
      const error = active ? options.resumeError : options.pauseError;
      if (error) throw error;
    },
  };
  const run: Command = async (argv, timeout, stdin) => {
    calls.push(argv.join(" "));
    sent.push(new TextDecoder().decode(stdin));
    timeouts.push(timeout!);
    return options.failing === sent.at(-1) ? null : "result" in options ? options.result! : done;
  };
  const logs: string[] = [];
  const type = (text: string) => typeText(text, method, run, (message) => logs.push(message));
  return { calls, logs, type, sent, timeouts, typed: () => sent.join("") };
}

test("an active input method engine is paused around the keystrokes and resumed afterwards", async () => {
  const session = typist({ active: true });
  await session.type("明天3点开会 OK");
  expect(session.calls).toEqual(["query", "pause", "wtype -", "resume"]);
  expect(session.typed()).toBe("明天3点开会 OK");
  expect(session.logs).toEqual([]);
});

test("an inactive engine is left alone", async () => {
  const session = typist({ active: false });
  await session.type("你好");
  expect(session.calls).toEqual(["query", "wtype -"]);
});

test("the text travels on stdin to a bare wtype invocation", async () => {
  // wtype 0.4 exits successfully without typing anything when a key option precedes the stdin placeholder.
  const session = typist();
  await session.type("-开头不是选项");
  expect(session.calls).toEqual(["query", "wtype -"]);
  expect(session.typed()).toBe("-开头不是选项");
});

test("no invocation carries a fourteenth distinct character", async () => {
  // Measured in Chromium: wtype numbers the distinct characters of one invocation as keys 1, 2,
  // ... and key 14 acts as Backspace, so a sentence like this lost two characters every time.
  const sentence = "漓江和湘江有秦代开凿的陵渠沟通。";
  expect(distinct(sentence)).toBe(15);
  expect(pieces(sentence)).toEqual(["漓江和湘江有秦代开凿的陵渠沟", "通。"]);
  const session = typist();
  await session.type(sentence);
  expect(session.calls).toEqual(["query", "wtype -", "wtype -"]);
  expect(session.typed()).toBe(sentence);
});

test("a long text is split into consecutive pieces of at most thirteen distinct characters", () => {
  const hundred = "的一是不了人我在有他这为之大来以个中上们到说国和地也子时道出而要于就下得可你年生自会那后能对着事其里所去行过家十用发天如然作方成者多日都三小军二无同么经法当起与好看学进种将还分此心前面又定见只主没公从";
  const split = pieces(hundred);
  expect(split.join("")).toBe(hundred);
  expect(split).toHaveLength(8);
  for (const piece of split) expect(distinct(piece)).toBeLessThanOrEqual(13);
  expect(split.map((piece) => piece.length)).toEqual([13, 13, 13, 13, 13, 13, 13, 9]);
  // Repeated characters do not use up a key, and each piece starts counting again.
  const repeated = "沟通沟通沟通的一是不了人我在有他这之";
  expect(distinct(repeated)).toBe(14);
  expect(pieces(repeated)).toEqual(["沟通沟通沟通的一是不了人我在有他这", "之"]);
  expect(pieces("abcdefghijabcdefghij")).toEqual(["abcdefghijabcdefghij"]);
});

test("text with at most thirteen distinct characters goes out in one piece", () => {
  const sentence = "hello there friend";
  expect(distinct(sentence)).toBe(11);
  expect(pieces(sentence)).toEqual([sentence]);
  expect(pieces("")).toEqual([]);
});

test("a later piece that cannot be typed rejects, and the engine is still resumed", async () => {
  const session = typist({ active: true, failing: "通。" });
  await expect(session.type("漓江和湘江有秦代开凿的陵渠沟通。")).rejects.toThrow("模拟键盘没有完成输入");
  expect(session.sent).toEqual(["漓江和湘江有秦代开凿的陵渠沟", "通。"]);
  expect(session.calls).toEqual(["query", "pause", "wtype -", "wtype -", "resume"]);
});

test("every piece is typed through stdin and gets a timeout that grows with its length", async () => {
  const session = typist();
  await session.type("漓江和湘江有秦代开凿的陵渠沟通。");
  expect(session.timeouts).toEqual([2000 + 25 * 14, 2000 + 25 * 2]);
});

test("control characters and symbols beyond the Basic Multilingual Plane are left out", async () => {
  // Enter or Tab inside a transcript would submit a message or move the cursor to another field.
  const session = typist();
  await session.type("你好\n\r\t\0🙂世界！🙂");
  expect(session.typed()).toBe("你好世界！");
  expect(typeable("\u{1F600}\u{E0001}‌‍")).toBe("");
});

test("a transcript without anything typeable causes no keystroke and no engine change", async () => {
  const session = typist({ active: true });
  await session.type("\n🙂");
  expect(session.calls).toEqual([]);
});

test("a keystroke command that fails rejects with its diagnosis and still resumes the engine", async () => {
  for (const result of [null, { ...done, code: 1, errors: "Compositor does not support the virtual keyboard protocol" }]) {
    const session = typist({ active: true, result });
    await expect(session.type("一段原话")).rejects.toThrow("模拟键盘没有完成输入");
    expect(session.calls).toEqual(["query", "pause", "wtype -", "resume"]);
  }
  const session = typist({ active: true, result: { ...done, code: 1, errors: "没有键盘" } });
  await expect(session.type("一段原话")).rejects.toThrow("没有键盘");
});

test("an engine that cannot be resumed is reported because the user must reopen it", async () => {
  const session = typist({ active: true, resumeError: new Error("连接已断开") });
  await session.type("一段原话");
  expect(session.typed()).toBe("一段原话");
  expect(session.logs).toEqual(["无法恢复输入法的激活状态，请手动重新打开输入法：连接已断开"]);
});

test("an engine that cannot be paused does not stop the dictation", async () => {
  const session = typist({ active: true, pauseError: new Error("D-Bus 请求超时") });
  await session.type("一段原话");
  expect(session.typed()).toBe("一段原话");
  expect(session.calls).toEqual(["query", "pause", "wtype -", "resume"]);
  expect(session.logs).toEqual(["无法暂时停用输入法，英文和数字可能被输入法改写：D-Bus 请求超时"]);
});

test("an engine whose state cannot be read is assumed absent, and the risk is reported", async () => {
  const session = typist({ stateError: new Error("D-Bus 请求超时") });
  await session.type("一段原话");
  expect(session.calls).toEqual(["query", "wtype -"]);
  expect(session.logs).toEqual(["无法查询输入法状态，英文和数字可能被输入法改写：D-Bus 请求超时"]);
});

test("the session counts as locked unless Hyprland explicitly reports otherwise", async () => {
  for (const [output, locked] of [["false", false], ["true", true], ["", true], ["locked", true]] as const) {
    const run: Command = async () => ({ ...done, output });
    expect(await isLocked(run)).toBe(locked);
  }
  expect(await isLocked(async () => null)).toBe(true);
  expect(await isLocked(async (argv) => ({ ...done, output: argv.join(" ") === "hyprctl locked" ? "false" : "" }))).toBe(false);
});

test("a command reports its exit status and output, or null when it cannot start or exceeds its timeout", async () => {
  expect(await command(["sh", "-c", "printf ' false \\n'; printf 'note' >&2"])).toEqual({ code: 0, output: "false", errors: "note" });
  expect(await command(["sh", "-c", "printf 'refused' >&2; exit 3"])).toEqual({ code: 3, output: "", errors: "refused" });
  expect(await command(["sh", "-c", "cat"], 2000, new TextEncoder().encode("标准输入"))).toMatchObject({ output: "标准输入" });
  expect(await command(["wspeaker-command-that-does-not-exist"])).toBeNull();
  const began = performance.now();
  expect(await command(["sleep", "5"], 150)).toBeNull();
  expect(performance.now() - began).toBeLessThan(2000);
});

test("Fcitx5 controller state maps to the engine, and a missing service means no engine", async () => {
  const dbus = (reply: { body?: unknown[]; type?: string } | Error) =>
    ({ call: async (message: { member: string }) => {
      if (reply instanceof Error) throw reply;
      return { ...reply, member: message.member };
    } }) as unknown as MessageBus;

  expect(await fcitx(dbus({ body: [2] })).active()).toBe(true);
  expect(await fcitx(dbus({ body: [1] })).active()).toBe(false);
  expect(await fcitx(dbus({ body: [0] })).active()).toBe(false);
  for (const type of ["org.freedesktop.DBus.Error.NameHasNoOwner", "org.freedesktop.DBus.Error.ServiceUnknown"]) {
    expect(await fcitx(dbus(Object.assign(new Error(""), { type }))).active()).toBe(false);
  }
  await expect(fcitx(dbus(new Error("D-Bus 请求超时"))).active()).rejects.toThrow("D-Bus 请求超时");
  await expect(fcitx(dbus(new Error("D-Bus 请求超时"))).setActive(true)).rejects.toThrow("D-Bus 请求超时");
});

test("the Fcitx5 requests address the controller and carry no argument", async () => {
  const sent: unknown[] = [];
  const bus = {
    call: async ({ member, destination, path, interface: iface, signature }: Record<string, unknown>) => {
      sent.push({ member, destination, path, interface: iface, signature });
      return { body: [] };
    },
  } as unknown as MessageBus;
  const method = fcitx(bus);
  await method.setActive(false);
  await method.setActive(true);
  await method.active();
  const controller = { destination: "org.fcitx.Fcitx5", path: "/controller", interface: "org.fcitx.Fcitx.Controller1", signature: "" };
  expect(sent).toEqual([{ ...controller, member: "Deactivate" }, { ...controller, member: "Activate" }, { ...controller, member: "State" }]);
});

test("dictation never looks for, checks or moves the input focus", async () => {
  // The first version kept asking for a window although a field already had the cursor.
  const removed = /a11y|GrabFocus|focuswindow|activewindow|notify-send|DebugInfo|InputContext|insert_text|\bfocus\(/iu;
  const sources = [...new Bun.Glob("src/*.ts").scanSync(".")].sort();
  expect(sources.length).toBeGreaterThan(0);
  for (const path of sources) {
    expect({ file: path, matches: (await Bun.file(path).text()).match(removed) }).toEqual({ file: path, matches: null });
  }
});
