# FallVault 浏览器插件

Windows 上的 Chrome 和 Edge 共用这一份 Manifest V3 插件。需要搭配侧栏有「浏览器插件」入口的 FallVault 桌面端。本地加载用的目录为 `browser-extension/dist`。

## 安装与配对

1. 打开并解锁 FallVault，在左侧栏选择「浏览器插件」，点击「新增配对码」。配对前请保持窗口打开，关闭窗口或重新生成会使未使用的码失效。
2. 在 Chrome 打开 `chrome://extensions`，或在 Edge 打开 `edge://extensions`。开启开发者模式，选择「加载已解压的扩展程序」，选中含有 `manifest.json` 的 `dist` 目录。
3. 点击浏览器工具栏中的 FallVault，将配对码粘贴到插件弹窗，点击「配对」。如果插件提示打开桌面端，请在生成配对码后刷新插件。
4. 选择账号并点击填写。进入下一步密码页或验证器页面时，再次打开插件，选择相应的填写操作。同一标签页、同一来源下，最近三分钟内使用的账号在同类匹配中优先显示。

插件不会主动提交表单。网站自身可能在验证码填满后直接验证。请在填写前核对弹窗显示的域名。配对码可以在保险库解锁时授权读取匹配的凭据，请勿输入网页、发给他人或留在剪贴板历史中。

浏览器成功配对后，桌面端才会保存记录并显示配对编号。每个浏览器配置都可以单独新增配对码，已有配对仍然有效。插件顶部显示的配对编号对应桌面端列表中的一项。共用同一码的浏览器显示同一编号。

插件内的「断开配对」只清除当前浏览器配置保存的配对码。在桌面端按编号撤销，会让使用该码的所有浏览器失效。「撤销全部配对」会使全部配对码失效。

## 匹配规则

- 主网址和已关联网址按 HTTPS 主机名及端口精确匹配，忽略路径。默认还会推荐同一可注册域名、同一端口下的其他网站账号。例如，保存了 `manage.example.com` 后，在 `test.example.com` 也能看到该账号。不同的托管平台租户（如 `a.github.io` 和 `b.github.io`）不会按同一主域名推荐。
- 在桌面端编辑账号，展开「关联网址与规则」，每行添加一个网址或规则。完整网址和主网址一样按 HTTPS 主机名和端口匹配。规则只在域名第一段使用一个通配符，`*.example.org` 匹配一级子域名，`c{数字}-example.com` 匹配 `c3-example.com` 等数字编号的域名。
- 精确匹配的账号排在最前，其次是同主域名和规则推荐。找不到账号时，可以输入标题、用户名或网址，按回车搜索。
- 首次在未关联的网站填写时，请核对网址再确认。填写成功后，插件自动把当前 HTTPS 网站关联到该账号，无需等待登录结果。取消或填写失败时不会添加关联。可在桌面端「关联网址与规则」中移除关联。
- 只在用户打开插件后检查当前标签页的顶层文档。连接层可以在任意网页完成配对和在线检查，页面层默认只接受 HTTPS 来源。支持账号、密码、单个验证码框和带验证码标记的 6 位或 8 位分格输入框。页面跳转、输入框不可见、多组密码框、跨来源表单或 iframe 可能需要手动填写。
- 保险库锁定、桌面端离线、条目已移入回收站或确认后网页发生跳转时，不能获取凭据。插件不保存密码、验证码或验证器密钥。配对码保存在插件本地存储，最近使用的条目 ID、来源、标签页 ID 和时间保存在浏览器会话存储。
- 当前版本通过插件弹窗发起填写。不会在页面中长期注入脚本，也不会自动采集网页中的新密码。

## 本地开发

在仓库根目录使用 Node.js 22.18 或更高版本。匹配测试依赖桌面端的公共后缀列表，插件有单独的依赖和锁文件。

```powershell
npm ci
npm --prefix browser-extension ci
npm --prefix browser-extension run build
npm --prefix browser-extension test
```

`npm --prefix browser-extension run dev` 会监听源码变化并重建插件。构建后在扩展管理页刷新插件。测试使用临时内存数据库和模拟页面，不会读取真实保险库。

桌面端可在安装根目录依赖后使用 `npm run tauri:dev` 启动。要构建独立 Windows 可执行文件并验证通信模块，可在根目录执行以下命令。

```powershell
npm run build
cargo build --manifest-path src-tauri/Cargo.toml --release --locked
cargo test --manifest-path src-tauri/Cargo.toml --locked --test browser_bridge
```

扩展弹窗直接使用 `activeTab`、`scripting`、`nativeMessaging` 和 `storage`。共用协议在 `shared/browser.ts`。桌面端启用配对时，把 Native Messaging 主机 `com.fall.fallvault` 注册到当前用户的 Chrome 和 Edge。浏览器以标准输入输出模式启动同一份 FallVault 可执行文件，通过本地命名管道联系已运行的桌面端。无需监听 HTTP 端口。

本地加载的扩展 ID 固定在 manifest.json 的 key 中。使用同一份 dist 目录加载到多个 Chrome、Edge 或兼容 Chromium Native Messaging 的指纹浏览器时，扩展 ID 相同，均可共用当前用户注册的本地主机。桌面端会注册 Chrome、Chrome Beta、Chrome Dev、Chrome SxS、Edge、Edge Beta、Edge Dev 和 Chromium 浏览器族的用户级主机入口。具体指纹浏览器若使用厂商自定义的 Native Messaging 注册表路径，需要在该浏览器中按其文档映射到 com.fall.fallvault。
每个 Native Messaging 请求都有独立的请求 ID。桌面端可以并行处理来自多个浏览器窗口、Profile 或浏览器实例的请求，回复只会回到对应请求。
