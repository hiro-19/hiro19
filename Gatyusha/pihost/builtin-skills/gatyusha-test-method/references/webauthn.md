# WebAuthn/FIDO 状态绑定

## 建链
FIDO2 options/result与FIDO1 Reg/Auth/Dereg分开，记录账号、RP/App、origin、challenge、session、credentialId和版本；自有账号用浏览器/测试认证器完成合法链。

## 方法
1. options：自有已注册账号与确定不存在随机账号比较allowCredentials/excludeCredentials、大小/时延/业务错误，低频重复排噪；空数组可能是隐私设计，credentialId不是私钥。
2. 注册options→result：在自有可恢复账号验证challenge一次性/过期及账号/session/RP/origin绑定，一次一字段。fmt:none可能是合法策略，缺跨账号绑定才需跟进。
3. result成功后复读凭据列表，再真实assertion登录；持久化、登录、管理员权限分段证明，不从注册推断平台接管。
4. assertion按实际流程核对challenge/origin/rpIdHash/userHandle/签名及UV/UP。同步passkey计数依语义判断，固定计数不单独判绕过。
5. FIDO1先确认版本支持，分别验证Reg/Auth/Dereg状态；500/sessionId回显/废弃路由不作成功。

## 约束
凭据增删仅专用账号及既有许可，需清理路径；范围内租户分别验证，租户关闭注册不等于全局补丁。声明没走通的链段与真正影响。
