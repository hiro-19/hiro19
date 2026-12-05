# JWT、OAuth/OIDC 与 SAML

## JWT
记录自有token的alg/kid/issuer/aud/sub/scope/exp及资源基线，解码正常。依源码/配置线索一次变更签名、算法、过期、aud/issuer或用途；由me/受保护操作证明接受后的真实身份。kid/jku/x5u仅用受控测试钥/端点核对信任边界，不爆破密钥；格式/解码成功不是认证成功。

## OAuth/OIDC
1. 捕获自有账号的client/redirect_uri/state/code/PKCE/nonce及token交换链。
2. state缺失/错误/另一自有会话分别验证；code一次性、过期、client/redirect/session绑定逐项核对。
3. 受控回调核对redirect精确匹配及实际发送自有code/token；普通开放跳转不等于登录劫持。
4. 正常verifier、错误verifier、缺失verifier对照；按客户端类型判断PKCE要求，不把所有confidential client一概定漏洞。
5. 消费端验证ID token签名/issuer/aud/nonce与access token用途/scope，自有两个测试客户端/会话交叉替换并复读身份。

## SAML
合法自有Response建基线；核对签名覆盖对象与消费端读的Assertion一致，Audience/Recipient/Destination/InResponseTo/有效期/重放绑定。缺签/篡改/包装候选须消费端接受且建立非预期授权测试身份；XML解码/错误栈不算成功。

## 输出
哪种凭据在哪个消费端越过何种约束，真实身份和独立操作证据脱敏记录；配置缺失与实际效果分开。
