# BlueBox UI
一个纯静态的本地 ComfyUI 前端工具，包含主页面、链路图和图像编辑器三个页面。

预览和缩放全部在原尺寸下完成，不依赖外部构建流程。

## 快速开始

本工具提供**两个启动器**，按你的使用习惯二选一：

| 启动文件 | 适用场景 |
|---|---|
| **`一键启动-含ComfyUI.bat`** | 想一步到位：自动启动 ComfyUI，等它就绪后再启动网页 |
| **`启动本地服务.bat`** | ComfyUI 已经开着了（或你想自己控制它） |

两者都会启动缩略图代理和网页服务，并在最后自动打开浏览器。

### 一键启动-含ComfyUI.bat

按顺序自动完成：

1. 检查 8188 端口——**已在监听就直接复用**，不会重复启动
2. 查找 ComfyUI（搜索范围见下）
3. 启动 ComfyUI，并**轮询等待端口就绪**（最多约 3 分钟）
4. 启动缩略图代理和网页服务
5. 打开浏览器

#### 装了多个 ComfyUI 会怎样

脚本会**列出全部并让你选择**，而不是默默挑一个：

```
  Found 2 ComfyUI installations:

    [1] D:\ComfyUI_windows_portable
    [2] E:\ComfyUI_windows_portable

  Which one should be started?
    - Enter a number 1-2
    - Press Enter alone to use [1]
    - Type 0 to skip starting ComfyUI
```

> 为什么不让它自动挑：不同的 ComfyUI 实例装着**不同的模型、插件和工作流**。
> 如果静默选中了错的那个，页面照样能连上 8188，
> 但链路图里的节点可能缺失、模型列表也不对——这种错误很难察觉。

只有找到 1 个时才自动使用，不打扰你。

搜索范围：

- 本文件夹下的 `ComfyUI_windows_portable`
- **上一级**目录下的 `ComfyUI_windows_portable`
- 各盘符根目录的 `X:\ComfyUI_windows_portable`
- 各盘符根目录下**名字以 `ComfyUI` 开头的文件夹**（含其下一层）
  —— 覆盖 `ComfyUI_windows_portable_old`、`ComfyUI_test`、`D:\AI\ComfyUI` 等改过名的情况

找不到时不会中断，仍会启动网页服务并给出提示。

> ComfyUI 会在**自己的控制台窗口**里运行。关闭本启动器窗口只会停止网页服务和代理，
> 不会终止 ComfyUI（避免打断正在跑的任务）。要关 ComfyUI 请关它自己的窗口。

### 启动本地服务.bat

只启动缩略图代理和网页服务。要求 **ComfyUI 已在 `http://127.0.0.1:8188` 运行**。

如果顺序反了（先开网页后开 ComfyUI），等 ComfyUI 就绪后**刷新页面**即可。

> 关闭这个黑色窗口会同时停止网页服务和代理。

## 窗口与关闭

启动后通常只会看到这些窗口：

| 窗口 | 说明 |
|---|---|
| 启动器窗口 | 运行静态服务，**关闭它网页就停止** |
| ComfyUI 控制台 | ComfyUI 自己的输出，需要时可查看进度 |

缩略图代理在后台**无窗口运行**（`pythonw.exe`），不占桌面。

### 一键全部停止

不要逐个去找窗口，直接双击：

```
停止所有服务.bat
```

它会停止网页服务、缩略图代理，并询问是否一并停止 ComfyUI
（生成任务进行中会中断，所以默认保留）。

### 启动器窗口可以最小化

启动器需要保持运行，但可以最小化到任务栏，不影响使用。

### 关于直接双击 html

直接双击 `.html` 用 `file://` 打开**不需要任何窗口**，但会因 origin 为 `null`
导致预览截断、canvas 被污染。所以必须用启动器（会带来一个常驻窗口）。

如果只是想让桌面更干净，可以用「停止所有服务.bat」一次性收尾，
而不用逐个关闭。

## 为什么必须通过启动器

**不要直接双击 `.html` 文件。**

用 `file://` 打开时页面 origin 会变成 `null`，导致：

- `createImageBitmap` 拒绝解码
- 跨源图片污染 canvas，`toBlob` / `getImageData` 抛错
- `fetch` 受限

表现就是预览图被截断、花屏或完全空白。

启动器会运行一个本地 HTTP 服务，让页面拥有正常的 origin，上述 API 才能工作。

## 目录说明

| 文件 | 作用 |
|---|---|
| `一键启动-含ComfyUI.bat` | **入口 A**：连 ComfyUI 一起启动 |
| `启动本地服务.bat` | **入口 B**：只启动网页服务 |
| `停止所有服务.bat` | 一键停止全部服务 |
| `index.html` | 主页面 |
| `graph-viewer.html` | 链路图编辑器 |
| `mask-editor.html` | 图像编辑器 |
| `launch-server.ps1` | 静态文件服务（默认 8080） |
| `find-comfyui.ps1` | 查找机器上所有 ComfyUI 安装 |
| `find-python.ps1` | 查找带 Pillow 的 Python |
| `thumbnail-proxy.py` | 缩略图代理（默认 8189） |
| `stop-proxy.ps1` | 清理占用端口的旧代理进程 |
| `requirements.txt` | 依赖声明（通常用不到，见下文） |

所有路径均相对于脚本所在目录，**整个文件夹可以改名、可以放到任意路径**。
唯一要求是这些文件必须放在**同一个文件夹**里。

## 缩略图代理

ComfyUI 输出的图片常有 8~12 MB。浏览器直接处理这类大图时，
在最大化或全屏下会只解出一部分像素，表现为「预览图下半截截断」。

`thumbnail-proxy.py` 在服务端用 Pillow 把图缩到长边 1024（预览）或 2048（大图弹窗），
浏览器只接收约 500 KB 的小图，从根本上避开这个问题。

代理是**可选**的。缺少 Python 或 Pillow 时，服务仍会启动，
只是预览会退回到浏览器端处理，大图可能出现截断。

### 依赖

**通常不需要安装任何东西。**

Pillow 是 ComfyUI 的必需依赖——它写在 ComfyUI 自己的 `requirements.txt` 里
（`Pillow>=10.1.0`）。所以只要 ComfyUI 能正常运行，
Pillow 就已经装好了，本工具会自动找到它。

实测：ComfyUI 便携版把 Pillow 装在
`python_embeded\Lib\site-packages\PIL`，脚本能直接识别。

如果一台机器上装了多个 Python（比如既有系统 Python 又有 ComfyUI 自带的），
脚本**不会只用第一个找到的**，而是逐个验证 `import PIL` 是否成功，
**挑第一个真正能用的**。

探测顺序（在能用的前提下）：

1. 本文件夹下的 `python\python.exe`（可选，用于打包便携版）
2. 各盘符 `X:\ComfyUI_windows_portable\python_embeded\python.exe`
3. `PATH` 中的 `python` / `python3`
4. `%LOCALAPPDATA%\Programs\Python\**\python.exe`
5. `C:\Python3xx\python.exe`

启动时会打印实际选中的解释器，例如：

```
Using Python: F:\ComfyUI_windows_portable\python_embeded\python.exe
```

#### 什么情况下才需要手动装 Pillow

只在启动时看到 `No Python with Pillow found` 时，通常是这两种情况：

- ComfyUI 装在非常规目录（不叫 `ComfyUI_windows_portable`），脚本探测不到
- 机器上只有裸的系统 Python，没装过 ComfyUI

此时任选一种即可：

```
pip install Pillow
pip install -r requirements.txt
```

或者直接把某个 Python 复制到本文件夹的 `python\` 子目录下。

## 端口

| 服务 | 默认端口 | 说明 |
|---|---|---|
| 静态服务 | 8080 | 被占用时自动往后找空闲端口 |
| 缩略图代理 | 8189 | 固定端口 |

## 修改后不生效？

服务已设置 `no-store`，改完文件**刷新页面**即可看到最新内容。

如果页面上仍出现旧行为，多半是旧的代理进程没有退出。
重新运行 `启动本地服务.bat` 时会自动清理占端口的旧进程。

## 键盘操作（链路图弹窗）

| 按键 | 作用 |
|---|---|
| 空格 | 在「自适应窗口」和「100% 像素」之间切换 |
| 滚轮 | 缩放 |
| 中键拖拽 | 平移 |
| 单击 / Esc | 关闭 |
