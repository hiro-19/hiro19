# Gatyusha 品牌背景与单框登录

当前登录及初始化页采用深墨绿色石面，登录框居中，桌面最大宽度 480px，手机端按可用宽度收缩。仅保留顶部小尺寸品牌 Logo；不使用大头像或双栏。登录框通过天然石纹、轻微切边、底部厚度和凹槽式输入区域表现材质。两个主题偏好下均保持深绿色基调。

内部工作台保留既有较简洁的样式，本轮没有修改 web/src/styles/gatyusha-stone.css。背景层不接收指针事件，不参与键盘焦点，没有持续动画。

## 素材

- web/public/brand/forest-stone-v1.webp：背景及工作台淡纹理，1672×941，约 67 KB。
- web/public/brand/marble-panel-v2.webp：单登录框的深绿石面，1672×941，约 70 KB。

两张材质均使用内置 image_gen 生成，再编码为 WebP。用户提供的 Logo 保持原有轮廓。生成原图及已放弃的灰色/双栏试稿保留在本地 artifacts/design/，不进入发布包。

## 面板材质生成提示词

以下是材质生成时的原始提示词；图像本身不包含头像或界面，当前版仅将材质用于单登录框。

> Asset type: material texture for an actual website sign-in panel, not a UI mockup. Wide landscape 16:9. A flat frontal close-up of a single continuous slab of honed deep bottle-green marble, substantial and refined. Dense fine crystalline stone, smooth satin finish, faint translucent mineral depth. Base colors #17392B, #244635, muted dark malachite green; restrained pale grey-green and warm calcite hairline veins, only tiny traces of aged bronze. Broad gentle grazing light, subtle highlights within the stone. The outer margins carry the visible flowing marble veins. Keep the central LEFT 45 percent calm and almost vein-free for a separately placed brand portrait, and the central RIGHT 45 percent quiet for readable form controls; fine veins may sweep near the top, bottom and far right edge. The stone itself should remain visibly natural, with a richer and smoother finish than rough basalt. Quiet, dignified, heavy, architectural. Entire canvas is material, no border, no frame, no bevel baked into image, no room or scene, no seams or tiles, no objects, no portraits, no people, no words, no letters, no emblems or logos, no user interface, no neon, no bright emerald sheen, no flashy gold cracks, no broad white stripes. Low-to-medium contrast. The exact logo and the form will be composed in HTML/CSS afterwards.

## 验证

生产静态构建及浏览器检查使用独立临时实例。验证居中单框、尺寸、大头像/双栏移除、深绿色材质、手机及笔记本尺寸、密码显隐、登录和后台配置入口。表单结构的初始化与错误校验沿用同轮单框版本的实际验证结果。后端功能验收数量不在本轮重新计算。

本地截图与检查结果保存在 artifacts/design/；测试配置和账户不随源码或镜像分发。
