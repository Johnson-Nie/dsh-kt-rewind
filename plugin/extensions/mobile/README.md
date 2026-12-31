# Mobile extension（仓库内开发产物）

`extensions/mobile/` 是 AI-HUB 移动端扩展的可选产物，不在 npm 包（`dsh-kt-rewind`）中发布，也不参与 DSH 插件运行时加载。插件本体在 npm 包内即可完整工作；需要移动端扩展时从仓库 checkout 使用：

```sh
node scripts/mobile-ext-sync.mjs --once
```

该脚本把 `extensions/mobile/` 同步到 `~/.dsh/extension-dev/dsh-kt-rewind.mobile/` 供 AI-HUB 本地加载。`package.json` 的 `dshMobileDataServices` 仍保留，用于声明移动端扩展可访问的宿主数据服务；`dshMobileExtensions` 目录指针已移除，因为 npm 包不带该目录。
