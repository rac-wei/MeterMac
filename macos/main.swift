import Cocoa
import WebKit
import UniformTypeIdentifiers

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
    private var window: NSWindow?
    private var webView: WKWebView?
    private let hidManager = MeterHIDManager()

    private var pageReady = false
    private var pendingOpenFiles: [URL] = []
    private var saveHandles: [String: (FileHandle, URL)] = [:]
    private var saveSeq: UInt64 = 0
    private var isQuittingConfirmed = false

    private static let persistedKeys: Set<String> = ["meter-settings-v2", "metermac-csv-sequence"]

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.appearance = NSAppearance(named: .darkAqua)
        setupMenus()
        setupWindowAndWebView()
        setupHIDCallbacks()
        loadMeterHTML()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag {
            window?.makeKeyAndOrderFront(nil)
        }
        return true
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        guard !urls.isEmpty else { return }
        if pageReady {
            openFilesInWebView(urls)
        } else {
            pendingOpenFiles.append(contentsOf: urls)
        }
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if isQuittingConfirmed {
            return .terminateNow
        }
        checkUnsavedAndShutdown { [weak self] allow in
            guard let self else { return }
            if allow {
                self.isQuittingConfirmed = true
                self.hidManager.setRecordingActivity(false)
                self.closeAllSaveHandles(deletePartial: true)
                NSApp.reply(toApplicationShouldTerminate: true)
            } else {
                NSApp.reply(toApplicationShouldTerminate: false)
            }
        }
        return .terminateLater
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if isQuittingConfirmed { return true }
        NSApp.terminate(nil)
        return false
    }

    // MARK: - Window & Standard WKWebView

    private func setupWindowAndWebView() {
        let config = WKWebViewConfiguration()
        let contentController = WKUserContentController()
        contentController.add(self, name: "meterHID")
        contentController.add(self, name: "meterApp")

        let userScript = WKUserScript(source: buildBridgeScript(), injectionTime: .atDocumentStart, forMainFrameOnly: true)
        contentController.addUserScript(userScript)
        config.userContentController = contentController

        let rect = NSRect(x: 0, y: 0, width: 1380, height: 860)
        let win = NSWindow(
            contentRect: rect,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        win.title = "MeterMac · RK-X3 / X3 SE 充电记录仪"
        win.minSize = NSSize(width: 860, height: 600)
        win.backgroundColor = NSColor(srgbRed: 10/255.0, green: 16/255.0, blue: 24/255.0, alpha: 1.0)
        win.isOpaque = true
        win.delegate = self
        win.setFrameAutosaveName("MeterMacMainWindow")
        win.center()

        let wv = WKWebView(frame: win.contentView!.bounds, configuration: config)
        wv.autoresizingMask = [.width, .height]
        wv.navigationDelegate = self
        wv.uiDelegate = self
        wv.allowsBackForwardNavigationGestures = false
        wv.setValue(false, forKey: "drawsBackground")

        win.contentView?.addSubview(wv)
        win.makeKeyAndOrderFront(nil)

        self.window = win
        self.webView = wv
    }

    private func jsonLiteral(_ value: Any) -> String {
        if let data = try? JSONSerialization.data(withJSONObject: [value]),
           let str = String(data: data, encoding: .utf8), str.count >= 2 {
            return String(str.dropFirst().dropLast())
        }
        return "null"
    }

    private func buildBridgeScript() -> String {
        var initialPrefs: [String: String] = [:]
        for key in Self.persistedKeys {
            if let v = UserDefaults.standard.string(forKey: key) {
                initialPrefs[key] = v
            }
        }
        let prefsJson = jsonLiteral(initialPrefs)
        let uptimeMs = String(format: "%.3f", ProcessInfo.processInfo.systemUptime * 1000.0)

        return """
        (() => {
          'use strict';

          // 1) Reliable persistence for MeterMac settings & CSV sequence across launches (UserDefaults)
          const initialPrefs = \(prefsJson);
          const origSetItem = Storage.prototype.setItem;
          const origGetItem = Storage.prototype.getItem;
          const memStore = new Map();
          if (initialPrefs && typeof initialPrefs === 'object') {
            for (const [k, v] of Object.entries(initialPrefs)) {
              memStore.set(k, String(v));
              try { origSetItem.call(localStorage, k, String(v)); } catch {}
            }
          }
          Storage.prototype.setItem = function(key, val) {
            const k = String(key), v = String(val);
            memStore.set(k, v);
            if (k === 'meter-settings-v2' || k === 'metermac-csv-sequence') {
              try { window.webkit.messageHandlers.meterApp.postMessage({ op: 'savePref', key: k, value: v }); } catch {}
            }
            try { origSetItem.call(this, k, v); } catch {}
          };
          Storage.prototype.getItem = function(key) {
            const k = String(key);
            try {
              const v = origGetItem.call(this, k);
              if (v !== null) return v;
            } catch {}
            return memStore.has(k) ? memStore.get(k) : null;
          };

          // 2) Promise RPC helper for native bridge
          let rpcSeq = 0;
          const pending = new Map();
          function callNative(channel, op, payload = {}) {
            const id = ++rpcSeq;
            return new Promise((resolve, reject) => {
              pending.set(id, { resolve, reject });
              try {
                window.webkit.messageHandlers[channel].postMessage({ id, op, ...payload });
              } catch (e) {
                pending.delete(id);
                reject(e);
              }
            });
          }

          window.__meterMacResolve = (id, ok, resultOrError) => {
            const p = pending.get(id);
            if (!p) return;
            pending.delete(id);
            if (ok) p.resolve(resultOrError);
            else p.reject(new Error(String(resultOrError || '原生操作失败')));
          };

          // 3) Drift-free batch clock alignment between native systemUptime (ms) and performance.now()
          let uptimeOffset = performance.now() - \(uptimeMs);
          let clockSynced = false;
          function syncBatchClock(sentAtMs, jsNow) {
            if (!Number.isFinite(sentAtMs)) return;
            const estNow = sentAtMs + uptimeOffset;
            if (!clockSynced || estNow > jsNow + 2 || (jsNow - estNow) > 200) {
              uptimeOffset = jsNow - sentAtMs;
              clockSynced = true;
            } else {
              uptimeOffset = uptimeOffset * 0.9 + (jsNow - sentAtMs) * 0.1;
            }
          }

          function decodeBase64(b64) {
            const bin = atob(b64);
            const arr = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
            return arr;
          }

          function encodeBase64(u8) {
            let bin = '';
            const step = 0x8000;
            for (let i = 0; i < u8.length; i += step) {
              bin += String.fromCharCode.apply(null, u8.subarray(i, Math.min(i + step, u8.length)));
            }
            return btoa(bin);
          }

          // 4) Native HID Device Wrapper
          const deviceCache = new Map();
          const listeners = { connect: new Set(), disconnect: new Set() };
          let activeDevice = null;

          function makeCollection(outSize) {
            return [{
              usagePage: 0xFF00,
              usage: 1,
              children: [],
              outputReports: [{ reportId: 0, items: [{ reportSize: 8, reportCount: outSize || 64 }] }],
              inputReports: [{ reportId: 0, items: [{ reportSize: 8, reportCount: 64 }] }]
            }];
          }

          function wrapDevice(info) {
            let dev = deviceCache.get(info.id);
            if (!dev) {
              dev = {
                id: info.id,
                vendorId: info.vendorId,
                productId: info.productId,
                productName: info.productName || 'RK-X3 / RK-X3SE',
                collections: makeCollection(info.outReportSize),
                native: true,
                background: true,
                opened: false,
                oninputreport: null,
                async open() {
                  if (this.opened) return;
                  await callNative('meterHID', 'open');
                  this.opened = true;
                  activeDevice = this;
                },
                async close() {
                  try { await callNative('meterHID', 'close'); }
                  finally {
                    this.opened = false;
                    if (activeDevice === this) activeDevice = null;
                  }
                },
                async sendReport(reportId, data) {
                  const u8 = data instanceof Uint8Array
                    ? data
                    : ArrayBuffer.isView(data)
                      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
                      : new Uint8Array(data);
                  await callNative('meterHID', 'send', { reportId: reportId | 0, data: encodeBase64(u8) });
                },
                async flush() {
                  await callNative('meterHID', 'flush');
                }
              };
              deviceCache.set(info.id, dev);
            } else {
              dev.productName = info.productName || dev.productName;
              dev.collections = makeCollection(info.outReportSize);
            }
            return dev;
          }

          window.__meterMacDeliverBatch = (packets, sentAtMs) => {
            const dev = activeDevice;
            if (!dev || !dev.opened || typeof dev.oninputreport !== 'function' || !packets || !packets.length) return;
            const jsNow = performance.now();
            syncBatchClock(sentAtMs, jsNow);
            for (let i = 0; i < packets.length; i++) {
              const p = packets[i];
              const bytes = decodeBase64(p.b);
              const ts = Math.max(0.001, Math.min(jsNow, p.t + uptimeOffset));
              dev.oninputreport({
                device: dev,
                reportId: p.r,
                data: new DataView(bytes.buffer),
                timeStamp: ts,
                utc: p.u
              });
            }
          };

          window.__meterMacOnConnect = (info) => {
            const dev = wrapDevice(info);
            for (const fn of listeners.connect) {
              try { fn({ device: dev }); } catch {}
            }
          };

          window.__meterMacOnDisconnect = (reason) => {
            const dev = activeDevice;
            if (dev) {
              dev.opened = false;
              activeDevice = null;
              for (const fn of listeners.disconnect) {
                try { fn({ device: dev, reason }); } catch {}
              }
            }
            if (typeof window.__meterMacNativeDisconnect === 'function') {
              try { window.__meterMacNativeDisconnect(reason || '电流表已拔出，已有记录可导出'); } catch {}
            }
          };

          window.__meterMacOnFault = (reason) => {
            if (typeof window.__meterMacNativeDisconnect === 'function') {
              try { window.__meterMacNativeDisconnect(reason || '独立读取中断'); } catch {}
            }
          };

          const hidApi = {
            async getDevices() {
              const list = await callNative('meterHID', 'getDevices');
              return (list || []).map(wrapDevice);
            },
            async requestDevice() {
              const info = await callNative('meterHID', 'discover');
              return info ? [wrapDevice(info)] : [];
            },
            addEventListener(type, fn) {
              if (listeners[type]) listeners[type].add(fn);
            },
            removeEventListener(type, fn) {
              if (listeners[type]) listeners[type].delete(fn);
            }
          };
          try { Object.defineProperty(navigator, 'hid', { value: hidApi, configurable: true }); }
          catch { navigator.hid = hidApi; }

          // 5) Native streaming file save
          window.__meterMacSave = async (name, body, binary = false, maskFn = null) => {
            let blob;
            if (body instanceof Blob) {
              blob = body;
            } else if (binary) {
              const bytes = new TextEncoder().encode(String(body));
              blob = new Blob([maskFn ? maskFn(bytes) : bytes], { type: 'application/octet-stream' });
            } else {
              blob = new Blob([String(body)], { type: 'text/plain;charset=utf-8' });
            }
            const token = await callNative('meterApp', 'saveBegin', { name: String(name) });
            if (!token) return false;
            const chunkSize = 1024 * 1024;
            try {
              for (let offset = 0; offset < blob.size; offset += chunkSize) {
                const slice = blob.slice(offset, Math.min(offset + chunkSize, blob.size));
                const ab = await slice.arrayBuffer();
                await callNative('meterApp', 'saveChunk', { token, data: encodeBase64(new Uint8Array(ab)) });
              }
              await callNative('meterApp', 'saveEnd', { token, ok: true });
              return true;
            } catch (e) {
              try { await callNative('meterApp', 'saveEnd', { token, ok: false }); } catch {}
              throw e;
            }
          };

          // 6) Native app control helpers
          window.__meterMacNative = {
            transportLabel: 'macOS 原生 · IOKit HID',
            setRecording(active) {
              try { window.webkit.messageHandlers.meterApp.postMessage({ op: 'setRecording', active: !!active }); } catch {}
            },
            requestQuit() {
              try { window.webkit.messageHandlers.meterApp.postMessage({ op: 'requestQuit' }); } catch {}
            }
          };
        })();
        """
    }

    private func loadMeterHTML() {
        guard let htmlURL = Bundle.main.url(forResource: "MeterMac", withExtension: "html") else {
            let alert = NSAlert()
            alert.alertStyle = .critical
            alert.messageText = "找不到内置界面资源 MeterMac.html"
            alert.informativeText = "请重新构建 MeterMac.app。"
            alert.runModal()
            NSApp.terminate(nil)
            return
        }
        webView?.loadFileURL(htmlURL, allowingReadAccessTo: htmlURL.deletingLastPathComponent())
    }

    // MARK: - HID Callbacks -> JS

    private func setupHIDCallbacks() {
        hidManager.onBatch = { [weak self] packets in
            guard let self, let wv = self.webView, !packets.isEmpty else { return }
            let items: [[String: Any]] = packets.map { pkt in
                [
                    "r": pkt.reportId,
                    "t": pkt.uptimeMs,
                    "u": pkt.utcMs,
                    "b": pkt.data.base64EncodedString()
                ]
            }
            if let data = try? JSONSerialization.data(withJSONObject: items),
               let json = String(data: data, encoding: .utf8) {
                let nowMs = String(format: "%.3f", ProcessInfo.processInfo.systemUptime * 1000.0)
                wv.evaluateJavaScript("window.__meterMacDeliverBatch(\(json),\(nowMs));", completionHandler: nil)
            }
        }

        hidManager.onConnect = { [weak self] info in
            guard let self, let wv = self.webView else { return }
            if let data = try? JSONSerialization.data(withJSONObject: info.dictionary),
               let json = String(data: data, encoding: .utf8) {
                wv.evaluateJavaScript("window.__meterMacOnConnect(\(json));", completionHandler: nil)
            }
        }

        hidManager.onDisconnect = { [weak self] reason in
            guard let self, let wv = self.webView else { return }
            wv.evaluateJavaScript("window.__meterMacOnDisconnect(\(self.jsonLiteral(reason)));", completionHandler: nil)
        }

        hidManager.onFault = { [weak self] reason in
            guard let self, let wv = self.webView else { return }
            wv.evaluateJavaScript("window.__meterMacOnFault(\(self.jsonLiteral(reason)));", completionHandler: nil)
        }
    }

    // MARK: - WKScriptMessageHandler

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any] else { return }
        let id = (body["id"] as? NSNumber)?.intValue ?? 0
        let op = body["op"] as? String ?? ""

        if message.name == "meterHID" {
            handleHIDMessage(id: id, op: op, body: body)
        } else if message.name == "meterApp" {
            handleAppMessage(id: id, op: op, body: body)
        }
    }

    private func resolveRPC(id: Int, ok: Bool, value: Any?) {
        guard let wv = webView, id > 0 else { return }
        let valLiteral = value != nil ? jsonLiteral(value!) : "null"
        DispatchQueue.main.async {
            wv.evaluateJavaScript("window.__meterMacResolve(\(id),\(ok ? "true" : "false"),\(valLiteral));", completionHandler: nil)
        }
    }

    private func handleHIDMessage(id: Int, op: String, body: [String: Any]) {
        switch op {
        case "getDevices":
            hidManager.getDevices { [weak self] list in
                self?.resolveRPC(id: id, ok: true, value: list.map { $0.dictionary })
            }
        case "discover":
            hidManager.discover { [weak self] res in
                switch res {
                case .success(let info): self?.resolveRPC(id: id, ok: true, value: info.dictionary)
                case .failure(let err):  self?.resolveRPC(id: id, ok: false, value: err.localizedDescription)
                }
            }
        case "open":
            hidManager.open { [weak self] res in
                switch res {
                case .success(let info): self?.resolveRPC(id: id, ok: true, value: info.dictionary)
                case .failure(let err):  self?.resolveRPC(id: id, ok: false, value: err.localizedDescription)
                }
            }
        case "close":
            hidManager.close { [weak self] in
                self?.resolveRPC(id: id, ok: true, value: true)
            }
        case "flush":
            hidManager.flush { [weak self] in
                self?.resolveRPC(id: id, ok: true, value: true)
            }
        case "send":
            let reportId = (body["reportId"] as? NSNumber)?.intValue ?? 0
            guard let b64 = body["data"] as? String, let data = Data(base64Encoded: b64) else {
                resolveRPC(id: id, ok: false, value: "无效的 HID 输出数据")
                return
            }
            hidManager.sendReport(reportId: reportId, data: data) { [weak self] res in
                switch res {
                case .success:          self?.resolveRPC(id: id, ok: true, value: true)
                case .failure(let err): self?.resolveRPC(id: id, ok: false, value: err.localizedDescription)
                }
            }
        default:
            resolveRPC(id: id, ok: false, value: "未知 HID 操作: \(op)")
        }
    }

    private func handleAppMessage(id: Int, op: String, body: [String: Any]) {
        switch op {
        case "savePref":
            if let key = body["key"] as? String, Self.persistedKeys.contains(key), let val = body["value"] as? String {
                UserDefaults.standard.set(val, forKey: key)
            }
        case "setRecording":
            let active = (body["active"] as? NSNumber)?.boolValue ?? false
            hidManager.setRecordingActivity(active)
        case "requestQuit":
            NSApp.terminate(nil)
        case "saveBegin":
            let suggested = (body["name"] as? String) ?? "MeterMac-export.csv"
            let panel = NSSavePanel()
            panel.nameFieldStringValue = suggested
            panel.canCreateDirectories = true
            let handler: (NSApplication.ModalResponse) -> Void = { [weak self] response in
                guard let self else { return }
                guard response == .OK, let url = panel.url else {
                    self.resolveRPC(id: id, ok: true, value: NSNull())
                    return
                }
                FileManager.default.createFile(atPath: url.path, contents: nil)
                do {
                    let fh = try FileHandle(forWritingTo: url)
                    try fh.truncate(atOffset: 0)
                    self.saveSeq += 1
                    let token = "save_\(self.saveSeq)"
                    self.saveHandles[token] = (fh, url)
                    self.resolveRPC(id: id, ok: true, value: token)
                } catch {
                    self.resolveRPC(id: id, ok: false, value: "无法创建保存文件：\(error.localizedDescription)")
                }
            }
            if let win = window {
                panel.beginSheetModal(for: win, completionHandler: handler)
            } else {
                handler(panel.runModal())
            }
        case "saveChunk":
            guard let token = body["token"] as? String,
                  let (fh, _) = saveHandles[token],
                  let b64 = body["data"] as? String,
                  let data = Data(base64Encoded: b64) else {
                resolveRPC(id: id, ok: false, value: "写入文件块失败")
                return
            }
            do {
                try fh.write(contentsOf: data)
                resolveRPC(id: id, ok: true, value: true)
            } catch {
                resolveRPC(id: id, ok: false, value: "写入文件块失败")
            }
        case "saveEnd":
            if let token = body["token"] as? String, let (fh, url) = saveHandles.removeValue(forKey: token) {
                try? fh.close()
                let ok = (body["ok"] as? NSNumber)?.boolValue ?? true
                if !ok {
                    try? FileManager.default.removeItem(at: url)
                }
            }
            resolveRPC(id: id, ok: true, value: true)
        default:
            if id > 0 {
                resolveRPC(id: id, ok: false, value: "未知应用操作: \(op)")
            }
        }
    }

    private func closeAllSaveHandles(deletePartial: Bool) {
        for (_, (fh, url)) in saveHandles {
            try? fh.close()
            if deletePartial {
                try? FileManager.default.removeItem(at: url)
            }
        }
        saveHandles.removeAll()
    }

    // MARK: - Navigation & UI Delegates

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        pageReady = true
        if !pendingOpenFiles.isEmpty {
            let urls = pendingOpenFiles
            pendingOpenFiles.removeAll()
            openFilesInWebView(urls)
        }
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.message = "选择 MeterMac 记录文件（支持 MMX、RPD、RUD、RDB、CSV、JSON）"
        let finish: (NSApplication.ModalResponse) -> Void = { resp in
            completionHandler(resp == .OK ? panel.urls : nil)
        }
        if let win = window {
            panel.beginSheetModal(for: win, completionHandler: finish)
        } else {
            finish(panel.runModal())
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let alert = NSAlert()
        alert.messageText = "MeterMac"
        alert.informativeText = message
        alert.addButton(withTitle: "好")
        if let win = window {
            alert.beginSheetModal(for: win) { _ in completionHandler() }
        } else {
            alert.runModal()
            completionHandler()
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = "MeterMac"
        alert.informativeText = message
        alert.addButton(withTitle: "确定")
        alert.addButton(withTitle: "取消")
        if let win = window {
            alert.beginSheetModal(for: win) { resp in completionHandler(resp == .alertFirstButtonReturn) }
        } else {
            completionHandler(alert.runModal() == .alertFirstButtonReturn)
        }
    }

    private func openFilesInWebView(_ urls: [URL]) {
        guard let wv = webView else { return }
        var items: [[String: String]] = []
        for url in urls {
            if let data = try? Data(contentsOf: url) {
                items.append([
                    "name": url.lastPathComponent,
                    "data": data.base64EncodedString()
                ])
            }
        }
        guard !items.isEmpty,
              let jsonData = try? JSONSerialization.data(withJSONObject: items),
              let json = String(data: jsonData, encoding: .utf8) else { return }
        wv.evaluateJavaScript("window.__meterMacApp?.openNativeFiles(\(json));", completionHandler: nil)
    }

    // MARK: - Shutdown Confirmation

    private func checkUnsavedAndShutdown(completion: @escaping (Bool) -> Void) {
        guard let wv = webView, pageReady else {
            hidManager.close { completion(true) }
            return
        }

        wv.evaluateJavaScript("window.__meterMacApp ? JSON.stringify(window.__meterMacApp.status()) : '{}'") { [weak self] result, _ in
            guard let self else { completion(true); return }
            var recording = false
            var unsaved = false
            if let str = result as? String, let data = str.data(using: .utf8),
               let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                recording = (obj["recording"] as? Bool) ?? false
                unsaved = (obj["unsaved"] as? Bool) ?? false
            }

            let proceed: () -> Void = {
                var finished = false
                let finishOnce: () -> Void = {
                    if finished { return }
                    finished = true
                    self.hidManager.close { completion(true) }
                }
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.5, execute: finishOnce)
                wv.evaluateJavaScript("if (window.__meterMacApp && window.__meterMacApp.shutdown) { window.__meterMacApp.shutdown(); }") { _, _ in
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.15, execute: finishOnce)
                }
            }

            if recording || unsaved {
                let alert = NSAlert()
                alert.alertStyle = .warning
                if recording {
                    alert.messageText = "正在记录数据，确定退出吗？"
                    alert.informativeText = "直接退出将停止当前记录并丢弃内存中未导出的数据。"
                } else {
                    alert.messageText = "有尚未导出的记录，确定退出吗？"
                    alert.informativeText = "关闭应用后内存中的测量和协议记录将被清空，建议先导出保存。"
                }
                alert.addButton(withTitle: "取消")
                alert.addButton(withTitle: "退出")
                if let win = self.window {
                    alert.beginSheetModal(for: win) { resp in
                        if resp == .alertSecondButtonReturn { proceed() }
                        else { completion(false) }
                    }
                } else {
                    if alert.runModal() == .alertSecondButtonReturn { proceed() }
                    else { completion(false) }
                }
            } else {
                proceed()
            }
        }
    }

    // MARK: - Menus

    private func setupMenus() {
        let mainMenu = NSMenu()

        let appMenuItem = NSMenuItem()
        let appMenu = NSMenu(title: "MeterMac")
        appMenu.addItem(withTitle: "关于 MeterMac", action: #selector(showAbout), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "显示设置…", action: #selector(menuSettings), keyEquivalent: ",")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "隐藏 MeterMac", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        let hideOthers = appMenu.addItem(withTitle: "隐藏其他", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
        hideOthers.keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(withTitle: "全部显示", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "退出 MeterMac", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appMenuItem.submenu = appMenu
        mainMenu.addItem(appMenuItem)

        let fileMenuItem = NSMenuItem()
        let fileMenu = NSMenu(title: "文件")
        fileMenu.addItem(withTitle: "导入记录…", action: #selector(menuImport), keyEquivalent: "o")
        fileMenu.addItem(.separator())
        fileMenu.addItem(withTitle: "导出完整记录…", action: #selector(menuExportArchive), keyEquivalent: "s")
        fileMenu.addItem(withTitle: "导出明细 CSV…", action: #selector(menuExportDetail), keyEquivalent: "")
        fileMenu.addItem(withTitle: "导出测量 CSV…", action: #selector(menuExportStandard), keyEquivalent: "")
        fileMenu.addItem(withTitle: "导出协议 CSV…", action: #selector(menuExportProto), keyEquivalent: "")
        fileMenuItem.submenu = fileMenu
        mainMenu.addItem(fileMenuItem)

        let editMenuItem = NSMenuItem()
        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu
        mainMenu.addItem(editMenuItem)

        let viewMenuItem = NSMenuItem()
        let viewMenu = NSMenu(title: "视图")
        viewMenu.addItem(withTitle: "数据记录", action: #selector(menuShowDataTab), keyEquivalent: "1")
        viewMenu.addItem(withTitle: "协议分析", action: #selector(menuShowAnalysisTab), keyEquivalent: "2")
        viewMenu.addItem(.separator())
        viewMenu.addItem(withTitle: "放大", action: #selector(menuZoomIn), keyEquivalent: "+")
        viewMenu.addItem(withTitle: "缩小", action: #selector(menuZoomOut), keyEquivalent: "-")
        viewMenu.addItem(withTitle: "实际大小", action: #selector(menuZoomReset), keyEquivalent: "0")
        viewMenuItem.submenu = viewMenu
        mainMenu.addItem(viewMenuItem)

        let winMenuItem = NSMenuItem()
        let winMenu = NSMenu(title: "窗口")
        winMenu.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        winMenu.addItem(withTitle: "缩放", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        winMenuItem.submenu = winMenu
        mainMenu.addItem(winMenuItem)
        NSApp.windowsMenu = winMenu

        NSApp.mainMenu = mainMenu
    }

    @objc private func showAbout() {
        let alert = NSAlert()
        alert.messageText = "MeterMac 0.5.0-beta13"
        alert.informativeText = "RK-X3 / RK-X3SE 电流表 macOS 原生客户端\n\n采用 IOKit 原生 USB 配置与后台 HID 独立读取，离线运行，无联网及固件写入功能。"
        alert.addButton(withTitle: "好")
        if let win = window { alert.beginSheetModal(for: win, completionHandler: nil) }
        else { alert.runModal() }
    }

    @objc private func menuImport()         { webView?.evaluateJavaScript("document.getElementById('load')?.click()", completionHandler: nil) }
    @objc private func menuExportArchive()  { webView?.evaluateJavaScript("document.getElementById('archive')?.click()", completionHandler: nil) }
    @objc private func menuExportDetail()   { webView?.evaluateJavaScript("document.getElementById('extra')?.click()", completionHandler: nil) }
    @objc private func menuExportStandard() { webView?.evaluateJavaScript("document.getElementById('standard')?.click()", completionHandler: nil) }
    @objc private func menuExportProto()    { webView?.evaluateJavaScript("document.getElementById('protoSave')?.click()", completionHandler: nil) }
    @objc private func menuSettings()       { webView?.evaluateJavaScript("document.getElementById('config')?.click()", completionHandler: nil) }
    @objc private func menuShowDataTab()    { webView?.evaluateJavaScript("document.getElementById('dataTab')?.click()", completionHandler: nil) }
    @objc private func menuShowAnalysisTab(){ webView?.evaluateJavaScript("document.getElementById('analysisTab')?.click()", completionHandler: nil) }
    @objc private func menuZoomIn()         { webView?.pageZoom = min((webView?.pageZoom ?? 1.0) + 0.1, 2.5) }
    @objc private func menuZoomOut()        { webView?.pageZoom = max((webView?.pageZoom ?? 1.0) - 0.1, 0.5) }
    @objc private func menuZoomReset()      { webView?.pageZoom = 1.0 }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = AppDelegate()
app.delegate = delegate
app.activate(ignoringOtherApps: true)
app.run()
