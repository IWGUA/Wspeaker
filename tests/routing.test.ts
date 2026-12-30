import { expect, test } from "bun:test";
import { InsertionUncertain } from "../src/desktop.ts";
import type { Target, Window } from "../src/desktop.ts";
import { Dictation } from "../src/routing.ts";
import type { DesktopPort } from "../src/routing.ts";

const notes: Window = { address: "0x1", title: "今天的笔记", app: "org.omacom.Plain", pid: 100 };
const chrome: Window = { address: "0x2", title: "待办事项", app: "google-chrome", pid: 101 };
const otherTab: Window = { address: "0x3", title: "邮件", app: "google-chrome", pid: 101 };
const target = {} as Target;
const otherTarget = {} as Target;

function fixture() {
  let time = 0;
  let active: Target | null = null;
  let windows = [notes, chrome, otherTab];
  let locked = false;
  const notifications: string[] = [];
  const focused: [Window, string | undefined][] = [];
  const written: [Target, string][] = [];
  const desktop: DesktopPort = {
    locked: async () => locked,
    current: async () => active,
    windows: async () => windows,
    async focus(window, field) {
      focused.push([window, field]);
      active = target;
      return active;
    },
    async insert(destination, text) {
      if (destination !== active) return false;
      written.push([destination, text]);
      return true;
    },
    async notify(message) {
      notifications.push(message);
    },
  };

  const dictation = new Dictation(desktop, () => time);
  return {
    desktop, dictation, notifications, focused, written,
    setActive: (value: Target | null) => { active = value; },
    setWindows: (value: Window[]) => { windows = value; },
    setLocked: (value: boolean) => { locked = value; },
    start: async () => {
      const onset = ++time;
      await dictation.started(onset);
      return onset;
    },
    end: async (onset: number, text: string) => {
      time++;
      await dictation.recognized(onset, text);
    },
    speak: async (text: string) => {
      const onset = ++time;
      await dictation.started(onset);
      time++;
      await dictation.recognized(onset, text);
    },
  };
}

test("dictates at the field focused at onset without a shortcut or prompt", async () => {
  const session = fixture();
  session.setActive(target);
  await session.speak("明天见！");
  expect(session.written).toEqual([[target, "明天见！"]]);
  expect(session.notifications).toEqual([]);
});

test("asks when unfocused and moves to a spoken window title", async () => {
  const session = fixture();
  await session.speak("这才是正文。");
  expect(session.notifications[0]).toContain("请问要输入到哪里");
  await session.speak("请写到今天的笔记。");
  expect(session.focused).toEqual([[notes, undefined]]);
  expect(session.written).toEqual([[target, "这才是正文。"]]);
});

test("prompts for a numbered choice after an ambiguous spoken app name", async () => {
  const session = fixture();
  await session.speak("周五开会。");
  await session.speak("瀏覽器。");
  expect(session.notifications[1]).toContain("2. 邮件");
  expect(session.notifications[1]).not.toContain(notes.title);
  await session.speak("第2個。");
  expect(session.focused).toEqual([[otherTab, undefined]]);
  expect(session.written).toEqual([[target, "周五开会。"]]);
});

test("routes to a named field without a click", async () => {
  const session = fixture();
  session.setWindows([notes, chrome]);
  await session.speak("北京天气");
  await session.speak("在瀏覽器的地址欄。");
  expect(session.focused).toEqual([[chrome, "地址栏"]]);
  expect(session.written).toEqual([[target, "北京天气"]]);
});

test("accepts a field name after the user already chose a window", async () => {
  const session = fixture();
  session.desktop.focus = async (window, field) => {
    session.focused.push([window, field]);
    if (field !== "收件人") return null;
    session.setActive(target);
    return target;
  };
  await session.speak("测试账户");
  await session.speak("邮件");
  expect(session.notifications[1]).toContain("请说出输入框名称");
  await session.speak("收件人。");
  expect(session.focused).toEqual([[otherTab, undefined], [otherTab, "收件人"]]);
  expect(session.written).toEqual([[target, "测试账户"]]);
});

test("a focus change during recognition avoids writing to the new field", async () => {
  const session = fixture();
  session.setActive(target);
  const onset = await session.start();
  session.setActive(otherTarget);
  await session.end(onset, "一段原话");
  expect(session.written).toEqual([]);
  await session.speak("就这里");
  expect(session.written).toEqual([[otherTarget, "一段原话"]]);
});

test("a choice number still refers to the list shown even when windows reorder", async () => {
  const session = fixture();
  await session.speak("记这句话");
  session.setWindows([chrome, otherTab, { ...notes, title: "改名的笔记" }]);
  await session.speak("第一个");
  expect(session.focused[0]?.[0].address).toBe(notes.address);
});

test("a closed or recycled numbered window does not redirect dictation", async () => {
  const session = fixture();
  await session.speak("记这句话");
  session.setWindows([chrome, { ...notes, pid: 900 }]);
  await session.speak("第一个");
  expect(session.focused).toEqual([]);
  expect(session.notifications[1]).toContain("没有找到匹配");
});

test("speech captured before a prompt stays with the original dictation", async () => {
  const session = fixture();
  const first = await session.start();
  const second = await session.start();
  await session.end(first, "第一句。");
  await session.end(second, "第二句。");
  await session.speak("编辑器");
  expect(session.written).toEqual([[target, "第一句。 第二句。"]]);
});

test("cancellation discards pending dictation, and later dictation carries on", async () => {
  const session = fixture();
  await session.speak("不要写这段");
  await session.speak("取消輸入");
  expect(session.written).toEqual([]);
  session.setActive(target);
  await session.speak("这段可以写");
  expect(session.written).toEqual([[target, "这段可以写"]]);
});

test("does not queue or write speech that starts while the session is locked", async () => {
  const session = fixture();
  session.setLocked(true);
  const onset = await session.start();
  session.setLocked(false);
  session.setActive(target);
  await session.end(onset, "锁屏时的声音");
  expect(session.written).toEqual([]);
  expect(session.notifications).toEqual([]);
});

test("does not automatically retry a write whose result is uncertain", async () => {
  const session = fixture();
  session.setActive(target);
  let attempts = 0;
  session.desktop.insert = async () => {
    attempts++;
    throw new InsertionUncertain("timeout");
  };
  await session.speak("一段原话");
  expect(attempts).toBe(1);
  expect(session.notifications[0]).toContain("请先检查输入框");
});
