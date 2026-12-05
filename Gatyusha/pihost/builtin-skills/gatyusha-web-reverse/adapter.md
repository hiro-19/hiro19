# 适配器协议

`start_reverse_proxy` 默认加载 ES 模块；仅实现转换，不创建服务、不自行发包。

```js
export async function encodeRequest({url,method,headers,body}) {
  // body 是 UTF-8 字符串；需要二进制时使用另一个参数 bodyBytes（Buffer）。依据真实站点协议生成密文与签名。
  const wire = encryptAndSign(body); // 自己实现并验证
  return {headers:{'content-type':'application/json',...wire.headers},body:wire.body};
}
export async function decodeResponse({url,method,status,headers,body}) {
  return {headers:{'content-type':'application/json'},body:decrypt(body)}; // 自己实现并验证
}
```

函数不能更改目标 URL 或方法。返回 body 必须可转成 Buffer；headers 可省略。宿主按原始响应状态返回，调整正文长度并移除解密后失效的压缩标记。适配器应按协议处理错误响应，不能把解密错误伪装成成功。

宿主只放行已登记的站点、方法和精确路径或路径模板。上游使用配置的 MITM/全局代理，MITM CA 由宿主提供。内部关联标记由宿主维护并在离开 MITM 前剥离，不得覆盖或发送给目标。

适配器是受信任的本地 JS 扩展，不是恶意脚本沙箱。正常网络出口由宿主 runner 负责；不要导入网络库绕开发包流程。

输入正文为 body（UTF-8 字符串）和 bodyBytes（Buffer），两者表示同一份正文。HTTP 响应压缩由宿主先解开；不要把 Buffer 当普通对象 JSON.stringify。返回 body 可以是字符串或 Buffer；可额外返回 decoded:true/false，2xx 响应显式 decoded:false 会被报告为适配失败。
