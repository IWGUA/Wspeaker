# 决策日志

- 主程序使用 Bun + TypeScript。录音复用 PulseAudio 客户端，语音活动检测复用 Silero VAD，普通话转写复用 sherpa-onnx 的 SenseVoice 模型。模型仅在明确运行下载命令时联网。[sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx)
- 程序需要在没有输入焦点时继续接收目标指令，因此让 VAD 独立于输入法的活动状态。fcitx5-voice-input 的 VAD 是可复用的先例，其标准流程会随输入上下文切换暂停识别。[fcitx5-voice-input](https://github.com/devcxl/fcitx5-voice-input#features)
- Hyprland 提供窗口标识和窗口切换，AT-SPI 提供输入框的身份、焦点与可编辑状态。说话开始时获取候选输入框，写入前复核。目标有歧义时，通过通知给出编号，并保留原话等待语音回复。[Hyprland IPC](https://wiki.hypr.land/configuring/core/advanced-configuration/using-hyprctl/), [AT-SPI EditableText](https://docs.gtk.org/atspi2/method.EditableText.insert_text.html)
