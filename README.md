# 1516音乐助手

[在线创作](https://www.1516.cloud/demo/music/) · [产品介绍](https://www.1516.cloud/products/music)

用一句话描述场景，让大模型写出旋律和和弦。支持 macOS、Windows 和 Web。Rust 在本机编排乐器、合成立体声并生成 MIDI。首版适合创作 15、30 或 60 秒的器乐片段，暂不支持演唱和人声合成。

![1516音乐助手的创作区、播放器和灵感曲库](docs/studio.png)

## 创作第一首曲子

1. 在「灵感模式」里写下想听的画面。例如「晨光照进山谷，小火车掠过浅溪，吉他用上行短句和下行长句一问一答」。选「民谣」和「30 秒」。
2. 点「模型设置」选择作曲方式。初次打开默认使用本地作曲，点击「生成音乐」即可试听。接入模型后，播放器会标明作品来源。
3. 想调整速度、主奏乐器、大小调或鼓点，可以点击「套用灵感」转到专业模式。套用会复用描述与参数，再次生成会写出新的乐谱。
4. 在「我的作品」中搜索、回放或删除作品。在桌面版点「另存为」，在网页版点「下载」，保存音频、分轨 MIDI 或 JSON 乐谱。

| 作曲方式 | 如何使用 |
| --- | --- |
| 连接大模型 | 确认服务地址，输入 API Key 后从列表选择对话模型。模型负责写谱，本机负责合成和导出。 |
| 粘贴大模型乐谱 | 选「获取作曲指令」，复制到常用的对话模型，再把生成的 JSON 粘贴回来。也可以粘贴之前导出的乐谱。 |
| 本地作曲 | 用 Rust 规则引擎识别速度、情绪和乐器关键词，根据风格与随机种子编曲。无需密钥，也不会调用模型。 |

支持流行、民谣、电子、爵士、轻音乐和摇滚。主奏可选钢琴、吉他、合成器、电钢琴或八音盒。WAV 为 24 kHz、16 位双声道 PCM。MIDI 是格式 1，含速度、主奏、和声、贝斯和可选鼓轨。JSON 保存乐谱本身，导入时需重新选择时长。要保留乐谱中的原始参数，请在灵感模式导入。

## 模型连接与隐私

1. 打开「模型设置」，选择「连接大模型 · API」。先确认服务地址，默认是 `https://newapi.1516.cloud/`。使用其他服务时，请先改地址，再填密钥。
2. 输入该服务的 API Key，应用会自动获取模型列表。需要重新获取时点「刷新列表」。如果服务不提供列表，或密钥只有对话权限，可选「手动输入」，填写服务商提供的模型 ID。
3. 只选支持 **Chat Completions** 的对话模型。列表也可能包含图像、语音或嵌入模型。点「应用设置」，回到创作区写下描述，再点「生成音乐」。

远程服务必须使用 HTTPS。可以填根地址、带版本的地址（如 `https://example.com/v1`），也可以填以 `/models` 或 `/chat/completions` 结尾的完整接口地址。根地址默认使用 `/v1`，自定义前缀会保留。本机服务可用 `http://127.0.0.1:8080/v1`，无需鉴权时可留空密钥，点「刷新列表」获取模型。

### 请求和数据去向

- 以默认服务为例，输入密钥后，应用会在点「应用设置」之前发出 `GET /v1/models` 请求，只查询模型，不发送创作内容。点「生成音乐」后，应用通过非流式 `POST /v1/chat/completions` 发送模型 ID、创作描述和编曲参数，从 `choices[0].message.content` 读取乐谱。生成可能产生费用。
- [官网网页版](https://www.1516.cloud/demo/music/) 仅对默认服务的这两个固定接口使用官网同源转发。请求及其 `Authorization` 鉴权头会经过 `www.1516.cloud`，再转发给 `newapi.1516.cloud`。自定义服务、自定义路径、其他站点部署的网页版以及桌面版均直接连接所填服务。
- 网页版直连时，服务需允许页面来源跨域访问，放行 `GET`、`POST`、`Content-Type` 和使用密钥时的 `Authorization`。浏览器可能要求授权访问本地网络。请求不跟随重定向。若服务不支持跨域，可使用桌面版或「粘贴大模型乐谱」。
- 只连接你信任的服务，建议使用可限额、可撤销的密钥。密钥请单独填写，勿放在地址或创作描述里。应用只在当前窗口内存中保留模型设置和密钥，刷新页面或退出后清除。更换服务地址会清空密钥输入框。
- 作品名、描述、时长和乐谱分别存放在桌面应用或当前浏览器的本地存储中，互相独立，不进行云端同步。卸载应用或清除数据前请先导出。可通过 JSON 乐谱跨设备继续创作。

## macOS 和 Windows 桌面版

桌面版内置创作界面、示范曲和 Rust 引擎。本地模式可以断网使用，连接远程模型时需要网络。在播放器点「另存为」或按 `⌘S` / `Ctrl+S`，选择格式后通过系统对话框保存文件。

| 系统 | 使用开发构建 |
| --- | --- |
| macOS 13 及以上 | 通用版包含 Apple 芯片和 Intel 两种架构。打开 DMG 后将「1516音乐助手」拖到「应用程序」，也可以解压 `.app.zip`。 |
| Windows 10 / 11 x64 | 运行 `-Setup.exe` 安装到当前用户，或在已有 WebView2 Runtime 的电脑直接打开便携 EXE。安装程序在缺少运行时的情况下会联网下载。 |

开发构建使用 macOS 临时签名，未经 Apple 公证，Windows 程序未签名。系统可能提示无法验证开发者。请确认文件来源和校验值。有需要时可从源码自行构建。

### 构建桌面版

在目标系统安装 Rust stable、Node.js 22+ 和 [Tauri 2 所需的系统工具](https://v2.tauri.app/start/prerequisites/)。macOS 需要 Xcode 命令行工具，Windows 使用 MSVC x64 工具链、Windows SDK 和 WebView2。在仓库根目录运行 `npm ci`，使用 `npm run desktop:dev` 启动开发窗口。桌面版直接嵌入 `web/`，无需安装 WebAssembly 目标或启动 HTTP 服务。

在 macOS 构建通用应用和磁盘映像。

```sh
rustup target add aarch64-apple-darwin x86_64-apple-darwin
bash scripts/package-macos.sh
```

在 Windows x64 的 PowerShell 中构建安装包和便携程序。

```powershell
./scripts/package-windows.ps1
```

上述脚本将结果写入 `packages/` 并显示 SHA-256 校验值。也可以手动运行 [Desktop packages](https://github.com/1516Cloudy/1516MusicCreater/actions/workflows/desktop.yml)，选择平台，下载该次运行的构建产物。产物保留 14 天，不会自动发布 GitHub Release。

### 构建网页版

准备 Rust 1.85 或更高版本和 Python 3.8 或更高版本。使用 rustup 安装 Rust 时，可以按以下方式启动。

```sh
git clone https://github.com/1516Cloudy/1516MusicCreater.git
cd 1516MusicCreater
rustup target add wasm32-unknown-unknown
python3 build.py
python3 -m http.server 1521 --bind 127.0.0.1 --directory dist
```

在现代浏览器打开 <http://127.0.0.1:1521/>。通过 HTTP 服务器载入脚本、Worker 和 WebAssembly，直接双击 HTML 文件无法使用。构建脚本只使用 Python 标准库，前端无需安装 npm 依赖。

部署时将 `dist/` 中的文件复制到同一个 HTTPS 静态目录，保留 `art/` 目录结构。`.mjs` 与 `.js` 需返回 JavaScript 类型，`.wasm` 使用 `application/wasm`。可参考 [Nginx 配置](deploy/music.conf) 调整站点根目录和路径。请勿在静态文件里写入密钥。

## 乐谱与引擎

[模型指令与解析](web/model.mjs) 请求一个八小节的 4/4 拍主题，格式示例见 [三首试听曲](web/examples.json)。模型给出的乐谱只作为数据处理。[Rust 入口](src/lib.rs) 先验证长度和取值，再由 [编曲模块](src/music/arrangement.rs) 生成音轨并安排结尾。WAV 和 MIDI 共享这份编曲。网页版在 Web Worker 中合成，桌面版使用 Rust 后台线程。

| 字段 | 含义 |
| --- | --- |
| `bpm`、`style`、`instrument` | 60 至 180 的整数、风格和主奏乐器 |
| `key`、`minor`、`drums` | 主音音高类 0 至 11，C 为 0。后两项分别表示自然小调和启用鼓轨，使用布尔值 |
| `chords` | 每小节一个 1 至 7 的和弦级数，共 4 至 16 个 |
| `melody` | 每小节八格，支持 4、8、12 或 16 小节。1 至 14 为调内音阶级数，0 为休止，-1 为延音。可按小节分行或使用一维数组 |

## 测试

```sh
cargo fmt --check
cargo test --locked
cargo clippy --locked --all-targets -- -D warnings
node --test tests/model.test.mjs
```

模型接口测试使用 Node.js 22 或更高版本的内置测试工具和模拟响应，覆盖接口地址处理、模型列表解析和去重、官网转发范围、密钥保护与乐谱解析，无需真实 API Key。完整浏览器检查需要本机 Chrome。在运行本地预览的同时，另开一个终端执行以下命令。

```sh
npm install --no-save --no-package-lock playwright-core@1.66.1
node tests/e2e.cjs
```

浏览器测试会实际合成、播放并下载音频，验证 MIDI 时长、作品持久化、导入导出和移动端布局。外部模型地址由测试拦截。

在装有桌面版依赖的 macOS 或 Windows 上还可以运行以下检查。

```sh
cargo test --locked --manifest-path src-tauri/Cargo.toml --release
npm run desktop:smoke
```

桌面测试检查试听数据、三种导出格式和文件名，并用本机 HTTP 服务验证模型列表、对话请求、鉴权、重定向拦截、响应大小限制和错误信息脱敏。界面测试在临时 WebView 中打开应用，自动加载示范曲，生成一首 15 秒作品，验证作品库和导出菜单后退出。它不调用付费 API，也不会覆盖用户的作品。

[原创封面与生成记录](docs/art.md)
