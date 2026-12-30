# Wspeaker

Wspeaker 是一个 Bun + TypeScript 听写程序，适用于 Linux 上的 Hyprland。启动后会持续监听麦克风。开口就开始识别，短暂停顿后上屏，听写和选输入位置都可以只用语音。

## 启动

需要 Bun、Hyprland、带 PulseAudio 兼容服务的 PipeWire（或 PulseAudio）、AT-SPI、桌面通知服务和 `wtype`。Arch/Omarchy 上，`parec` 和 `pactl` 来自 `libpulse`，`notify-send` 来自 `libnotify`。

```bash
bun install --frozen-lockfile
bun start --download-model
bun start --check
bun start
```

首次下载约 156 MiB。模型存放在 `${XDG_CACHE_HOME:-$HOME/.cache}/wspeaker/models/sensevoice-int8`。识别在本机运行，录音和待输入的文字保存在内存里。退出终端中的程序即可停止监听。

系统有多个麦克风时，可用 `pactl list short sources` 查看设备名，再运行 `bun start --microphone 设备名`。默认识别普通话，可用 `bun start --language auto` 自动检测语言。

## 语音输入

- 光标已经在输入框里时，直接说「明天下午三点开会」。
- 桌面通知问「要输入到哪里」时，说出已打开的应用名、窗口标题或候选编号，例如「第一个」。程序切换窗口并把刚才的话写进去。
- 窗口有多个输入框时，可以说「浏览器的地址栏」，其中「地址栏」是输入框名称。程序也能在选定窗口后接收单独的输入框名称。
- 如果已把焦点移到目标输入框，回答「这里」即可。说「取消」会清除这次待输入的文字。

输入框需要由应用通过 AT-SPI 暴露。已验证 Omarchy Plain、GTK4 和 Chromium 的可编辑控件。某些终端、自绘界面和禁用了无障碍的应用可能无法识别输入焦点。Chromium 可以在启动时启用 `--force-renderer-accessibility`，其后备输入路径支持中文等 Unicode 基本多文种平面字符。锁屏和密码框不写入。

## 验证

```bash
bun run check
bun test
```
