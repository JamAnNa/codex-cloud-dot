# Cloud DOT

> 本项目纯vibecoding开发，不能保证一定没有BUG

Cloud DOT 是一个面向 Codex 的手机远程协作插件。项目目标是让你离开电脑后，仍能用手机浏览器继续已有对话、查看进度和确认操作。任务始终在你自己的电脑上执行。

**1.12.3 随连接器自动启动本机共享服务。** 打开本地对话后，Cloud DOT 会检查并复用已有服务。服务未运行时，插件会在本机启动 Codex App Server。手机配对、跨网收发和远程审批尚未开放。

## 安装

电脑需能运行 `codex` 和 `node` 命令（Node.js 18 或更新版本）。连接器随插件提供，无需安装单独的 Cloud DOT 应用或第三方 npm 包。

```sh
codex plugin marketplace add JamAnNa/codex-cloud-dot --ref main
codex plugin add cloud-dot@jamanna-cloud-dot
codex plugin list --marketplace jamanna-cloud-dot --json
```

在返回的 `installed` 列表中找到 `cloud-dot@jamanna-cloud-dot`，确认 `enabled` 为 `true`。

## 在 Codex 里试用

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
node --test --test-concurrency=1 tests/connector.test.mjs tests/host.test.mjs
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
