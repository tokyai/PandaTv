#!/usr/bin/env bash
# 先执行 gradle -p android -PpandaTestAbis=true assembleRelease，再从仓库根目录运行本脚本。
set -euo pipefail
set +x
: "${ANDROID_HOME:?缺少 Android SDK 根目录}" "${BUILD_TOOLS:?缺少构建工具版本}" "${ANDROID_VERSION:?缺少 Android 版本}"

# Git Bash 下直接调用 SDK 的 JAR，绕开 apksigner.bat 对路径和引号的二次解析。
tools="$ANDROID_HOME/build-tools/$BUILD_TOOLS"
if command -v cygpath >/dev/null; then
  tools=$(cygpath -m "$tools")
fi
signer=(java -jar "$tools/lib/apksigner.jar")
release=android/app/build/outputs/apk/release
dist=.tmp/ci-dist

# 密钥和待验收的 APK 仅放在专用临时目录。退出时只删除本次创建的文件。
umask 077
mkdir -p .tmp
work=$(mktemp -d .tmp/panda-test-apks.XXXXXXXX)
trap 'rm -f -- "$work"/*; rmdir -- "$work"' EXIT

# 只接受 AGP 本次列出的两个独立 Release 文件。无原生库时它们可能逐字节相同。
node --input-type=module - "$release" > "$work/outputs.tsv" <<'NODE'
import { lstatSync, readFileSync } from 'node:fs'
import { readVersions } from './scripts/versions.mjs'

const release = process.argv[2]
const metadata = JSON.parse(readFileSync(release + '/output-metadata.json', 'utf8'))
const { version, versionCode } = readVersions().android
if (metadata.artifactType?.type !== 'APK' || metadata.variantName !== 'release' ||
    metadata.applicationId !== 'app.panda.mobile' || version !== process.env.ANDROID_VERSION) {
  throw new Error('Release 包名、类型或 Android 版本不匹配')
}

const expected = new Set(['armeabi-v7a', 'arm64-v8a'])
if (metadata.elements?.length !== expected.size) {
  throw new Error('需要两个 ABI 输出，请用 -PpandaTestAbis=true 重新构建 assembleRelease')
}
const files = new Set()
for (const { type, filters, versionName, versionCode: code, outputFile } of metadata.elements) {
  const filter = filters?.[0]
  if (type !== 'ONE_OF_MANY' || filters?.length !== 1 || filter?.filterType !== 'ABI' ||
      !expected.has(filter.value) || versionName !== version || code !== versionCode) {
    throw new Error('ABI 过滤器重复、缺失或版本不匹配：' + outputFile)
  }
  expected.delete(filter.value)
  if (!/^[\w.-]+-unsigned\.apk$/.test(outputFile) || !outputFile.includes(filter.value)) {
    throw new Error('预期 AGP 生成的未签名 ABI 文件：' + outputFile)
  }
  const file = lstatSync(release + '/' + outputFile, { bigint: true })
  const id = file.dev + ':' + file.ino
  if (!file.isFile() || files.has(id)) throw new Error('APK 必须是独立普通文件：' + outputFile)
  files.add(id)
  console.log([filter.value, outputFile, code].join('\t'))
}
NODE

# 本次运行仅生成一把随机测试密钥。密码通过环境变量传递，不写入日志和命令行。
password=$(node -p "require('node:crypto').randomBytes(32).toString('hex')")
export PANDA_TEST_APK_PASSWORD="$password"
unset password
key="$work/test.p12"
keytool -genkeypair -storetype PKCS12 -keystore "$key" -storepass:env PANDA_TEST_APK_PASSWORD \
  -alias panda-test -keyalg RSA -keysize 2048 -validity 30 -dname "CN=Panda Android CI Test"
keytool -exportcert -keystore "$key" -storepass:env PANDA_TEST_APK_PASSWORD \
  -alias panda-test -file "$work/test.der"
fingerprint=$(sha256sum "$work/test.der" | cut -d ' ' -f 1)

# 逐包验签并比对本次生成的证书，避免两个文件使用不同签名。
verify_apk() {
  local apk=$1 code=$2 signature badging
  signature=$("${signer[@]}" verify --verbose --print-certs "$apk" | tr -d '\r')
  printf '%s\n' "$signature"
  grep -Fxq 'Verified using v2 scheme (APK Signature Scheme v2): true' <<< "$signature"
  grep -Fxq 'Number of signers: 1' <<< "$signature"
  # Build Tools 37 的签名者前缀随签名方案变化，只提取证书摘要字段。
  local actual
  actual=$(sed -n 's/^.* certificate SHA-256 digest: //p' <<< "$signature")
  if [[ "$actual" != "$fingerprint" ]]; then
    echo "签名证书与本次临时证书不一致：$apk" >&2
    exit 1
  fi

  # 从成品清单核对包名、版本和最低系统要求，拒绝可调试包。
  badging=$("$tools/aapt" dump badging "$apk" | tr -d '\r')
  grep -F "package: name='app.panda.mobile' versionCode='$code' versionName='$ANDROID_VERSION'" <<< "$badging"
  grep -Fx "sdkVersion:'24'" <<< "$badging"
  if grep -q '^application-debuggable' <<< "$badging"; then
    echo "拒绝可调试 APK：$apk" >&2
    exit 1
  fi

  # 完整核对移动资源，再单独与仓库中的播放清单原件逐字节比较。
  node scripts/mobile-bundle.mjs verify-apk "$apk"
  unzip -p "$apk" assets/web/resources/play-sources.json | cmp - resources/play-sources.json
}

# 按 APK 的实际原生库判断 ABI 限制，不能只根据文件名推断兼容范围。
printf '### Android %s 测试包（Release，最低 API 24）\n\n' "$ANDROID_VERSION" > "$work/summary.md"
while IFS=$'\t' read -r abi source code; do
  name="Panda-Android-$ANDROID_VERSION-$abi-test.apk"
  apk="$work/$name"
  echo "$source -> $name"

  # AGP 已完成对齐，直接签名并在最终文件上复验。禁用 v4 避免额外的 idsig 附件。
  "${signer[@]}" sign --ks "$key" --ks-key-alias panda-test --ks-pass env:PANDA_TEST_APK_PASSWORD \
    --v2-signing-enabled true --v4-signing-enabled false --out "$apk" "$release/$source"
  "$tools/zipalign" -c -P 16 4 "$apk"
  verify_apk "$apk" "$code"

  # 若出现其他架构或无法归类的 .so，拒绝以当前 ABI 标记交付。
  libraries=$(unzip -Z1 "$apk" | tr -d '\r' | awk '/\.so$/')
  if [[ -z "$libraries" ]]; then
    compatibility="未包含 .so，无原生库 ABI 限制，ARM32 和 ARM64 均可使用，两个分包内容可能相同。"
  else
    if grep -Ev "^lib/$abi/[^/]+\.so$" <<< "$libraries" >&2; then
      echo "APK 内原生库与 $abi 不匹配" >&2
      exit 1
    fi
    compatibility="包含 .so，设备需支持 $abi。"
  fi
  printf -- '- %s — %s\n' "$name" "$compatibility" >> "$work/summary.md"
  # 校验文件只记录文件名，下载后可直接在同目录执行 sha256sum -c。
  (cd "$work" && sha256sum "$name" > "$name.sha256")
done < "$work/outputs.tsv"

# 两份成品均通过才收集到共享目录，保留其他平台产物，密钥不进入上传目录。
mkdir -p "$dist"
mv -- "$work"/*.apk "$work"/*.apk.sha256 "$dist/"
printf '\n两包使用本次运行的同一临时测试证书，不能覆盖安装其他签名的同包名应用。\n' >> "$work/summary.md"
cat "$work/summary.md"
if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
  cat "$work/summary.md" >> "$GITHUB_STEP_SUMMARY"
fi
