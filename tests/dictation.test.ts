import { expect, test } from "bun:test";
import type { DesktopPort } from "../src/desktop.ts";
import { dictate } from "../src/dictation.ts";
import type { SpeechEvent } from "../src/speech.ts";

function fixture(options: { failing?: string[] } = {}) {
  const typed: string[] = [];
  const reports: string[] = [];
  let locked = false;
  let typing = 0;
  let peak = 0;
  const desktop: DesktopPort = {
    locked: async () => locked,
    async type(text) {
      typing++;
      peak = Math.max(peak, typing);
      await Bun.sleep(1);
      typing--;
      if (options.failing?.includes(text)) throw new Error("模拟键盘没有完成输入");
      typed.push(text);
    },
  };
  return {
    typed, reports,
    setLocked: (value: boolean) => { locked = value; },
    get peak() { return peak; },
    run: (steps: Step[]) => dictate(events(steps), desktop, (message) => reports.push(message)),
  };
}

/** Speech events in arrival order, interleaved with things that happen while the microphone keeps listening. */
type Step = SpeechEvent | (() => void | PromiseLike<void>);

async function* events(steps: Step[]): AsyncIterable<SpeechEvent> {
  for (const step of steps) {
    await Bun.sleep(0);
    if (typeof step === "function") await step();
    else yield step;
  }
}

const start = (startedAt: number): SpeechEvent => ({ type: "start", startedAt });
const result = (startedAt: number, text: string): SpeechEvent => ({ type: "result", text, startedAt, endedAt: startedAt + 1 });

test("every recognized utterance is typed where the cursor is, one after another", async () => {
  const session = fixture();
  await session.run([start(1), result(1, "明天下午三点开会。"), start(2), start(3), result(2, "第二句。"), result(3, "第三句。")]);
  expect(session.typed).toEqual(["明天下午三点开会。", "第二句。", "第三句。"]);
  expect(session.peak).toBe(1);
  expect(session.reports).toEqual([]);
});

test("speech that begins while the session is locked is not typed once it unlocks", async () => {
  const session = fixture();
  session.setLocked(true);
  await session.run([
    start(1),
    () => session.setLocked(false),
    result(1, "锁屏时说的话"),
    start(2),
    result(2, "解锁后说的话"),
  ]);
  expect(session.typed).toEqual(["解锁后说的话"]);
});

test("speech that ends while the session is locked is not typed", async () => {
  const session = fixture();
  await session.run([
    start(1),
    // The transcript arrives after a pause, by which time the session may have locked.
    () => session.setLocked(true),
    result(1, "刚说完就锁屏"),
    () => session.setLocked(false),
    start(2),
    result(2, "之后说的照常输入"),
  ]);
  expect(session.typed).toEqual(["之后说的照常输入"]);
});

test("a sentence is typed as soon as it is recognized, while the microphone keeps listening", async () => {
  const session = fixture();
  const listening = Promise.withResolvers<void>();
  let finished = false;
  const running = session.run([
    start(1), result(1, "先说完的一句。"),
    () => listening.promise,
    start(2), result(2, "后面的一句。"),
  ]).then(() => { finished = true; });
  const deadline = performance.now() + 2000;
  while (!session.typed.length && !finished && performance.now() < deadline) await Bun.sleep(2);
  expect({ finished, typed: session.typed }).toEqual({ finished: false, typed: ["先说完的一句。"] });
  listening.resolve();
  await running;
  expect(session.typed).toEqual(["先说完的一句。", "后面的一句。"]);
});

test("a discarded utterance produces no keystroke", async () => {
  const session = fixture();
  await session.run([start(1), result(1, "")]);
  expect(session.typed).toEqual([]);
});

test("one sentence that cannot be typed is reported with its text, and listening carries on", async () => {
  const session = fixture({ failing: ["丢不掉的一句。"] });
  await session.run([start(1), result(1, "丢不掉的一句。"), start(2), result(2, "下一句照常输入。")]);
  expect(session.typed).toEqual(["下一句照常输入。"]);
  expect(session.reports).toEqual(["这段话没有输入，请手动处理：「丢不掉的一句。」（模拟键盘没有完成输入）"]);
});
