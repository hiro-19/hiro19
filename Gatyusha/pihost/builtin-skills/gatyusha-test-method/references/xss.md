# XSS 与浏览器上下文

## 识别
确认输入落在HTML文本/属性、JS字符串、URL、CSS或DOM sink，跟踪原始响应到DOM编码/净化。反射/危险函数/HTML接受都不等于执行。

## 验证
1. 正常标记建立路径，按上下文使用无害console/测试DOM属性/标题标记；记录浏览器、CSP、身份和触发动作。
2. 反射型比较可执行实验、已转义对照和不存在输入；实际目标origin执行才有效，手工在控制台执行不作证。
3. 存储型由A写自有测试对象，B授权测试身份经正常页面查看；保存持久内容和B实际执行，之后清理。
4. DOM型跟location/hash/message到innerHTML/eval/URL；postMessage核对origin/source和接收者权限。
5. CSP/dangling markup等只按实际上下文展开；缺CSP不等于XSS，不向外站发真实token/私有正文。

## 判据
排除自我执行、纯文本、不可达内容、管理员本来允许模板。说明真实主体与触发条件，标记执行不直接升级账户接管。
