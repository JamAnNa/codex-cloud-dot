# Cloud DOT

> 本项目纯vibecoding开发，不能保证一定没有BUG

Cloud DOT 是一个面向 Codex 的手机远程协作插件。项目目标是让你离开电脑后，仍能用手机浏览器继续已有对话、查看进度和确认操作。任务始终在你自己的电脑上执行。

**当前版本 1.12.1 只提供安装验证和插件说明。** 手机配对、消息转发、远程审批和后台连接尚未实现。此版本不启动后台服务，也不需要你输入 API Key。

## 安装

在已安装 Codex CLI 的电脑上运行以下命令，添加本项目的插件源并安装 Cloud DOT。

```sh
codex plugin marketplace add JamAnNa/codex-cloud-dot --ref main
codex plugin add cloud-dot@jamanna-cloud-dot
codex plugin list --marketplace jamanna-cloud-dot --json
```

在返回的 `installed` 列表中找到 `cloud-dot@jamanna-cloud-dot`，确认 `enabled` 为 `true`。新建一个 Codex 对话，输入「介绍 Cloud DOT 当前版本支持的功能」。插件说明会列出已实现的功能和仍在开发的部分。

## 本地验证

在仓库根目录运行以下命令。验证脚本只依赖 Python 3.10 及以上版本和本机 Codex CLI。

```sh
python scripts/verify.py
```

脚本使用临时 Codex 目录安装当前工作树中的插件，检查插件清单、许可证和运行时加载结果。它不会修改日常使用的 Codex 配置，也不会发起模型请求。

下一阶段的验证范围见[连接与对话验证计划](docs/verification.md)。

## 许可

本项目采用 [MIT + NO CLAUDE（MITNC-1.0）](LICENSE)，对应标识为 `LicenseRef-MITNC-1.0`。

未被许可条款排除的个人和组织可以商用、修改和再分发本项目，并须保留相应声明与排除条款。第 2 条规定了对 Anthropic 及相关主体的限制，也说明了独立用户自行选择工具的权利。具体范围以 [LICENSE](LICENSE) 为准。

许可文本取自 [the-shop/mitnc 的 1.0 版本](https://github.com/the-shop/mitnc/blob/8dea197056e82416279401cd7223d6ff8ad0f198/versions/MITNC-1.0/LICENSE)，仅替换版权署名。
