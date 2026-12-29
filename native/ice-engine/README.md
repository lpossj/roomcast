# Roomcast Windows 原生连接

本地 Windows x64 直连包在构建时设置 `roomcastNetworkMode=physical-direct`。房间控制、屏幕音画各自进行 ICE 协商。桌面端通过主窗口 IPC 使用 `runtime/native-ice/RoomcastNativeIce.exe`，网页继续使用浏览器 WebRTC。邀请、签名校验和成员准入沿用房间协议。网站和信令的 HTTPS 连接由系统网络设置管理。

## 直连条件

- 物理模式只使用已连接的硬件网卡。优先发送 UDP 主机候选，包括可路由的 IPv6 地址。每个 IPv4 socket 并发观测最多三个既有 STUN 服务，复用同一 socket 做 ICE 检查，对相同映射只发送一次。
- 新版原生应答用可选的 `a=x-roomcast-setup` 标明准备耗时。发起端据此估计单程信令时间，协调两端向映射地址发起检查。旧应答沿用即时交换。最终结果取决于实际 ICE 检查。
- 延后约 1.2 秒发送 TCP 监听候选，已建立的 UDP 连接无需再尝试 TCP。一端有可达的 TCP 监听地址时，另一端可主动连接。两端都在随机映射的 IPv4 NAT 后面且没有其他可达路径时，纯直连可能失败。
- 初次应答后 5 秒仍在检查、已知候选对全部失败时提前报告，让上层执行已有的有限重试。房间控制仍须通过双向认证。

## 传输与诊断

可靠有序的 DataChannel 承载房间消息。屏幕共享者和观看者各自使用一条仅限本机的 WebRTC 媒体桥连接 Chromium 和 Pion。Chromium 采集、编解码和播放。Go 转发协商的 VP8 或 H.264 视频、Opus 音频及对应时钟。

视频发送端按观看者的传输反馈调整编码预算，保留用户的码率上限。集中丢包时短暂停发该路视频，再请求关键帧。接收端限制同一网络包的重复请求，本机解码器持续缺同一包时请求新帧。

在“设置 → 关于”导出诊断。查看 `nativeTransports` 的角色、状态、`physicalBinding`、`protocol`、`ipVersion`、往返时间和收发计数，结合入房时间线及首帧事件区分控制连通与实际播放。

## 构建

用 Go 1.24 或更高版本，确保 `go` 在 PATH 中，或用 `ROOMCAST_GO` 指向可执行文件。运行 `npm run prepare:native-ice` 生成 Windows x64 引擎和依赖许可。完整直连包使用 `npm run release:physical`。

Pion ICE v4.4.8 主动 TCP 内部直接创建拨号器。构建脚本校验两个上游文件的 SHA-256，在临时模块中接入每个会话的接口绑定，再编译并清理。不会修改 Go 模块缓存。升级 ICE 时需要重新审查该钩子。直接运行 `go build` 不带此钩子，Windows 物理模式会关闭主动 TCP。
