import { createRequire } from "node:module";
import { mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const sampleRate = 16_000;
const frameSamples = 512;
const frameBytes = frameSamples * 2;
const samplesPerMs = sampleRate / 1000;
const minSpeechMs = 120;
const maxSpeechMs = 20_000;
const modelName = "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17";
const release = "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models";
const requiredFiles = ["model.int8.onnx", "tokens.txt", "silero_vad.onnx"] as const;
const require = createRequire(import.meta.url);

export type SpeechStarted = { type: "start"; startedAt: number };
export type SpeechResult = { type: "result"; text: string; startedAt: number; endedAt: number };
export type SpeechEvent = SpeechStarted | SpeechResult;

export interface SpeechOptions {
  modelDir?: string;
  language?: string;
  device?: string;
  silenceMs?: number;
}

interface Vad {
  acceptWaveform(samples: Float32Array): void;
  isDetected(): boolean;
  isEmpty(): boolean;
  front(enableExternalBuffer: boolean): { start: number; samples: Float32Array };
  pop(): void;
  reset(): void;
  flush(): void;
}

interface RecognitionStream {
  acceptWaveform(wave: { samples: Float32Array; sampleRate: number }): void;
}

interface Recognizer {
  createStream(): RecognitionStream;
  decodeAsync(stream: RecognitionStream): Promise<{ text: string }>;
}

interface Sherpa {
  Vad: new (config: {
    sileroVad: { model: string; threshold: number; windowSize: number; minSpeechDuration: number; minSilenceDuration: number; maxSpeechDuration: number };
    sampleRate: number;
    numThreads: number;
  }, bufferSeconds: number) => Vad;
  OfflineRecognizer: {
    createAsync(config: {
      featConfig: { sampleRate: number; featureDim: number };
      modelConfig: { senseVoice: { model: string; language: string; useInverseTextNormalization: number }; tokens: string; numThreads: number; provider: string };
    }): Promise<Recognizer>;
  };
}

export function defaultModelDir(): string {
  const cache = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
  return join(cache, "wspeaker", "models", "sensevoice-int8");
}

async function missingModelFiles(directory: string): Promise<string[]> {
  const files = await Promise.all(requiredFiles.map(file => stat(join(directory, file)).catch(() => null)));
  return requiredFiles.filter((_, index) => !files[index]?.isFile() || !files[index]?.size);
}

async function download(url: string, path: string, checksum: string): Promise<void> {
  const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  if (!response.ok) throw new Error(`模型下载失败（HTTP ${response.status}）`);
  await Bun.write(path, response);
  const hash = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(path).stream()) hash.update(chunk);
  if (hash.digest("hex") !== checksum) throw new Error("模型文件的 SHA-256 校验失败");
}

export async function downloadModel(modelDir = defaultModelDir()): Promise<string> {
  const directory = resolve(modelDir);
  if (!(await missingModelFiles(directory)).length) return directory;

  await mkdir(dirname(directory), { recursive: true });
  const staging = await mkdtemp(join(dirname(directory), ".wspeaker-download-"));
  const archive = join(staging, "model.tar.bz2");
  const extracted = join(staging, modelName);
  try {
    await download(`${release}/${modelName}.tar.bz2`, archive, "7d1efa2138a65b0b488df37f8b89e3d91a60676e416f515b952358d83dfd347e");
    const modelFiles = ["model.int8.onnx", "tokens.txt", "LICENSE"].map(file => join(modelName, file));
    const tar = Bun.spawn(["tar", "-xjf", archive, "-C", staging, ...modelFiles], { stdin: "ignore", stdout: "ignore", stderr: "inherit" });
    if (await tar.exited) throw new Error("模型解压失败，请确认已安装 tar 和 bzip2");
    await download(`${release}/silero_vad.onnx`, join(extracted, "silero_vad.onnx"), "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6");
    if ((await missingModelFiles(extracted)).length) throw new Error("下载的模型文件不完整");
    try {
      await rename(extracted, directory);
    } catch (error) {
      if ((await missingModelFiles(directory)).length) throw error;
    }
    return directory;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function resolveSource(device?: string): Promise<string> {
  if (device && device !== "@DEFAULT_SOURCE@") return device;
  const pulseControl = Bun.which("pactl");
  if (!pulseControl) throw new Error("找不到 pactl，请安装 PulseAudio 命令行工具");
  const query = Bun.spawn([pulseControl, "get-default-source"], {
    stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 3000,
  });
  const [output, stderr, code] = await Promise.all([
    new Response(query.stdout).text(), new Response(query.stderr).text(), query.exited,
  ]);
  const source = output.trim();
  if (code || !source) throw new Error(`无法查询默认麦克风${stderr.trim() ? `：${stderr.trim()}` : ""}`);
  if (!device && source.endsWith(".monitor")) {
    throw new Error("默认音频源是扬声器监听，请连接麦克风或用 --microphone 指定音频源");
  }
  return source;
}

function record(device: string) {
  const command = [
    "parec", "--raw", "--format=s16le", `--rate=${sampleRate}`, "--channels=1",
    "--latency-msec=50", "--process-time-msec=20", "--client-name=Wspeaker", "--stream-name=Wspeaker microphone",
    `--device=${device}`, "--property=node.dont-fallback=true", "--property=node.dont-reconnect=true",
  ];
  if (!Bun.which("parec")) throw new Error("找不到 parec，请安装 PulseAudio 命令行工具");
  return Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
}

export async function checkMicrophone(device?: string): Promise<void> {
  const recorder = record(await resolveSource(device));
  const reader = recorder.stdout.getReader();
  const details = new Response(recorder.stderr).text();
  const timeout = setTimeout(() => recorder.kill(), 3000);
  try {
    const { value } = await reader.read();
    if (!value?.length) {
      const message = (await details).trim();
      throw new Error(`麦克风未提供音频${message ? `：${message}` : ""}`);
    }
  } finally {
    clearTimeout(timeout);
    recorder.kill();
    await reader.cancel();
    await recorder.exited;
  }
}

export async function createSpeech(options: SpeechOptions = {}): Promise<Speech> {
  const { modelDir = defaultModelDir(), language = "zh", device, silenceMs = 650 } = options;
  if (!["auto", "zh", "en", "ja", "ko", "yue"].includes(language)) throw new Error(`识别模型不支持语言 ${language}`);
  if (!Number.isFinite(silenceMs) || silenceMs < 100 || silenceMs > 4000) {
    throw new Error("停顿时间必须为 100 至 4000 毫秒");
  }
  const directory = resolve(modelDir);
  const missing = await missingModelFiles(directory);
  if (missing.length) throw new Error(`模型目录 ${directory} 缺少 ${missing.join("、")}，请先运行 --download-model`);

  const sherpa = require("sherpa-onnx-node") as Sherpa;
  const recognizer = await sherpa.OfflineRecognizer.createAsync({
    featConfig: { sampleRate, featureDim: 80 },
    modelConfig: {
      senseVoice: { model: join(directory, "model.int8.onnx"), language, useInverseTextNormalization: 1 },
      tokens: join(directory, "tokens.txt"),
      numThreads: 2,
      provider: "cpu",
    },
  });
  const vad = new sherpa.Vad({
    sileroVad: {
      model: join(directory, "silero_vad.onnx"),
      threshold: 0.5,
      windowSize: frameSamples,
      minSpeechDuration: minSpeechMs / 1000,
      minSilenceDuration: silenceMs / 1000,
      maxSpeechDuration: maxSpeechMs / 1000,
    },
    sampleRate,
    numThreads: 1,
  }, 30);
  return new Speech(vad, recognizer, device);
}

export class Speech {
  private active = false;

  constructor(private readonly vad: Vad, private readonly recognizer: Recognizer, private readonly device?: string) {}

  /** PCM input is signed 16-bit little-endian mono at 16 kHz. Times use performance.now(). */
  async *events(pcm?: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<SpeechEvent> {
    if (this.active) throw new Error("当前语音识别器正在监听");
    if (signal?.aborted) return;
    const device = pcm ? undefined : await resolveSource(this.device);
    if (signal?.aborted) return;
    if (this.active) throw new Error("当前语音识别器正在监听");
    const recorder = device ? record(device) : undefined;
    const input = pcm ?? recorder!.stdout;
    const reader = input.getReader();
    const details = recorder ? new Response(recorder.stderr).text() : undefined;
    this.active = true;
    this.vad.reset();
    const vad = this.vad;
    let stopped = false;
    let processing: Promise<void> = Promise.resolve();
    let capture: Promise<void> = Promise.resolve();
    let pending = 0;

    const stop = () => {
      stopped = true;
      recorder?.kill();
      void reader.cancel().catch(() => {});
    };

    const output = new ReadableStream<SpeechEvent>({
      start: controller => {
        const abort = () => {
          if (!stopped) controller.close();
          stop();
        };
        const fail = (error: unknown) => {
          if (!stopped) controller.error(error);
          stop();
        };
        signal?.addEventListener("abort", abort, { once: true });
        let startedAt: number | undefined;
        let lastStartedAt = -Infinity;
        let startedSample = 0;
        let totalSamples = 0;
        let at = -Infinity;
        const start = (time: number) => {
          startedAt = Math.max(time, lastStartedAt + 0.001);
          lastStartedAt = startedAt;
          startedSample = totalSamples;
          controller.enqueue({ type: "start", startedAt });
        };
        const discard = () => {
          if (startedAt === undefined) return;
          controller.enqueue({ type: "result", text: "", startedAt, endedAt: Math.max(at, startedAt) });
          startedAt = undefined;
        };
        const collect = () => {
          while (!vad.isEmpty()) {
            const segment = vad.front(false);
            vad.pop();
            const end = at - (totalSamples - segment.start - segment.samples.length) / samplesPerMs;
            if (startedAt === undefined) start(end - segment.samples.length / samplesPerMs);
            const onset = startedAt!;
            startedAt = undefined;
            if (++pending > 8) throw new Error("本地识别速度跟不上录音，语音待处理队列已满");
            processing = processing.then(async () => {
              if (stopped) return;
              const stream = this.recognizer.createStream();
              stream.acceptWaveform({ samples: segment.samples, sampleRate });
              const { text } = await this.recognizer.decodeAsync(stream);
              if (!stopped) {
                const transcript = /[\p{L}\p{N}]/u.test(text) ? text.trim() : "";
                controller.enqueue({ type: "result", text: transcript, startedAt: onset, endedAt: Math.max(onset, end) });
              }
            }).finally(() => { --pending; });
            void processing.catch(fail);
          }
        };
        const push = (bytes: Uint8Array, time: number) => {
          const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
          const samples = new Float32Array(bytes.byteLength / 2);
          for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(i * 2, true) / 32_768;
          at = Math.max(time, at + samples.length / samplesPerMs);
          totalSamples += samples.length;
          vad.acceptWaveform(samples);
          collect();
          const detected = vad.isDetected();
          if (!detected) discard();
          if (startedAt === undefined && detected) {
            start(at - minSpeechMs - 2 * frameSamples / samplesPerMs);
          }
          if (startedAt !== undefined && (totalSamples - startedSample) / samplesPerMs >= maxSpeechMs) {
            vad.flush();
            collect();
            discard();
            vad.reset();
            totalSamples = 0;
          }
        };
        capture = (async () => {
          let remainder = new Uint8Array();
          try {
            while (!stopped) {
              const { value, done } = await reader.read();
              if (done || stopped) break;
              const readAt = performance.now();
              const bytes = new Uint8Array(remainder.length + value.length);
              bytes.set(remainder);
              bytes.set(value, remainder.length);
              let offset = 0;
              for (; offset + frameBytes <= bytes.length; offset += frameBytes) {
                const end = offset + frameBytes;
                push(bytes.subarray(offset, end), readAt - (bytes.length - end) / (2 * samplesPerMs));
              }
              remainder = bytes.slice(offset);
            }
            if (stopped) return;
            const completeBytes = remainder.length - remainder.length % 2;
            if (completeBytes) push(remainder.subarray(0, completeBytes), performance.now());
            vad.flush();
            collect();
            discard();
            await processing;
            if (stopped) return;
            if (details) {
              const message = (await details).trim();
              throw new Error(`麦克风音频流已关闭${message ? `：${message}` : ""}`);
            }
            controller.close();
          } catch (error) {
            fail(error);
          } finally {
            signal?.removeEventListener("abort", abort);
          }
        })();
      },
      cancel: stop,
    });
    try {
      for await (const event of output) {
        if (stopped) break;
        yield event;
      }
    } finally {
      stop();
      await capture;
      await processing.catch(() => {});
      await recorder?.exited;
      reader.releaseLock();
      this.active = false;
    }
  }
}
