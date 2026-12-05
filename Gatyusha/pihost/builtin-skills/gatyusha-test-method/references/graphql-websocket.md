# GraphQL 与 WebSocket

## GraphQL
真实流量定位端点，以__typename/已知合法业务查询建基线。Introspection是schema可见，不是越权。自有A/B对象逐一验证resolver、嵌套字段、mutation、批量alias逐项授权。比较正常/不存在/匿名/另一授权主体，核对私有canary；订阅授权与持续校验单独做。小深度/小分页，不制造高复杂度查询压力。

## WebSocket/Socket.IO
记录合法握手Cookie/token/Origin/子协议/namespace/消息schema。101仅连接，正常自有对象消息→替换B测试对象→不存在对象，核对真实读写。
受控第二origin真实浏览器检查是否携带身份且读取私有测试消息/完成操作；缺Origin校验本身不够。退出/token失效后旧连接与新握手分别核验，不订阅未知真实频道，结束关闭连接。

## 判据
schema/握手/事件名是入口信息；跨主体私有数据/状态是独立效果，一个消息类型不代表所有namespace。
