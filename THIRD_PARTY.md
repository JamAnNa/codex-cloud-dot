# 第三方依赖

下列文件保留各自许可，Cloud DOT 的许可不替代第三方许可。网页与插件不从 CDN 动态下载依赖。

| 组件 | 版本 | 用途 | 许可 |
| --- | --- | --- | --- |
| [@modelcontextprotocol/ext-apps](https://www.npmjs.com/package/@modelcontextprotocol/ext-apps/v/1.7.5) | 1.7.5 | 插件面板与宿主通信，使用官方 app-with-deps 浏览器包 | [项目许可](plugins/cloud-dot/vendor/mcp-apps.LICENSE) |
| [qrcode-generator](https://www.npmjs.com/package/qrcode-generator/v/2.0.4) | 2.0.4 | 电脑本地生成二维码 | [MIT](plugins/cloud-dot/vendor/qrcode.LICENSE) |
| [jsQR](https://www.npmjs.com/package/jsqr/v/1.4.0) | 1.4.0 | 在手机本地识别二维码 | [Apache-2.0](web/vendor/jsqr.LICENSE.txt) |
| [ws](https://www.npmjs.com/package/ws/v/8.23.4) | 8.23.4 | 电脑端 WebSocket 客户端 | [MIT](plugins/cloud-dot/vendor/ws/LICENSE) |
| [gorilla/websocket](https://github.com/gorilla/websocket/tree/v1.5.3) | 1.5.3 | Go 中转服务 | [BSD-2-Clause](relay/websocket.LICENSE) |

桌面安装包包含 [Node.js 24.24.0](https://nodejs.org/dist/v24.24.0/) 的平台可执行文件与原始许可文件 `runtime/LICENSE`。该运行时仅由插件使用，不添加到系统路径。

JavaScript 依赖来自对应版本 npm 发布包，校验 npm 官方注册表的 SHA-512 完整性值后提取。Go 依赖由 `relay/go.mod` 和 `relay/go.sum` 固定。
