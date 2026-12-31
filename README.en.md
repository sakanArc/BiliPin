# BiliPin

[简体中文](./README.md) · **English**

BiliPin is a userscript for comparing Bilibili CDN speeds and pinning a host for video and audio playback. It remembers your choice across videos and browser sessions. You can restore the player's default routing at any time.

The list combines **26 built-in hosts** with hosts from the current video's primary and backup URLs.

## Quick start

1. Install and enable ScriptCat (recommended) in your browser. Create a new page script and replace the default template with the **entire contents of [BiliPin.js](./BiliPin.js)**, including the metadata at the top. Save the script. No build step is required.
2. Open or refresh a Bilibili video and start playback.
3. Click the ScriptCat icon in your browser toolbar and find **哔哩哔哩视频 CDN 切换与测速**. All controls are in the script menu.

| Menu command | Action |
| --- | --- |
| **打开 CDN 列表与结果** | View hosts and saved results without starting a test. Click **锁定** (Pin) next to a host to use it. |
| **开始 CDN 测速** | Test available hosts one at a time. Results are sorted by download speed, fastest first, with lower latency breaking ties. |
| **恢复默认 CDN** | Clear the saved pin and let the player choose the host again. |

> [!IMPORTANT]
> A speed test requests **4 MiB per eligible host**. Full samples from all 26 built-in hosts total **104 MiB**. Extra hosts, failed requests and retries can increase data use.

## How can I tell if the pin is active?

At the top of the list, **已选锁定** shows your saved preference and **最近请求** shows the host of the latest media request BiliPin observed. You can also right-click the player, select **视频统计信息** (Video statistics) and check **Video Host** to see which host is serving the current video stream.

A pin applies to subsequent matching requests. Change the video quality or reload the page to trigger a new request. BiliPin leaves already buffered media in place. If playback stalls, choose **恢复默认 CDN** and reload.

| Label | Meaning |
| --- | --- |
| 内置 | A built-in host that the current video did not list. |
| 当前视频 | A host from the video's original URLs, including backups the player may never use. |
| 内置 · 当前视频 | A built-in host also listed by the video. It appears only once. |
| 历史锁定 | Your saved host is absent from both the built-in list and the current video. |
| MCDN · PCDN | A warning. BiliPin does not automatically avoid these hosts. You can still pin eligible ones. |

## How do I test CDN speeds?

Let the video buffer, pause playback and choose **开始 CDN 测速**. In each run, BiliPin tests hosts one at a time by downloading the start of the same `.m4s` track over HTTPS. Download speed is shown in **MB/s** and includes the wait for the first byte. Rankings can change with network conditions.

- **取消测速** (Cancel) stops the test and leaves partial results visible. Closing the list or pressing **Esc** also stops the test. An interrupted run never replaces the last completed run.
- **重置测速数据** (Reset results) stops the test in this tab, clears the shared results and restores the default order. Your pin stays in place. Tests in other tabs can still finish and save results.

## Supported pages and troubleshooting

BiliPin runs on Bilibili HTTPS pages for videos, series, playlists, courses and events, and on `player.bilibili.com`. Matching embedded players read the saved pin when they load. Only a supported top-level page provides the menu and speed test.

| Problem | What to try |
| --- | --- |
| The menu is missing | Open the video directly in a tab, check script permissions and reload. An embedded player alone cannot add the menu to its parent page. |
| No test sample is available | Start playback or change quality. The test needs an HTTPS `.m4s` sample from the top-level page. HTTP-only streams are skipped. |
| Some tracks keep their original host | Akamai needs a signed backup URL from the same track. Switching a special MCDN `/v1/resource` URL to a regular host requires a regular URL from that track. |
| Another tab or embedded player still uses the old host | Reload it to pick up the saved setting. |

The current tests simulate pages and requests in Node.js. Playback and speed tests with ScriptCat, Tampermonkey and live CDNs still need verification in a browser.

## Development and feedback

The tests require Node.js 24 or later and have no third-party dependencies. They cover playback URL rewriting, menu interactions, speed measurements and cancellation.

```sh
npm test
npm run check
```

When reporting a problem, include your browser and userscript manager versions, page type and steps to reproduce it. Omit signed media URLs, cookies and account information.

- [Changelog](./CHANGELOG.md) · [Contributing](./CONTRIBUTING.md)
- [MIT License](./LICENSE)
