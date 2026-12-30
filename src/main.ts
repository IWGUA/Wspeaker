import { dlopen } from "bun:ffi";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";

const help = `Wspeaker – Hyprland 本地语音听写

  bun start                         开始持续监听麦克风
  bun start --check                 检查桌面、离线模型和麦克风
  bun start --download-model        下载 SenseVoice 和 Silero VAD 模型

  --model DIR                       离线模型目录
  --language LANG                   识别语言（默认 zh，也可用 en 或 auto）
  --microphone SOURCE               PulseAudio 输入源（默认使用系统输入源）
  --help                            显示此说明`;

async function sessionLock() {
  const runtimeDir = process.env.XDG_RUNTIME_DIR;
  if (!runtimeDir) throw new Error("请在 Hyprland 桌面会话中启动 Wspeaker。");

  const file = await open(join(runtimeDir, "wspeaker.lock"), "a", 0o600);
  try {
    const libc = dlopen("libc.so.6", { flock: { args: ["i32", "i32"], returns: "i32" } });
    try {
      const lockExclusive = 2;
      const lockNonblocking = 4;
      if (libc.symbols.flock(file.fd, lockExclusive | lockNonblocking) !== 0) {
        throw new Error("无法锁定会话。请检查 Wspeaker 是否已在监听麦克风。");
      }
    } finally {
      libc.close();
    }
  } catch (error) {
    await file.close();
    throw error;
  }
  return file;
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const controller = new AbortController();
  const stop = () => controller.abort();
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        help: { type: "boolean", short: "h" },
        check: { type: "boolean" },
        "download-model": { type: "boolean" },
        model: { type: "string" },
        language: { type: "string", default: "zh" },
        microphone: { type: "string" },
      },
    });
    if (values.help) {
      console.log(help);
      return 0;
    }
    if (values.check && values["download-model"]) throw new Error("请单独运行 --check 或 --download-model。");

    const { checkMicrophone, createSpeech, downloadModel } = await import("./speech.ts");
    if (values["download-model"]) {
      console.log("正在准备 SenseVoice 中文模型和 Silero VAD（首次下载约 156 MiB）。");
      console.log(`模型已就绪：${await downloadModel(values.model)}`);
      return 0;
    }

    const { Desktop } = await import("./desktop.ts");
    const desktop = await Desktop.create();
    const options = { modelDir: values.model, language: values.language, device: values.microphone };
    try {
      if (values.check) {
        console.log("Hyprland 和 AT-SPI 已连接。");
        await createSpeech(options);
        console.log("离线语音模型可以加载。");
        await checkMicrophone(values.microphone);
        console.log("麦克风可以读取。\n检查通过。");
        return 0;
      }

      const lock = await sessionLock();
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      try {
        const { Dictation } = await import("./routing.ts");
        const speech = await createSpeech(options);
        const dictation = new Dictation(desktop);
        console.log("Wspeaker 正在监听麦克风。开口即可听写。");
        for await (const event of speech.events(undefined, controller.signal)) {
          if (controller.signal.aborted) break;
          if (event.type === "start") await dictation.started(event.startedAt);
          else await dictation.recognized(event.startedAt, event.text);
        }
      } finally {
        await lock.close();
      }
    } finally {
      await desktop.close();
    }
  } catch (error) {
    if (!controller.signal.aborted) {
      console.error(`Wspeaker：${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
  return 0;
}

if (import.meta.main) process.exitCode = await main();
