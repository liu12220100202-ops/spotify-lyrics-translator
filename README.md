# Spotify Lyrics Translator

一款用于 Spotify Web (`open.spotify.com`) 的 Manifest V3 实时双语歌词翻译与视觉增强浏览器扩展。

## 核心功能

- **实时双语歌词翻译**：支持简体中文、繁体中文、英语、日语、韩语、西/法/德/俄语；内置 IndexedDB 本地缓存与批量翻译行对齐校验。
- **Folia 多源歌词引擎**：支持网易云音乐 ➔ QQ 音乐 ➔ LRCLIB 级联匹配，自动补齐 Spotify 缺失或未同步的歌词，并优先使用网易云 / QQ 人工中文译文。
- **日语读音注音**：支持为日文歌词自动标注平假名或罗马音，保留内嵌英文原词。
- **Apple Music / Folia 流光舞台**：基于专辑封面实时提取主色调生成动态流光背景、左侧 3D 浮动封面与焦点行缩放景深效果。
- **智能居中滚动同步**：修正双语歌词增高导致的滚动偏移，支持原生同步歌词与外源同步歌词平滑居中。

## 安装方式（Chrome / Edge）

1. 克隆或下载本仓库到本地。
2. 打开 `chrome://extensions`（Edge 打开 `edge://extensions`），开启右上角「开发者模式」。
3. 点击「加载已解压的扩展程序」，选择本仓库根目录即可。
4. 打开 [open.spotify.com](https://open.spotify.com) 播放音乐并点击右下角麦克风图标查看歌词。

## 项目结构

```text
├── manifest.json        # Manifest V3 配置与权限声明
├── background.js        # Service Worker：翻译、IndexedDB 缓存、封面取色与多源歌词拉取
├── content.js           # Spotify Web 页面注入脚本：歌词识别、滚动同步与舞台渲染
├── content.css          # 双语排版与 Folia 流光舞台样式
├── rules/headers.json   # Declarative Net Request 请求头规则
├── popup/               # 扩展弹出设置面板
└── icons/               # 扩展图标 (16 / 48 / 128)
```
