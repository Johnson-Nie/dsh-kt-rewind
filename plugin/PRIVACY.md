# Privacy

`dsh-kt-rewind` 是本地 DeepSeek Harness 插件。

- 只读取对话消息、会话元数据、工作区/会话列表与插件自己的数据目录（`~/.dsh/kt-rewind` 或 `$DSH_HOME/kt-rewind`）；不读无关个人文件。
- 不添加遥测、统计、广告或托管账号，不向第三方发送数据。对话交接摘要通过宿主配置的 LLM 服务生成（由用户自己的 DSH 配置决定去向）。
- 会在插件数据目录写入：检查点（DSH 存储域）、回退归档、整理状态/审计、回收站；移入回收站的会话目录整目录移到插件 `trash/`，恢复时移回原位置。
- 宿主配置唯一例外：`subagentModelSync` 默认 `off`；仅用户主动设为 `mirror` / `prune-only` 后，同步器经宿主 `settings.mutate` 写 `subagent-model-selection-settings.allowedModels`，由宿主持久化到当前 profile patch；关闭/卸载不自动恢复原手工白名单。
- 卸载包不会自动删除已写入的插件数据或 DSH 会话日志。
