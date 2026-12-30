# Wspeaker

Wspeaker 是一个 Bun + TypeScript 听写程序，用于 Linux 上的 Hyprland。启动后持续监听麦克风：开口就开始识别，停顿后把识别出的文字输入到光标所在的位置。全程不用按键，也不弹通知。

## 启动

需要 Bun、Hyprland、`wtype`，以及带 PulseAudio 兼容服务的 PipeWire（Arch/Omarchy 上 `parec` 和 `pactl` 来自 `libpulse`）。系统运行 Fcitx5 时，Wspeaker 会在打字期间暂时停用输入法引擎。

```bash
bun install --frozen-lockfile
bun start --download-model
bun start --check
bun start
```

首次下载约 156 MiB。模型存放在 `${XDG_CACHE_HOME:-$HOME/.cache}/wspeaker/models/sensevoice-int8`。识别在本机运行，录音和待输入的文字只保存在内存里。退出终端中的程序即可停止监听。

系统有多个麦克风时，可用 `pactl list short sources` 查看设备名，再运行 `bun start --microphone 设备名`。默认识别普通话，可用 `bun start --language auto` 自动检测语言。

## 使用

- 先点进要输入的地方，然后说话。停顿不到一秒后上屏。
- Wspeaker 不判断光标所在的位置是不是输入框，光标在哪就打到哪。光标在终端里时，说的话会原样出现在命令行上；Wspeaker 不会替你按回车。
- 输入法开着中文（例如 Rime）也可以：打字期间自动切到直接输入，打完再恢复原来的状态。
- 锁屏期间说的话不会输入，解锁后也不会补打。

换行、制表符等控制字符，以及超出 Unicode 基本多文种平面的符号（例如多数表情）不会被输入。

没能输入的句子不会丢：它和原因一起写进程序的错误输出，在终端里运行时直接可见，作为后台服务运行时用 `journalctl --user -u wspeaker` 查看。

## 验证

```bash
bun run check
bun test
bun run mutation
```

`bun run mutation` 逐条把源码里的规则改回错误的写法（共 32 种），每改一处测试都必须变红，用来确认测试真的在检查它名字所说的那件事。大约需要两分钟。
