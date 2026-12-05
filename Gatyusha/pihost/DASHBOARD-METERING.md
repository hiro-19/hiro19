# Dashboard 与 Token 计量

Dashboard 只读取逐次调用账本 llm_usage；不叠加 activity 和 conversation_activities，避免同一次任务对话被重复计算。原始活动和历史导入数据保留在原处。

## 口径

- 总量 = 未缓存输入 + 缓存读取 + 缓存写入 + 输出。
- 总输入包含三类输入；缓存命中率为缓存读取 / 总输入。
- 以实际调用时间按 Asia/Shanghai 自然日统计。7 天包含今天和此前 6 天；0 表示全部账本。
- 计量总览、配置分组、来源分组、每日趋势共享同一只读 REPEATABLE READ 快照与筛选。
- 错误、中断和重试的调用按已记录用量计入；没有返回的用量无法推算。本视图不承诺与供应商账单一致。
- 配置归属使用实际 profile_id；缺少 ID 时保留历史名称或单列“未归属配置”，不猜测今天的默认配置。
- 对话已关联任务时作为任务调用归属，但每条账本行只计一次。
- 业务建模单列来源；关联执行任务数量包含业务建模和已删除的历史任务，不等于任务列表中的可见任务数量。
- 选定范围内补齐没有调用的日期；聚合使用 bigint，避免累计值超过 int32。
- 历史缺失的配置/任务归属不能凭当前默认配置完整重建。

## 接口与入口

src/domains/observability/token-meter.ts 提供统一查询。GET /api/tokens/usage 和 /api/tokens/usage/calls 共用 days、profile、source、task 参数。明细另支持 page、page_size，最多每页 100 条，不返回请求/响应正文或 API 凭据。

前端为 web/src/app/(main)/dashboard/ 与 web/src/components/dashboard/token-panel.tsx。任务、风险、资产总览使用独立数据源；模型用量拥有独立筛选与刷新，某个接口失败不会使整个页面停止更新。

## 验证

    npm run typecheck
    GATYUSHA_CONFIG=<test-config> node --import tsx --test tests/token-meter.test.ts tests/dashboard-token-usage.test.ts

隔离测试覆盖跨午夜、空日期、配置改名、默认配置切换、未归属记录、相同模型不同配置、业务建模/任务对话、超过 32 位的累计值、分页对账，以及并发插入期间单响应快照一致性。

部署前还需与运行库直接求和核对，并验证桌面/平板/手机、深浅主题、日期/配置/来源/任务筛选、明细分页和空数据。
