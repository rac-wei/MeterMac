<div align="center">

<img src="assets/icon.png" width="96" alt="MeterMac" />

# MeterMac

 **USB 充电测试仪跨平台上位机**

[![Version](https://img.shields.io/badge/version-0.5.0--beta13-36d67e?style=flat-square)](#下载与使用)
[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%2011%20%7C%20WebHID-539bff?style=flat-square)](#下载与使用)
[![USB](https://img.shields.io/badge/USB%20HID-2E3C%3AAF03-41d3dd?style=flat-square)](#支持设备)
[![Offline](https://img.shields.io/badge/network-100%25%20offline-9daec0?style=flat-square)](#安全边界)

原生后台 HID 读取 · 实时电压电流功率曲线 · PD / PPS / AVS / UFCS / VFC 协议监听 · 完全离线运行

</div>

---

## 核心特性

- **零驱动原生直连**：通过 USB HID（`2E3C:AF03`）直连 ，原生后台独立线程读取与 1 秒自动心跳，窗口最小化或高负载不丢帧。
- **高性能实时曲线**：支持最高全速实收帧（1 / 5 / 10 / 50 / 100 SPS 或全部实收帧）、主副双图、自定义标题、区间缩放测量、自动停止与超长记录自动分段。
- **快充协议分析**：自动监听并解码 USB PD 3.0/3.1/3.2（FIX / PPS / SPR AVS / EPR）、E-Marker、UFCS、vivo VFC 及表端能力检测结果，支持报文与曲线联动定位。
- **多格式导入导出**：支持完整归档与分块流式 CSV导入导出，支持离线回放。
- **纯本地与安全边界**：完全离线，无联网功能；原生层内置只读指令白名单与校验，**不含固件刷写（IAP）或协议诱骗/主动调压功能**。

---

## 下载与使用

前往本仓库右侧 **[Releases](../../releases)** 页面下载对应平台的预编译版本：

| 平台 | 发布文件 | 运行要求 |
| :--- | :--- | :--- |
| **macOS** (Apple Silicon) | `MeterMac-0.5.0-beta13-macos-arm64.zip` | macOS 13.0+，解压后直接运行 `MeterMac.app` |
| **Windows 11** (x64) | `MeterMac-0.5.0-beta13-win11-x64.exe` | Windows 11（内置 Edge WebView2），单文件双击即用 |
| **桌面浏览器** (跨平台) | `MeterMac-0.5.0-beta13.html` | 桌面版 Chrome / Edge（支持 WebHID），本地直接打开 |

> **使用提示**：先连接测试仪的电脑通信口并点击「连接电流表」，某些情况下可能需要连接两次，待状态变为已连接 / 监听中后再接入待测充电设备，以便捕获完整快充握手过程。

---

## 支持设备

- **RK-X3**（固件 V2.01 / V2.02）
- **RK-X3 SE**（最新固件）

---

## 项目结构

```text
.
├── web/                  # 跨平台核心前端、协议解码与 42 枚 SVG 协议字标
├── macos/                # macOS 原生客户端宿主（Swift + WKWebView + IOKit HID）
└── scripts/              # 单文件 HTML 打包、原生钩子注入与全平台构建脚本
```
---


## 安全边界

- 本项目仅使用只读监听与测量指令（`0x00 / 0x03 / 0x05 / 0x06 / 0x12 / 0xFF`），原生发送层会拦截任何未授权或固件写入指令。
- 未签名桌面包首次打开时，macOS 若提示「无法验证开发者」可在「系统设置 → 隐私与安全性」中放行；Windows 若出现 SmartScreen 提示点击「更多信息 → 仍要运行」即可。
---
## 特别感谢
在此特别感谢 **瑞垦科技** 对本项目的支持