# 自部署 Cloud DOT

准备一个独立域名、手机信任的 TLS 证书、宿主机 Nginx，以及 Docker 或 Podman。手机网页、健康检查和 WebSocket 共用一个 HTTPS 站点。中转容器只在宿主机回环地址发布端口，公网只需开放 HTTPS。每个站点运行一个中转实例，配对双方必须连到同一进程。

## 直连组件

手机网页只需要 WebSocket 中继。P2P 还需要配套客户端和受限的临时节点授权，详见[接入说明](../APP/README.md)。手机客户端暂不开源。

从 1.12.31 起，打包脚本还会构建桌面端网络辅助程序。请安装 Go 1.26.1 和 Python 3.10 或更高版本。推荐先运行 `python native/build.py --out build/native`，再设置 `export DOT_NATIVE_DIR="$PWD/build/native"`。请保留同目录生成的第三方许可文件。构建和安装不需要手机客户端源码。

## 1. 在本地打包

在仓库根目录用 POSIX shell 执行。将文中的示例域名换成自己的域名。`DOT_ORIGIN` 填写浏览器实际显示的 HTTPS 站点源，非默认端口要保留，末尾不带斜线、路径或参数。换到部署主机或新终端后也要执行同一条 `export`。

```sh
export DOT_ORIGIN='https://dot.example.com'
python scripts/build_web.py dist/cloud-dot
```

打包脚本会从 Node.js 官方站点获取各平台的运行时，按脚本内固定的 SHA-256 校验。首次打包需要联网，下载缓存位于 `build/node/`，可用 `--runtime-cache` 指定缓存目录。构建环境需要 Python 3.10 或更新版本，支持 gzip 和 xz。

目标目录须尚不存在。更新时用新目录打包。将生成的 `dist/cloud-dot/` 内容一起放入站点根目录，保留 `vendor/` 和 `install/`。请允许浏览器加载 `/installer.mjs`，并允许终端下载 `/install/` 下的版本化 `.tar.gz` 安装包。不要混用不同构建的页面和安装包。仓库、镜像归档、证书和私钥均放在站点目录之外。

### 主屏幕应用和推送

在独立 HTTPS 站点根目录部署完整静态目录，包括 `manifest.webmanifest`、`sw.js`、`pwa.mjs` 和 `icons/`。按 [Nginx 示例](nginx.conf) 配置文件类型、`manifest-src` 和 `worker-src`。有路径允许列表时一并放行这些文件。请不要让代理改写静态资源内容，离线缓存会校验构建时记录的文件摘要。

自部署无需另建推送服务器或配置共享推送密钥。配对电脑生成独立密钥并直接连接浏览器分配的 Web Push 服务。电脑侧需能访问对应的推送服务，手机用户需要自行授权。只在内网运行且无法访问推送服务时，在线对话仍可使用。

### 可选的签名发布与自动更新

每个站点使用自己的发布密钥，互不依赖。上面未传入密钥的构建命令仍可用于手动更新。要让从本站安装的电脑自动更新，请在受信任的构建机上安装 Python 的 `cryptography`，首次发布时生成一把专用密钥。

```sh
python -m pip install cryptography
python scripts/release_signing.py --init-key "$HOME/.config/cloud-dot-publisher/release.key"
```

第一次及以后每次发布都使用下面的命令，目标目录须尚不存在。每次发布使用新版本号，避免复用同一个安装包文件名。

```sh
python scripts/build_web.py dist/cloud-dot --signing-key "$HOME/.config/cloud-dot-publisher/release.key"
```

构建产物包含公钥和签名清单。将安装包先发布到本站的 `/install/`，可下载后再切换网页和 `/install/release.json`。若反向代理使用允许列表，请放行清单的 HTTPS GET 请求，避免长期缓存。客户端无需 Git 和系统 Node.js，下载不跟随跨站重定向。

保留发布私钥，不要放进仓库、容器或站点目录。Windows 上的密钥文件受当前用户 DPAPI 保护，后续签名需要使用原电脑和用户。其他系统上请保留仅所有者可读写的文件权限。更换密钥或迁移下载域名后，用户需要从新站点重新安装一次以确认新的信任来源。

选择与部署主机架构一致的构建环境。两种引擎共用 [Containerfile](../Containerfile)，运行镜像只含非特权 Go 程序和许可文件。

**Docker**

```sh
docker build -f Containerfile -t localhost/cloud-dot-relay:local .
docker save -o dist/cloud-dot-relay.tar localhost/cloud-dot-relay:local
```

**Podman**

```sh
podman build -f Containerfile -t localhost/cloud-dot-relay:local .
podman save -o dist/cloud-dot-relay.tar localhost/cloud-dot-relay:local
```

异机部署时传送镜像归档、网页产物和所用模板。在部署主机的归档目录执行 `docker load -i cloud-dot-relay.tar` 或 `podman load -i cloud-dot-relay.tar`。同机部署可跳过 `save` 和 `load`。

## 2. 在部署主机启动中转

以下三种方式任选一种。先在当前终端设置好 `DOT_ORIGIN`。缺少该变量时，启动命令会提示并停止，设置后重新执行即可。

**Docker Compose**，在 [compose.yaml](../compose.yaml) 所在目录使用已构建或导入的镜像。

```sh
docker compose up -d --no-build --pull never
```

同机从源码启动时，也可在仓库根目录直接运行 `docker compose up -d --build`，省去单独构建镜像的步骤。

**Docker**

```sh
docker run -d --name cloud-dot-relay --restart unless-stopped \
  --read-only --cap-drop ALL --security-opt no-new-privileges \
  --env DOT_ORIGIN="${DOT_ORIGIN:?请先设置 DOT_ORIGIN}" \
  --publish 127.0.0.1:18080:8080 localhost/cloud-dot-relay:local
```

**Podman**

```sh
podman run -d --name cloud-dot-relay --restart unless-stopped \
  --read-only --cap-drop ALL --security-opt no-new-privileges \
  --env DOT_ORIGIN="${DOT_ORIGIN:?请先设置 DOT_ORIGIN}" \
  --publish 127.0.0.1:18080:8080 localhost/cloud-dot-relay:local
```

## 3. 配置宿主机 Nginx

在 Nginx 的 `http` 块中引入 [nginx.conf](nginx.conf) 的 `server` 块。先按本机环境调整以下内容。

- 将 `server_name` 和安全策略里的 `wss://dot.example.com` 一并换成自己的域名。使用非默认端口时，同步修改 `listen`、策略中的 WSS 端口和 `DOT_ORIGIN`，`server_name` 只写主机名。
- 将 `root` 指向包含 `index.html` 的网页目录，`ssl_certificate` 和 `ssl_certificate_key` 指向证书链和私钥。模板中的相对路径仅作示例。
- 保留 `/ws` 的升级头和客户端原始 `Origin`。调整本地端口时，同时修改容器映射及两处 `proxy_pass`。

修改后重载 Nginx。

```sh
nginx -t && nginx -s reload
```

## 4. 连接插件

电脑端打开「插件 → Cloud DOT」，在「中转服务器」填写与 `DOT_ORIGIN` 一致的 HTTPS 地址，保存后点「配对」。手机浏览器访问同一站点，扫描电脑上显示的二维码，在电脑上确认。

切换中转站点前先解除旧配对，更新站点配置后重新扫码。若更改容器的环境变量，需要用新值重新创建容器。
