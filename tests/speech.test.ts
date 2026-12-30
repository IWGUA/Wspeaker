import { expect, spyOn, test } from "bun:test";
import { checkMicrophone, Speech } from "../src/speech.ts";

type Vad = ConstructorParameters<typeof Speech>[0];
type Recognizer = ConstructorParameters<typeof Speech>[1];

class TestVad implements Vad {
  readonly frames: Float32Array[] = [];
  private active = false;
  private segment?: { start: number; samples: Float32Array };

  constructor(private readonly discardSpeech = false) {}

  acceptWaveform(samples: Float32Array) {
    this.frames.push(samples);
    if (!samples[0] && this.active) this.flush();
    this.active = Boolean(samples[0]);
  }

  isDetected() { return this.active; }
  isEmpty() { return !this.segment; }
  front() { return this.segment!; }
  pop() { this.segment = undefined; }
  reset() { this.active = false; }

  flush() {
    if (!this.active) return;
    if (!this.discardSpeech) {
      this.segment = { start: Math.max(0, this.frames.length - 2) * 512, samples: new Float32Array(512) };
    }
    this.active = false;
  }
}

function testInput() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const pcm = new ReadableStream<Uint8Array>({ start: value => { controller = value; } });
  const voiced = new Uint8Array(1024);
  voiced.set([0, 128]);
  return { pcm, controller, voiced, quiet: new Uint8Array(1024) };
}

const recognizer: Recognizer = {
  createStream: () => ({ acceptWaveform() {} }),
  async decodeAsync() { return { text: "回归测试。" }; },
};

test("PCM frames survive odd-byte packet boundaries and final speech flushes at EOF", async () => {
  const input = testInput();
  const vad = new TestVad();
  const pending = new Speech(vad, recognizer).events(input.pcm);
  input.controller.enqueue(input.voiced.subarray(0, 1));
  input.controller.enqueue(input.voiced.subarray(1));
  input.controller.close();
  const start = (await pending.next()).value;
  const result = (await pending.next()).value;
  expect(start?.type).toBe("start");
  expect(result).toMatchObject({ type: "result", text: "回归测试。", startedAt: start?.startedAt });
  expect((await pending.next()).done).toBe(true);
  expect(vad.frames).toHaveLength(1);
  expect(vad.frames[0][0]).toBe(-1);
});

test("speech onset keeps flowing while older utterances transcribe", async () => {
  const input = testInput();
  const firstDecode = Promise.withResolvers<{ text: string }>();
  let decoded = 0;
  const speech = new Speech(new TestVad(), {
    ...recognizer,
    async decodeAsync() {
      if (++decoded === 1) return firstDecode.promise;
      return { text: "第二句。" };
    },
  });
  const events = speech.events(input.pcm);
  const uneven = new Uint8Array(3 * 1024);
  uneven.set(input.voiced, 1024);
  input.controller.enqueue(input.voiced);
  input.controller.enqueue(uneven);
  input.controller.close();

  const first = (await events.next()).value;
  const second = (await events.next()).value;
  firstDecode.resolve({ text: "第一句。" });
  expect(first?.type).toBe("start");
  expect(second?.type).toBe("start");
  expect(second!.startedAt).toBeGreaterThan(first!.startedAt);
  expect((await events.next()).value).toMatchObject({ type: "result", startedAt: first!.startedAt, text: "第一句。" });
  expect((await events.next()).value).toMatchObject({ type: "result", startedAt: second!.startedAt, text: "第二句。" });
  expect((await events.next()).done).toBe(true);
});

test("aborting a live stream prevents any pending transcript from being delivered", async () => {
  const input = testInput();
  const decode = Promise.withResolvers<{ text: string }>();
  const decoderStarted = Promise.withResolvers<void>();
  const abort = new AbortController();
  const speech = new Speech(new TestVad(), {
    ...recognizer,
    async decodeAsync() {
      decoderStarted.resolve();
      return decode.promise;
    },
  });
  const events = speech.events(input.pcm, abort.signal);
  input.controller.enqueue(input.voiced);
  input.controller.enqueue(input.quiet);
  expect((await events.next()).value?.type).toBe("start");
  await decoderStarted.promise;
  abort.abort();
  decode.resolve({ text: "停止以后识别出的文字" });
  expect((await events.next()).done).toBe(true);
  expect(input.pcm.locked).toBe(false);
});

test("discarded speech still completes its onset with an empty result", async () => {
  const input = testInput();
  const speech = new Speech(new TestVad(true), recognizer);
  const events = speech.events(input.pcm);
  input.controller.enqueue(input.voiced);
  input.controller.enqueue(input.quiet);
  input.controller.close();

  const start = (await events.next()).value;
  expect(start?.type).toBe("start");
  expect((await events.next()).value).toMatchObject({ type: "result", text: "", startedAt: start?.startedAt });
  expect((await events.next()).done).toBe(true);
});

test("the default speaker monitor is rejected before opening a capture stream", async () => {
  const defaultSource = Bun.spawn([process.execPath, "-e", "console.log('test-speaker.monitor')"], {
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const which = spyOn(Bun, "which").mockReturnValue("pactl");
  const spawn = spyOn(Bun, "spawn").mockReturnValue(defaultSource);
  try {
    await expect(checkMicrophone()).rejects.toThrow("默认音频源是扬声器监听");
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn.mock.calls[0][0]).toEqual(["pactl", "get-default-source"]);
  } finally {
    spawn.mockRestore();
    which.mockRestore();
    await defaultSource.exited;
  }
});
