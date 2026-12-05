# CORS、CSRF、Host 与重定向

## CORS
自有私有资源基线，受控第二origin真实浏览器带凭据发请求，检查预检/实际ACAO/ACAC/Cookie SameSite和JS能否读私有canary。Origin反射、*、curl能读不等于浏览器泄露，公共API允许跨域可能正常。

## CSRF
自有可恢复状态，合法请求→缺/错/另一会话token→受控站点浏览器请求；核对Cookie、SameSite、Origin/Referer与真实状态改变。匿名发token、无凭据JSON API不能单独报。

## Host/开放跳转
捕获重置链接、绝对Location、回调、缓存键基线，受控Host/forwarded变体核对真实邮件/跳转/缓存。只能本机直连控制Host要写攻击前提。
受控跳转域名是否实际接收自有code/token，允许业务外链与敏感凭据外发分开，普通跳转不是接管。

## CRLF
已有进入头字段的证据再试编码换行，核对原始字节是否新头/消息，而非转义echo；不在共享连接拆入他人请求。缓存效果独立验证。
