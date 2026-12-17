# koishi-plugin-jmcomic-downloader

在 Koishi 中搜索、查看和下载 JMComic（禁漫天堂）作品。支持图片菜单 / 文字列表，以及 PDF、ZIP、逐张图片三种输出。

> 内容涉及成人向漫画，请在合理范围内使用。

## 安装

在 Koishi 插件市场搜索 `jmcomic-downloader` 安装并启用；自建实例也可以在 Koishi 目录执行：

```shell
yarn add koishi-plugin-jmcomic-downloader
```

重启后启用插件即可。`jm.search` 需要能访问 JMComic 的 API 与图片 CDN；网络环境需要代理时，请使用 Koishi 的 `proxy-agent` 插件（本插件的请求都走 `ctx.http`）。

图片菜单使用 `@napi-rs/canvas`。如果运行环境加载不到原生 Canvas，插件会自动退回文字列表；也可以用 `--text` 强制使用文字列表。

## 指令

前缀 `jm`。

| 指令 | 别名 | 说明 |
| :--- | :--- | :--- |
| `jm.search <关键词>` | `jm搜索` | 搜索；`-s view\|latest\|like\|pictures`、`-t all\|today\|week\|month`、`-n 1-25`、`--text`、`--menu`、`--no-tags` |
| `jm.download <编号/链接/序号>` | `jm下载` | 下载；`-p` PDF、`-z` ZIP、`-i` 图片、`-k <密码>`、`--no-password`、`-r <页码>`、`--chapters <章节>` |
| `jm.info <编号/链接>` | `jm详情` | 查看作品详情 |
| `jm.popular` | `jm热门` | 今日热门 |
| `jm.latest` | `jm最新` | 最新更新 |
| `jm.random` | `jm随机` | 随机推荐：`Y` 下载、`F` 换一个、`N` 退出 |
| `jm.cancel` | `jm取消` | 取消当前会话的下载 |
| `jm.retry` | `jm重试` | 把上一次的失败页按图片重新发送 |

```text
jm.search C108 -s latest -n 8
jm.search 1254979                 # 数字、JM 编号或作品链接也可以直接查看详情
jm.download 1254979 -p -k secret -r 1-20
jm.download 1254979 -z --chapters 1-3
jm.download 3 -i                 # 3 是刚显示列表里的序号
jm.info 1254979
```

搜索和详情默认显示图片菜单：回复序号下载，`F` 下一页，`B` 上一页，`N` 退出。  
文字列表：`jm.search ... --text`，或者把配置里的 `searchMode` 设为 `text`。

## 下载说明

- 支持数字编号、`JM123`、`/album/123`、`/photo/123`、`/chapter/123` 链接；章节链接会定位到所属作品。
- 多章作品默认全部下载；`-r` 按最终选中的章节合并计数，`--chapters` 可限制章节，`jm.retry` 会沿用该选择。单次默认最多 300 页，页码范围上限 5000。
- PDF / 逐张图片转为 JPEG；ZIP 保留源格式，未混淆页面原样保存。GIF 仅支持 ZIP 原样保存。菜单、详情和逐张图片默认加水印，可用 `antiGzip.enabled` 关闭。
- `-t` 非 `all` 时只支持按观看量排序，指定其他 `-s` 会提示冲突。密码默认取 `defaultPassword`，`-k` 可临时覆盖，`--no-password` 可关闭；完成后默认显示密码，可用 `outputPassword` 关闭。
- 开启 `enableLinkRecognition` 会自动下载消息中的链接，不再确认。同一作品正在下载时，重复请求不会重启任务；成功下载后 60 秒内也不会再次下载（`downloadCooldown`）。`jm.retry` 只补失败页并按图片发送，不受冷却限制。

## 配置

在 Koishi 配置页按分组填写即可。下表数值均为默认值。

### 基础

| 配置 | 默认 | 说明 |
| :--- | :--- | :--- |
| `defaultOutput` | `pdf` | 默认输出：`pdf` / `zip` / `img` |
| `searchMode` | `menu` | 搜索和详情默认展示：`menu` / `text` |
| `enableLinkRecognition` | `false` | 消息含 JM 链接时自动下载 |

### 搜索与交互

| 配置 | 默认 | 说明 |
| :--- | :--- | :--- |
| `searchOrder` / `searchTime` | `mv` / `a` | 默认排序、时间范围 |
| `menuMode.columns` / `maxRows` | `3` / `3` | 图片菜单列数、行数 |
| `textMode.searchResultLimit` | `9` | 文字列表每页条数 |
| `textMode.showTags` / `showLink` | `true` / `true` | 文字列表显示标签、链接 |
| `promptTimeout` | `60` | 交互等待秒数 |

### 下载

| 配置 | 默认 | 说明 |
| :--- | :--- | :--- |
| `defaultPassword` | 空 | PDF / ZIP 默认密码 |
| `downloadConcurrency` | `10` | 图片并发数（1–20） |
| `maxPages` | `300` | 单次最大页数，`0` 不限 |
| `downloadCooldown` | `60` | 同一作品重复下载的冷却时间（秒），`0` 关闭 |

### 网络与重试

| 配置 | 默认 | 说明 |
| :--- | :--- | :--- |
| `downloadTimeout` / `downloadRetries` | `60` / `2` | 请求超时（秒）、失败重试次数 |
| `retryDelay` | `2` | 重试基础间隔（秒） |
| `requestInterval` | `200` | API 请求间隔（毫秒） |

### 图片处理

`@napi-rs/canvas` 可用时，下载页会在原生 Canvas 中完成解码、去乱序、缩放和编码，并按 CPU 核数与 `downloadConcurrency` 自动重叠处理（最多 4 张）。原生绑定不可用或某张图片原生解码失败时，会自动回退到纯 JS 流程。

| 配置 | 默认 | 说明 |
| :--- | :--- | :--- |
| `imageCompression.quality` | `85` | JPEG 质量 |
| `imageCompression.maxEdge` | `2000` | PDF / 逐张图片长边上限，`0` 不缩放 |
| `antiGzip.enabled` | `true` | 菜单、详情与逐张图片的随机水印 |

### 发送

| 配置 | 默认 | 说明 |
| :--- | :--- | :--- |
| `fileSendMethod` | `file` | PDF / ZIP 发送方式：`file` / `buffer` |
| `prependIdToFile` | `true` | 文件名前加 JM 编号 |
| `outputPassword` | `true` | 任务完成后在消息中显示 PDF / ZIP 密码 |
| `imageSendDelay` | `1` | 逐张发送间隔（秒） |
| `useForwardForDownload` | `true` | QQ / OneBot 使用合并转发 |

### 存储

| 配置 | 默认 | 说明 |
| :--- | :--- | :--- |
| `downloadPath` | `./data/temp/jmcomic-downloader` | 下载目录；相对路径基于 Koishi 运行目录 |
| `cacheMaxAge` | `10` | 接口内存缓存（分钟），`0` 关闭 |

### 高级

| 配置 | 默认 | 说明 |
| :--- | :--- | :--- |
| `apiServers` / `imageHost` | 空 | 手动 API 域名 / 图片 CDN |
| `logLevel` | `info` | 日志输出范围：`error` / `warn` / `info` / `debug` / `silent` |

`logLevel` 按范围逐级扩大：`error` 只记录错误；`warn` 增加警告；`info` 增加下载摘要等关键日志；`debug` 输出全部调试细节；`silent` 关闭本插件日志。旧配置中的 `debug: true` 会按 `debug` 级别继续生效。

启用 ZIP 密码时使用 AES-256，Windows 自带的“全部解压缩”可能无法解密；请使用 7-Zip / WinZip 等支持该格式的工具。PDF 与 ZIP 的密码不会加密文件名。

## 参考

- [hect0x7/JMComic-Crawler-Python](https://github.com/hect0x7/JMComic-Crawler-Python)：`scramble_id` 与移动端接口字段
- [IgnatAi401/JMComic-Web](https://github.com/IgnatAi401/JMComic-Web)：API token、响应解密与域名获取
- [TunaFish2K/jmcomic-downloader-web](https://github.com/TunaFish2K/jmcomic-downloader-web)：`/setting` 流程参考

MIT
