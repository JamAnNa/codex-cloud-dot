# Cloud DOT

> 本项目纯vibecoding开发，不能保证一定没有BUG

Cloud DOT 是一个面向 Codex 的手机远程协作插件。项目目标是让你离开电脑后，仍能用手机浏览器继续已有对话、查看进度和确认操作。任务始终在你自己的电脑上执行。

**1.12.2 提供本地连接检查和对话唤醒自检。** 手机配对、跨网收发和远程审批尚未开放。插件不监听公网端口，不需要你向它提供模型密钥。

## 安装

电脑需能运行 `codex` 和 `node` 命令（Node.js 18 或更新版本）。连接器随插件提供，无需安装单独的 Cloud DOT 应用或第三方 npm 包。

```sh
codex plugin marketplace add JamAnNa/codex-cloud-dot --ref main
codex plugin add cloud-dot@jamanna-cloud-dot
codex plugin list --marketplace jamanna-cloud-dot --json
```

在返回的 `installed` 列表中找到 `cloud-dot@jamanna-cloud-dot`，确认 `enabled` 为 `true`。

## 在 Codex 里试用

1. 打开一个已保存的本地对话，发送「检查 Cloud DOT 的连接状态」。这一步只检查连接器、本机服务和当前对话上下文。
2. 如果本机服务可用，发送「用 Cloud DOT 给当前对话发一条唤醒自检消息」。这个操作会额外触发一次模型请求，使用当前对话的额度。
3. 插件约两秒后尝试投递固定消息。只有当前对话出现新一轮回复，且回复中的自检码与本次一致，才说明唤醒成功。

**电脑开机并不代表本机服务可用。** 可用 `codex app-server daemon version` 检查本机服务。服务未运行时，自检会停止且不入队。请确认正在使用的 Codex 支持共享后台服务，并在已接入该服务的对话中测试。插件不会替你切换或重启现有会话。

已入队却没有回复时，先检查队列和对话记录，避免重复扣费。自检只传固定短句和随机码，不接受指定其他对话或自定义消息。普通状态查询不会发送自检消息。

同一连接器进程在提交结束后保留 10 分钟的内存回执。同一对话、同一请求编号的重试会返回原回执。进程退出后记录即丢失，重新发起一次新的测试会使用新的请求编号。

## 本地验证

在仓库根目录运行以下命令。开发验证另需 Python 3.10 或更新版本。最后一项针对 Windows，使用 PowerShell 7.4 或更新版本。

```sh
node --test --test-concurrency=1 tests/connector.test.mjs
python scripts/verify.py
python scripts/verify_threads.py
python scripts/verify_sync.py --idle-seconds 65
```

验证脚本使用临时 Codex 目录和合成对话。对话测试通过本机回环地址上的模拟模型返回固定回复，不使用真实账户或付费模型。

详见[验证记录与适用范围](docs/verification.md)。

## 许可

本项目采用 [MIT + NO CLAUDE（MITNC-1.0）](LICENSE)，对应标识为 `LicenseRef-MITNC-1.0`。

未被许可条款排除的个人和组织可以商用、修改和再分发本项目，并须保留相应声明与排除条款。第 2 条规定了对 Anthropic 及相关主体的限制，也说明了独立用户自行选择工具的权利。具体范围以 [LICENSE](LICENSE) 为准。

许可文本取自 [the-shop/mitnc 的 1.0 版本](https://github.com/the-shop/mitnc/blob/8dea197056e82416279401cd7223d6ff8ad0f198/versions/MITNC-1.0/LICENSE)，仅替换版权署名。
