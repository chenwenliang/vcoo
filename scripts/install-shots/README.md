# 安装页真实截图：拍摄说明（M4.10）

安装页“直接下载安装”第 1、3、4、5、6 步用的截图，放在 `apps/web/public/install/<zh|en|ja>/dl-<步骤>.png`。第 2 步（解压，Mac / Windows 不同）保持示意图。

## 本次拍摄

- 日期：2026-10-19
- Chrome：155.0.8059.82（Mac 版）
- 系统：macOS 26.6.2
- 插件：vco-extension-0.2.0.zip（从本机开发网站 127.0.0.1:8710 下载）

## 方法

1. 用一个**独立临时资料夹**的 Chrome（`--user-data-dir`，不碰自己的书签、登录、扩展），窗口 1100×750、位置 (60,60)。界面语言用启动参数 `-AppleLanguages '(en-US)'`（中文 `zh-Hans`、日文 `ja`）切换，Mac 上 `--lang` 不起作用。
2. 终端（Terminal.app）需要“屏幕录制”和“辅助功能”权限；键盘用 AppleScript，鼠标点击用 `click.swift` / `move.swift`（先 `swiftc -O click.swift -o $WORK/click`，move 同理）。
3. `WORK=<临时目录> ./run_lang.sh zh|en|ja`：依次拍 下载完成提示（s1）→ 扩展程序页（s3）→ 打开开发者模式（s45，第 4、5 步共用）→ 加载解压后的插件 → 拼图菜单（s6）。原图存 `$WORK/raw-<语言>-*.png`。拍摄期间不要动鼠标键盘。
4. `cd $WORK && python3 crop.py`：按坐标裁剪并画字幕黄框（#FFD400，外圈细黑线），存 `$WORK/out/`。**坐标是按上面窗口大小与本次 Chrome 版本定的**，Chrome 改版后要先看原图再调 `crop.py` 里的坐标。
5. `cd $WORK && python3 compress.py <仓库根目录>`：压成 128 色 PNG 放进网站目录。
6. 逐张查看：只能有 VCO 安装页 / 扩展程序页 / 空白新标签页，不能有账号头像、书签、其他扩展、真实邮箱。

## 注意

- `chrome://` 地址不能从命令行打开，脚本用剪贴板粘贴到地址栏（会暂存并恢复剪贴板文字）。
- 中文输入法会把直接打字的“:”变成别的字符，所以不直接打字。
- 下载提示在鼠标移开时会自动关掉，s1 要先把鼠标移走再触发下载。
