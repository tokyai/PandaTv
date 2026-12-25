# 移动端应用更新

安卓、iOS 和 iPadOS 启动时会静默检查独立清单；有新版本时只提示，不会绕过系统确认自动安装。设置页仍可手动检查、下载和安装。

清单根地址固定为 `https://104.233.232.238:8443/apex-app/pandatv/`，与其他应用更新目录隔离：

- `android/latest.json`
- `ios/latest.json`
- 安装包放在对应 `releases/<version>/` 目录下

每个平台清单单独发布，格式如下：

```json
{
  "platform": "android",
  "bundleId": "app.panda.mobile",
  "version": "1.2.19",
  "notes": "更新说明",
  "files": {
    "android": {
      "name": "Panda-Android-1.2.19.apk",
      "size": 12345678,
      "sha256": "64位小写SHA-256"
    }
  }
}
```

iOS 清单使用 `platform: "ios"`、`bundleId: "app.panda.ios"` 和 `files.ios`，包名为 `Panda-iOS-<version>.ipa`。只有 IPA 已用可分发给目标设备的证书签名、并在同目录放置有效 `manifest.plist` 时，才在 `files.ios` 增加 `"installManifest": "manifest.plist"`；客户端随后交给 iOS 系统安装。没有该字段时只打开 IPA 下载地址。仓库现有 iOS 打包流程生成未签名 IPA，不能直接作为 OTA 安装包。

客户端只接受 HTTPS 固定根目录下由版本和文件名组成的包地址；安卓还会校验文件大小和 SHA-256 后才交给系统安装器。不要把 SSH 私钥、签名密钥或访问令牌放进清单或应用代码。
