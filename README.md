# SD WebUI System Monitor

用于 [sd-webui-forge-classic](https://github.com/Haoming02/sd-webui-forge-classic)（neo / classic）的系统监控扩展：在文生图 / 图生图界面的预览按钮行与提示词输入框之间，以文字和横向柱状图显示 CPU 占用与频率、内存占用，以及 GPU 核心、显存占用和温度。

## 安装

```bash
cd <你的 webui 目录>/extensions
git clone https://github.com/MochizukiM/sd-webui-system-monitor.git
```

重启 WebUI 即可，JS/CSS 会自动加载，无需额外配置。

## 设置

`Settings → System Monitor`：可开关面板、调整刷新间隔（0.5–10 秒，默认 2 秒）。折叠状态保存在浏览器本地。

## 数据来源

- CPU / 内存：`psutil`（Forge 自带）。CPU 频率取不到时显示 `—`。
- GPU：优先 `nvidia-smi`，不可用时回退 `pynvml` / CUDA；显存柱按已用 / 总量计算。
- 无 NVIDIA 显卡时，利用率和温度可能显示为 `—`。

## 接口

- `GET /sd-webui-system-monitor/api/stats` — 当前系统状态
- `GET /sd-webui-system-monitor/api/config` — 当前面板设置

支持 `--webroot` 前缀。
