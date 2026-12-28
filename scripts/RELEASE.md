# FallVault Windows x64 发布

桌面端和浏览器插件独立发布。只提高需要发布的组件版本，使用三段数字版本号。每个版本对应一个不可复用的 Git 标签。

| 组件 | 保持一致的版本文件 | 标签示例 | Release 附件 |
| --- | --- | --- | --- |
| 桌面端 | 根目录的 package.json、package-lock.json 及 src-tauri 下的 tauri.conf.json、Cargo.toml、Cargo.lock | desktop-v1.1.10 | FallVault-windows-x64.zip 及同名 .zip.sig |
| 插件 | browser-extension 下的 package.json、package-lock.json、public/manifest.json | browser-v0.1.1 | FallVault-Browser.zip 及同名 .zip.sig |

## 兼容性

在 `shared/release.json` 分别维护两个组件要求的对端最低版本。桌面端 1.1.10 兼容已安装的插件 0.1.0，插件 0.1.1 要求桌面端至少为 1.1.10。没有安装插件的电脑可以单独更新桌面端。升级通信协议时，先发布兼容旧插件的桌面端，避免两个组件相互等待。

两个包都包含受签名保护的 `release.json`，记录组件、版本、最低兼容版本、提交和逐文件 SHA-256。更新器只安装程序文件。每次改动插件功能或资源都要提高版本号。

## 本地打包

在项目根目录使用 Windows PowerShell 7 和原签名账户，按需要选择一条命令。省略 `-Build` 可复用现有构建产物。请确认产物对应当前提交。默认只生成本地文件。

```powershell
./scripts/release.ps1 -Component desktop -Build
./scripts/release.ps1 -Component browser -Build
```

压缩包和签名放在 `dist-releases/<标签>/`。桌面包只含程序和默认壁纸，插件包只含加载所需的文件。不要打包实际安装目录或修改插件的 manifest key。原安装目录需要当前用户可写。

签名密钥保存在签名机当前 Windows 用户的 CNG 密钥存储中，名称为 `FallVault.ReleaseSigning.v1`。客户端内置 `src-tauri/update-key.txt` 中的公钥。安装更新的电脑无需私钥。请保留原签名账户和机器。更换签名机前应先用原密钥发布能信任新公钥的过渡版本。若原密钥已丢失，旧客户端需要手动安装可信新版。`-InitializeKey` 仅用于全新项目首次初始化。

## 验证

```powershell
./scripts/test-release.ps1
node scripts/test-updates.mjs
node scripts/test-backup.mjs
cargo test --manifest-path src-tauri/Cargo.toml --locked --test updates
cargo test --manifest-path src-tauri/Cargo.toml --locked --test updates signed_extension_install -- --ignored
cargo test --manifest-path src-tauri/Cargo.toml --locked --test updates signed_desktop_rollback -- --ignored
cargo test --manifest-path src-tauri/Cargo.toml --locked --test updates public_releases -- --ignored --nocapture
```

签名包测试需要对应组件的本地包，文件替换和回滚在临时目录执行。最后一条命令会读取 GitHub 发布列表。客户端跳过草稿、预发布、非稳定版本和缺少包或签名的版本，分别选出两个组件的最新稳定版本。

## 发布到 GitHub

工作区未提交时生成的包会标记为 `local`，仅供本地测试。正式发布需在干净工作区执行一次带 `-Build` 的对应组件构建，脚本在输出目录生成 `build.json` 并记录提交和产物哈希。构建后改动文件、切换提交或丢失记录均需重新构建。发布说明请保存到仓库外或已忽略的目录。

确认发布范围和更新说明，先将对应提交和标签推送到 `lingsoulgit/FallVault`。使用已认证的 GitHub CLI，选择需要发布的组件。脚本会检查 HEAD、本地标签、远程标签和构建记录一致，复核 ZIP 内文件的哈希。以下命令会重新打包现有产物并公开上传，只有显式传入 `-Publish` 才会执行上传。

```powershell
./scripts/release.ps1 -Component desktop -Publish -NotesFile ./dist-releases/desktop-notes.md
./scripts/release.ps1 -Component browser -Publish -NotesFile ./dist-releases/browser-notes.md
```

发布后用安装在独立可写目录中的旧版检查更新。确认版本、更新日志、桌面重启和插件重新加载。程序拒绝从项目的 target/debug 和 target/release 目录内原地升级。
