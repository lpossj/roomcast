# 同屏 Roomcast

和朋友一起看屏幕、聊语音、发图片。每个房间最多 **10 人**，支持多人同时共享。用激光笔指给对方看，也可以只看自己感兴趣的窗口。

**[打开网页版](https://roomcast-2dy.pages.dev/) · [下载 Windows 版](#windows-版本) · [反馈问题](https://github.com/lpossj/roomcast/issues)**

## 选一个入口

| 设备 | 使用方式 |
| --- | --- |
| Windows 10 / 11 x64 | 下载便携版 EXE 直接运行，或将 ZIP 完整解压后打开 `Roomcast.exe`。支持共享屏幕、窗口和应用声音。 |
| 电脑浏览器 | 打开网页版，创建房间或通过邀请加入。共享时可选的屏幕、窗口、标签页和声音由浏览器决定。 |
| 手机浏览器 | 点开好友发来的网页邀请，输入昵称即可加入。竖屏聊天，横屏或全屏观看。在支持的设备上也可以共享摄像头画面。 |

无需注册 Roomcast 账号。手机能否共享整个屏幕取决于浏览器支持和系统权限。

## Windows 版本

| 下载 | 版本说明 |
| --- | --- |
| [0.14.5-beta.9](https://github.com/lpossj/roomcast/releases/tag/v0.14.5-beta.9) | 在精简版基础上改进直连和丢包后的画面恢复。遇到连接失败或观看停帧时，建议先试这个版本。 |
| [0.14.5-beta.8 精简版](https://github.com/lpossj/roomcast/releases/tag/v0.14.5-beta.8-Lite) | 移除了未启用的更新程序，简化进房和断线清理流程。 |
| [0.14.5-beta.8 原版](https://github.com/lpossj/roomcast/releases/tag/v0.14.5-beta.8) | 保留最初发布的 Windows 客户端，由系统管理共享时的进程优先级。 |

这三个版本均为预发布版。每个发布页都提供便携版 EXE、解压版 ZIP 和带第三方组件源码的项目源码 ZIP。两份 beta.8 客户端显示的版本号相同，精简版文件名带 `Lite`。

[网页版](https://roomcast-2dy.pages.dev/) 基于 beta.8 原版，已适配手机竖屏、横屏和触摸操作。

## 和朋友一起看

1. **创建房间**　填写昵称和房间名，点击“创建并进入房间”。
2. **邀请好友**　点“邀请好友”。对方用手机或浏览器时，选择“复制网页观看链接”。桌面客户端也可以使用完整的 `roomcast://` 邀请链接。
3. **开始共享**　点击“共享屏幕”或“共享画面”，选择画面来源和声音，确认后开始共享。
4. **加入观看**　在想看的画面上选择“点击加入窗口”。可以单独调节共享声音、切换全屏或退出观看。

邀请链接包含房间访问凭据，请只发给可信成员。共享前请确认参与者知情同意，避免展示密码、通知和私人文件。

## 使用提示

- 网页主持房间时请保持页面在前台。手机锁屏、切到后台或浏览器回收标签页时，连接可能中断。
- 画质会随带宽、网络稳定性和设备性能变化。出现卡顿时，可以先降低共享分辨率或帧率。
- Windows 版提供原生采集和内置 OBS 采集。首次使用 OBS 时可能需要授权注册虚拟摄像头。
- Roomcast 使用 WebRTC 传输画面，建立连接时可能使用外部信令或中继服务。不同网络下的直连能力会有差异。

## 源码与文档

查找某个版本的源码时，请从对应的 [Release](https://github.com/lpossj/roomcast/releases) 下载项目提供的源码包。仓库默认分支的进度可能与已发布的客户端不同。

<details>
<summary>本地运行与构建</summary>

在项目根目录安装依赖。首次运行 Windows 客户端需要准备音频采集等运行组件，详见[组件说明](docs/LOOPBACK-CAPTURE-COMPLIANCE.md)。

```powershell
npm ci
npm run fetch:runtime
npm run setup
```

只构建网页时，在安装依赖后运行以下命令。

```powershell
npm run build
npm run package:web
```

网页文件输出到 `release/Roomcast-<版本号>-WebViewer/`。部署到 HTTPS 静态站点时请保留 `_headers`。自建网页入口可通过 `ROOMCAST_WEB_VIEWER_URL` 配置。

</details>

[使用教程](docs/使用教程与注意事项.md) · [更新日志](CHANGELOG.md) · [构建与发布](docs/RELEASING.md) · [贡献指南](CONTRIBUTING.md)

[隐私说明](PRIVACY.md) · [安全报告](SECURITY.md) · [使用规范](ACCEPTABLE_USE.md) · [商标说明](TRADEMARKS.md)

Roomcast 由 D4Y0 / Roomcast 维护，项目源码采用 [Apache License 2.0](LICENSE)。OBS Studio、EasyTier、Windows 音频采集组件等分别遵循各自的许可证，详见 [第三方声明](NOTICE) 和 [许可证清单](THIRD-PARTY-NOTICES.txt)。
