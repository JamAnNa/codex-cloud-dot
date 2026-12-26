# Cloud DOT

> 本项目纯vibecoding开发，不能保证一定没有BUG

Cloud DOT 是一个面向 Codex 的手机远程协作插件。项目目标是让你离开电脑后，仍能用手机浏览器继续已有对话、查看进度和确认操作。任务始终在你自己的电脑上执行。

**1.12.6 支持设备配对。** 在 [Cloud DOT](https://dot.edai.work) 扫码一次，就能在这台电脑当前用户可见的本地项目中切换对话、查看历史、新建对话并处理单次审批。无需在手机上输入模型密钥。已批准的配对不设自动到期时间。

## 安装

电脑需能运行 `codex` 和 `node` 命令（Node.js 18 或更新版本）。连接器随插件提供，无需安装单独的 Cloud DOT 应用或第三方 npm 包。

```sh
codex plugin marketplace add JamAnNa/codex-cloud-dot --ref main
codex plugin add cloud-dot@jamanna-cloud-dot
codex plugin list --marketplace jamanna-cloud-dot --json
```

在返回的 `installed` 列表中找到 `cloud-dot@jamanna-cloud-dot`，确认 `enabled` 为 `true`。

## 用手机继续对话

1. 在电脑上打开任一条本地 Codex 对话，发送「开启 Cloud DOT 配对」。手机会优先打开这条对话。
2. 在同一台电脑的浏览器打开返回的本机管理地址。手机可扫码，或在电脑页面点「复制手机邀请链接」，在手机浏览器打开复制的链接。若手动粘贴到 [dot.edai.work](https://dot.edai.work)，请使用含 `#pair=` 的完整手机邀请。以 `127.0.0.1` 开头的本机地址只能用于电脑管理。
3. 核对手机和电脑屏幕上的六位数字，完全一致后在电脑上确认。不要转发链接或截图。二维码三分钟后过期，超时可重新开启配对。
4. 在手机上点顶部对话标题，按项目筛选或搜索标题。列表可分页，项目来自电脑上已加载的本地对话。点「新建对话」选择项目，发送首条消息后保存。
5. 历史主要显示用户输入与模型最终回复，可向前加载。发送前请确认当前项目和对话。若对话正由其他进程占用，请等其释放再发送，插件不会排队补发。

从 1.12.4 升级时，原手机授权仅覆盖一条对话。请先解除旧配对，再在加载了新版插件的对话中重新扫码，由电脑明确批准设备访问。

### 审批

手机可以对本次手机请求触发的命令或文件变更选择「仅允许这一次」或「拒绝」。先核对命令全文、工作目录或变更详情。断开网络不会自动做出决定。未处理的审批在重连后会重新核对，超过三分钟、缺少完整信息、内容过长或涉及额外授权时需在电脑上处理。对话中其他任务的审批不会转发到手机。

### 配对和隐私

- 只批准自己的手机。持有配对权限的人可以查看本地历史、发起任务、消耗额度并审批执行操作。当前每个 Codex 配置目录绑定一台手机。手机可主动解除，电脑端可在任意已加载新版插件的对话中发送「解除 Cloud DOT 配对」。解除不会取消已提交的任务。
- 电脑和手机重启后可自动重连。Windows 使用当前系统用户的 DPAPI 保护授权数据，其他平台使用用户专属目录与文件权限。手机通过 IndexedDB 保留不可导出的设备密钥、通道标识和最后选择的对话编号，不保存正文。清除浏览器数据、更换浏览器或丢失设备密钥后，需要在电脑上解除旧绑定再配对。电脑离线时，手机解除只能清除本地绑定。
- 配对按本机配置和登录身份隔离。ChatGPT 登录切换账号后，原配对不能访问新账号。使用 API Key 或本地模型时，Codex 不一定提供个人 ID，此时授权以系统用户的配置目录和认证方式为范围。请勿与其他人共用同一系统用户和配置目录。
- 文字与审批详情由两端通过 Web Crypto AES-GCM 加密。中转服务只能看到连接地址、通道标识、时序和密文长度，不写入会话记录。原 Codex 对话及模型供应商仍按各自的设置处理内容。
- 保持电脑联网且唤醒。手机断线时不自动重发上一次请求。若显示「未能确认」，先在电脑对话中核对，避免重复执行。

## 检查连接

1. 在本地对话中发送「检查 Cloud DOT 的连接状态」。插件会检查本机服务，必要时尝试启动服务。这一步不发送自检消息。
2. 如果本机服务可用，发送「用 Cloud DOT 给当前对话发一条唤醒自检消息」。这个操作会额外触发一次模型请求，使用当前对话的额度。
3. 插件约两秒后尝试投递固定消息。只有当前对话出现新一轮回复，且回复中的自检码与本次一致，才说明唤醒成功。

### 服务何时运行

Codex 加载连接器时会触发启动。若 Codex 延迟加载插件，首次检查状态也会触发启动。无需手动启动 App Server。插件不注册系统开机任务，不启用公网监听，也不要求提供模型密钥。

连接器正常退出时只停止自己启动的服务，已有服务继续运行。若启动服务的连接器退出，其他会话可能短暂失去连接，下次检查状态或发起自检时会尝试恢复。请保持电脑唤醒和 Codex 运行。

若状态仍不可用，请检查当前用户能否运行 Codex CLI，确认版本支持 [本机套接字](https://developers.openai.com/codex/app-server) 且配置目录可写，然后重新检查连接状态。投递前服务断开会取消本次发送，插件不会在恢复后自动补发。

已入队却没有回复时，先检查队列和对话记录，避免重复扣费。自检只传固定短句和随机码，不接受指定其他对话或自定义消息。普通状态查询不会发送自检消息。

同一连接器进程在提交结束后保留 10 分钟的内存回执。同一对话、同一请求编号的重试会返回原回执。进程退出后记录即丢失，重新发起一次新的测试会使用新的请求编号。

## 本地验证

在仓库根目录运行以下命令。开发验证另需 Python 3.10 或更新版本。最后一项针对 Windows，使用 PowerShell 7.4 或更新版本。

```sh
node --test --test-concurrency=1 tests/connector.test.mjs tests/host.test.mjs tests/conversation.test.mjs tests/pairing.test.mjs
python scripts/verify.py
python scripts/verify_threads.py
python scripts/verify_catalog.py
python scripts/verify_conversation.py
python scripts/verify_approval.py
python scripts/verify_sync.py --idle-seconds 65
```

验证脚本使用临时 Codex 目录和合成对话。对话测试通过本机回环地址上的模拟模型返回固定回复，不使用真实账户或付费模型。可选的公网联调需要设置环境变量 `DOT_LIVE_TEST=1`，再运行 `node --test tests/pairing.test.mjs` 和 `python scripts/verify_mobile.py`。后者会向手机端测试逻辑传递一次加密的合成审批，并核对拒绝结果。

设备重连验收同样需要 `DOT_LIVE_TEST=1`，然后运行 `python scripts/verify_device.py`。详见[验证记录与适用范围](docs/verification.md)和[第三方依赖说明](THIRD_PARTY.md)。

## 许可

本项目采用 [MIT + NO CLAUDE（MITNC-1.0）](LICENSE)，对应标识为 `LicenseRef-MITNC-1.0`。

未被许可条款排除的个人和组织可以商用、修改和再分发本项目，并须保留相应声明与排除条款。第 2 条规定了对 Anthropic 及相关主体的限制，也说明了独立用户自行选择工具的权利。具体范围以 [LICENSE](LICENSE) 为准。

许可文本取自 [the-shop/mitnc 的 1.0 版本](https://github.com/the-shop/mitnc/blob/8dea197056e82416279401cd7223d6ff8ad0f198/versions/MITNC-1.0/LICENSE)，仅替换版权署名。
