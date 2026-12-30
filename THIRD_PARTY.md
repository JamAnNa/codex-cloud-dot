# 第三方依赖

下列文件保留各自许可，Cloud DOT 的许可不替代第三方许可。网页与插件不从 CDN 动态下载依赖。

| 组件 | 版本 | 用途 | 许可 |
| --- | --- | --- | --- |
| [@modelcontextprotocol/ext-apps](https://www.npmjs.com/package/@modelcontextprotocol/ext-apps/v/1.7.5) | 1.7.5 | 插件面板与宿主通信，使用官方 app-with-deps 浏览器包 | [项目许可](plugins/cloud-dot/vendor/mcp-apps.LICENSE) |
| [qrcode-generator](https://www.npmjs.com/package/qrcode-generator/v/2.0.4) | 2.0.4 | 电脑本地生成二维码 | [MIT](plugins/cloud-dot/vendor/qrcode.LICENSE) |
| [jsQR](https://www.npmjs.com/package/jsqr/v/1.4.0) | 1.4.0 | 在手机本地识别二维码 | [Apache-2.0](web/vendor/jsqr.LICENSE.txt) |
| [Tailscale tsnet](https://github.com/tailscale/tailscale/tree/v1.94.2/tsnet) | 1.94.2 | 桌面插件的临时用户态组网 | [BSD-3-Clause](https://github.com/tailscale/tailscale/blob/v1.94.2/LICENSE) |
| [ws](https://www.npmjs.com/package/ws/v/8.23.4) | 8.23.4 | 电脑端 WebSocket 客户端 | [MIT](plugins/cloud-dot/vendor/ws/LICENSE) |
| [web-push](https://www.npmjs.com/package/web-push/v/4.0.0) | 4.0.0 | 电脑端生成 VAPID 密钥、签名并加密 Web Push 通知 | [MPL-2.0 及随附依赖许可](plugins/cloud-dot/vendor/web-push/LICENSE) |
| [gorilla/websocket](https://github.com/gorilla/websocket/tree/v1.5.3) | 1.5.3 | Go 中转服务 | [BSD-2-Clause](relay/websocket.LICENSE) |

桌面安装包包含 [Node.js 24.24.0](https://nodejs.org/dist/v24.24.0/) 的平台可执行文件与原始许可文件 `runtime/LICENSE`。该运行时仅由插件使用，不添加到系统路径。

JavaScript 依赖来自对应版本 npm 发布包，校验 npm 官方注册表的 SHA-512 完整性值后提取。Go 依赖由 `relay/go.mod` 和 `relay/go.sum` 固定。

## Web Push 依赖

插件随附的 `vendor/web-push/index.cjs` 由 esbuild 0.28.2 在独立构建目录生成。它只引入 [web-push 4.0.0 源码](https://github.com/web-push-libs/web-push/tree/v4.0.0/src) 中的 VAPID 与加密模块及其运行依赖。`http_ece` 的解密函数用于离线测试，构建时关闭密钥调试输出。用户安装和运行时无需 npm。

[随包许可文件](plugins/cloud-dot/vendor/web-push/LICENSE) 列出所有打包组件的源码下载地址、版本、SHA-512 完整性值和许可。按这些版本准备依赖后，将下列入口保存为 `entry.mjs`。

```js
export {generateVAPIDKeys, getVapidHeaders} from "./node_modules/web-push/src/vapid-helper.js";
export {encrypt} from "./node_modules/web-push/src/encryption-helper.js";
export {decrypt} from "http_ece";
```

用下列参数打包。保留原始许可和源码地址，并确认成品只依赖 Node 内置模块。

```sh
esbuild entry.mjs --bundle --platform=node --target=node24 --format=cjs --minify \
  --legal-comments=inline --define:process.env.ECE_KEYLOG='"0"' \
  --banner:js='/* web-push 4.0.0, MPL-2.0. Copyright 2015 Marco Castelluccio. See LICENSE for sources and all notices. */' \
  --outfile=index.cjs
```

## 桌面网络辅助程序

[构建脚本](native/build.py)使用锁定版本的 Go 模块，在临时副本中为 tsnet 日志初始化添加功能开关判断。发布包内的 `runtime/dot-mesh-NOTICES.txt` 随辅助程序提供 Go 运行时及其依赖的许可声明。构建参数和版本升级时的核对步骤见[辅助程序说明](native/README.md)。
