import Foundation
import IOKit
import IOKit.hid

struct MeterDeviceInfo {
    let id: String
    let vendorId: Int
    let productId: Int
    let productName: String
    let outReportSize: Int

    var dictionary: [String: Any] {
        [
            "id": id,
            "vendorId": vendorId,
            "productId": productId,
            "productName": productName,
            "outReportSize": outReportSize
        ]
    }
}

struct MeterInputPacket {
    let reportId: Int
    let data: Data
    let uptimeMs: Double
    let utcMs: Double
}

final class MeterHIDManager {
    private static let vendorId = 0x2E3C
    private static let productId = 0xAF03
    private static let allowedCommands: Set<UInt8> = [0x00, 0x03, 0x05, 0x06, 0x12, 0xFF]

    var onBatch: (([MeterInputPacket]) -> Void)?
    var onConnect: ((MeterDeviceInfo) -> Void)?
    var onDisconnect: ((String) -> Void)?
    var onFault: ((String) -> Void)?

    private var ioThread: Thread?
    private var ioRunLoop: CFRunLoop?
    private let readySem = DispatchSemaphore(value: 0)

    private var manager: IOHIDManager?
    private var devices: [String: (device: IOHIDDevice, info: MeterDeviceInfo)] = [:]
    private var activeId: String?
    private var activeDevice: IOHIDDevice?
    private var isOpen = false
    private var inputBuf = [UInt8](repeating: 0, count: 64)

    private var batchQueue: [MeterInputPacket] = []
    private var batchTimer: CFRunLoopTimer?
    private var heartbeatTimer: CFRunLoopTimer?
    private var recordingActivity: NSObjectProtocol?
    private var rxSeq: UInt64 = 0

    init() {
        let t = Thread { [weak self] in
            self?.runIOLoop()
        }
        t.name = "MeterMac HID I/O"
        t.qualityOfService = .userInteractive
        ioThread = t
        t.start()
        readySem.wait()
    }

    deinit {
        setRecordingActivity(false)
        stopIOLoop()
    }

    func setRecordingActivity(_ active: Bool) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            if active {
                if self.recordingActivity == nil {
                    self.recordingActivity = ProcessInfo.processInfo.beginActivity(
                        options: [.userInitiated, .idleSystemSleepDisabled],
                        reason: "MeterMac active data recording"
                    )
                }
            } else if let act = self.recordingActivity {
                ProcessInfo.processInfo.endActivity(act)
                self.recordingActivity = nil
            }
        }
    }

    private func runOnIO(_ block: @escaping () -> Void) {
        guard let rl = ioRunLoop else { return }
        CFRunLoopPerformBlock(rl, CFRunLoopMode.defaultMode.rawValue) {
            block()
        }
        CFRunLoopWakeUp(rl)
    }

    private func runIOLoop() {
        guard let rl = CFRunLoopGetCurrent() else {
            readySem.signal()
            return
        }
        ioRunLoop = rl

        let mgr = IOHIDManagerCreate(kCFAllocatorDefault, IOOptionBits(kIOHIDOptionsTypeNone))
        let match: [String: Any] = [
            kIOHIDVendorIDKey as String: Self.vendorId,
            kIOHIDProductIDKey as String: Self.productId
        ]
        IOHIDManagerSetDeviceMatching(mgr, match as CFDictionary)

        let ctx = Unmanaged.passUnretained(self).toOpaque()
        IOHIDManagerRegisterDeviceMatchingCallback(mgr, { ctx, _, _, device in
            guard let ctx else { return }
            let me = Unmanaged<MeterHIDManager>.fromOpaque(ctx).takeUnretainedValue()
            me.handleDeviceMatched(device)
        }, ctx)

        IOHIDManagerRegisterDeviceRemovalCallback(mgr, { ctx, _, _, device in
            guard let ctx else { return }
            let me = Unmanaged<MeterHIDManager>.fromOpaque(ctx).takeUnretainedValue()
            me.handleDeviceRemoved(device)
        }, ctx)

        IOHIDManagerScheduleWithRunLoop(mgr, rl, CFRunLoopMode.defaultMode.rawValue)
        IOHIDManagerOpen(mgr, IOOptionBits(kIOHIDOptionsTypeNone))
        manager = mgr

        // Periodic 12ms batch flush timer on IO runloop
        var timerCtx = CFRunLoopTimerContext(version: 0, info: ctx, retain: nil, release: nil, copyDescription: nil)
        let timer = CFRunLoopTimerCreate(
            kCFAllocatorDefault,
            CFAbsoluteTimeGetCurrent() + 0.012,
            0.012,
            0,
            0,
            { _, info in
                guard let info else { return }
                let me = Unmanaged<MeterHIDManager>.fromOpaque(info).takeUnretainedValue()
                me.flushBatchToUI()
            },
            &timerCtx
        )
        if let timer {
            batchTimer = timer
            CFRunLoopAddTimer(rl, timer, CFRunLoopMode.defaultMode)
        }

        // Seed currently attached devices
        refreshDeviceMap()
        readySem.signal()

        CFRunLoopRun()

        if let timer = batchTimer {
            CFRunLoopTimerInvalidate(timer)
            batchTimer = nil
        }
        closeActiveOnIO()
        if let mgr = manager {
            IOHIDManagerUnscheduleFromRunLoop(mgr, rl, CFRunLoopMode.defaultMode.rawValue)
            IOHIDManagerClose(mgr, IOOptionBits(kIOHIDOptionsTypeNone))
            manager = nil
        }
    }

    private func stopIOLoop() {
        guard let rl = ioRunLoop else { return }
        CFRunLoopPerformBlock(rl, CFRunLoopMode.defaultMode.rawValue) { [weak self] in
            self?.closeActiveOnIO()
            CFRunLoopStop(rl)
        }
        CFRunLoopWakeUp(rl)
    }

    private func deviceInfo(for device: IOHIDDevice) -> MeterDeviceInfo? {
        let vid = (IOHIDDeviceGetProperty(device, kIOHIDVendorIDKey as CFString) as? NSNumber)?.intValue ?? 0
        let pid = (IOHIDDeviceGetProperty(device, kIOHIDProductIDKey as CFString) as? NSNumber)?.intValue ?? 0
        guard vid == Self.vendorId && pid == Self.productId else { return nil }

        let outSize = (IOHIDDeviceGetProperty(device, kIOHIDMaxOutputReportSizeKey as CFString) as? NSNumber)?.intValue ?? 64
        let inSize = (IOHIDDeviceGetProperty(device, kIOHIDMaxInputReportSizeKey as CFString) as? NSNumber)?.intValue ?? 64
        guard outSize == 64 && inSize >= 64 else { return nil }

        let loc = (IOHIDDeviceGetProperty(device, kIOHIDLocationIDKey as CFString) as? NSNumber)?.uint64Value ?? 0
        let ptrVal = UInt(bitPattern: Unmanaged.passUnretained(device).toOpaque())
        let id = String(format: "hid-%04x-%04x-%llx-%lx", vid, pid, loc, ptrVal)
        let name = (IOHIDDeviceGetProperty(device, kIOHIDProductKey as CFString) as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)

        return MeterDeviceInfo(
            id: id,
            vendorId: vid,
            productId: pid,
            productName: (name?.isEmpty == false) ? name! : "RK-X3 / RK-X3SE",
            outReportSize: outSize
        )
    }

    private func refreshDeviceMap() {
        guard let mgr = manager, let set = IOHIDManagerCopyDevices(mgr) as? Set<IOHIDDevice> else { return }
        var next: [String: (IOHIDDevice, MeterDeviceInfo)] = [:]
        for dev in set {
            if let info = deviceInfo(for: dev) {
                next[info.id] = (dev, info)
            }
        }
        devices = next
    }

    private func handleDeviceMatched(_ device: IOHIDDevice) {
        guard let info = deviceInfo(for: device) else { return }
        devices[info.id] = (device, info)
        DispatchQueue.main.async { [weak self] in
            self?.onConnect?(info)
        }
    }

    private func handleDeviceRemoved(_ device: IOHIDDevice) {
        let removedKey = devices.first(where: { CFEqual($0.value.device, device) })?.key
        if let key = removedKey {
            devices.removeValue(forKey: key)
        }
        if let active = activeDevice, CFEqual(active, device) {
            closeActiveOnIO()
            DispatchQueue.main.async { [weak self] in
                self?.onDisconnect?("电流表已拔出，已有记录可导出")
            }
        }
    }

    private func flushBatchToUI() {
        guard !batchQueue.isEmpty else { return }
        let batch = batchQueue
        batchQueue.removeAll(keepingCapacity: true)
        DispatchQueue.main.async { [weak self] in
            self?.onBatch?(batch)
        }
    }

    private func handleInputReport(reportId: UInt32, report: UnsafeMutablePointer<UInt8>, length: CFIndex) {
        guard isOpen, length > 0 else { return }
        let data = Data(bytes: report, count: Int(length))
        let pkt = MeterInputPacket(
            reportId: Int(reportId),
            data: data,
            uptimeMs: ProcessInfo.processInfo.systemUptime * 1000.0,
            utcMs: Date().timeIntervalSince1970 * 1000.0
        )
        if batchQueue.count < 50000 {
            batchQueue.append(pkt)
        }
        if batchQueue.count >= 8 {
            flushBatchToUI()
        }
    }

    private func stopHeartbeatOnIO() {
        if let ht = heartbeatTimer {
            CFRunLoopTimerInvalidate(ht)
            heartbeatTimer = nil
        }
    }

    private func startHeartbeatOnIO() {
        stopHeartbeatOnIO()
        guard let rl = ioRunLoop else { return }
        let ctx = Unmanaged.passUnretained(self).toOpaque()
        var timerCtx = CFRunLoopTimerContext(version: 0, info: ctx, retain: nil, release: nil, copyDescription: nil)
        let timer = CFRunLoopTimerCreate(
            kCFAllocatorDefault,
            CFAbsoluteTimeGetCurrent() + 1.0,
            1.0,
            0,
            0,
            { _, info in
                guard let info else { return }
                let me = Unmanaged<MeterHIDManager>.fromOpaque(info).takeUnretainedValue()
                me.sendHeartbeatOnIO()
            },
            &timerCtx
        )
        if let timer {
            heartbeatTimer = timer
            CFRunLoopAddTimer(rl, timer, CFRunLoopMode.defaultMode)
        }
    }

    private func sendHeartbeatOnIO() {
        guard isOpen, let dev = activeDevice else {
            stopHeartbeatOnIO()
            return
        }
        var hb = [UInt8](repeating: 0, count: 64)
        hb[0] = 0xAA; hb[1] = 0x06; hb[2] = 0x06; hb[3] = 0x01
        let crc = Self.meterCRC16(hb, count: 4)
        hb[4] = UInt8((crc >> 8) & 0xFF)
        hb[5] = UInt8(crc & 0xFF)
        let ret = IOHIDDeviceSetReport(dev, kIOHIDReportTypeOutput, 0, hb, hb.count)
        if ret != kIOReturnSuccess {
            stopHeartbeatOnIO()
            let msg = String(format: "心跳发送失败 (0x%08x)", UInt32(bitPattern: ret))
            DispatchQueue.main.async { [weak self] in
                self?.onFault?(msg)
            }
        }
    }

    private func closeActiveOnIO() {
        stopHeartbeatOnIO()
        if let dev = activeDevice {
            if isOpen {
                IOHIDDeviceRegisterInputReportCallback(dev, &inputBuf, inputBuf.count, nil, nil)
                if let rl = ioRunLoop {
                    IOHIDDeviceUnscheduleFromRunLoop(dev, rl, CFRunLoopMode.defaultMode.rawValue)
                }
                IOHIDDeviceClose(dev, IOOptionBits(kIOHIDOptionsTypeNone))
            }
        }
        isOpen = false
        activeDevice = nil
        activeId = nil
        rxSeq = 0
        batchQueue.removeAll(keepingCapacity: false)
    }

    // MARK: - Public Async RPC API

    func getDevices(completion: @escaping ([MeterDeviceInfo]) -> Void) {
        runOnIO { [weak self] in
            guard let self else { return }
            self.refreshDeviceMap()
            let list = self.devices.values.map { $0.info }
            DispatchQueue.main.async { completion(list) }
        }
    }

    func discover(completion: @escaping (Result<MeterDeviceInfo, NSError>) -> Void) {
        runOnIO { [weak self] in
            guard let self else { return }
            self.refreshDeviceMap()

            if self.devices.count == 1, let only = self.devices.values.first?.info {
                DispatchQueue.main.async { completion(.success(only)) }
                return
            }
            if self.devices.count > 1 {
                let err = NSError(domain: "MeterMacHID", code: 2, userInfo: [
                    NSLocalizedDescriptionKey: "检测到多台电流表，请只连接一台 RK-X3 或 RK-X3SE 后重试。"
                ])
                DispatchQueue.main.async { completion(.failure(err)) }
                return
            }

            // No HID interface yet — check if RK-X3/X3SE needs USB Configuration 1 selected
            var errBuf = [CChar](repeating: 0, count: 512)
            let cfgRes = meter_ensure_usb_config1(&errBuf, errBuf.count)
            if cfgRes < 0 {
                let msg = String(cString: errBuf)
                let err = NSError(domain: "MeterMacHID", code: 3, userInfo: [NSLocalizedDescriptionKey: msg])
                DispatchQueue.main.async { completion(.failure(err)) }
                return
            }

            // Poll briefly for macOS IOHID to publish the newly configured HID interface
            for _ in 0..<12 {
                usleep(50_000)
                self.refreshDeviceMap()
                if self.devices.count == 1, let only = self.devices.values.first?.info {
                    DispatchQueue.main.async { completion(.success(only)) }
                    return
                }
                if self.devices.count > 1 {
                    let err = NSError(domain: "MeterMacHID", code: 2, userInfo: [
                        NSLocalizedDescriptionKey: "检测到多台电流表，请只连接一台 RK-X3 或 RK-X3SE 后重试。"
                    ])
                    DispatchQueue.main.async { completion(.failure(err)) }
                    return
                }
            }

            let msg = cfgRes == 1
                ? "已启用 USB 配置 1，但系统尚未发布 HID 接口。请重新插拔电流表后再点「连接电流表」。"
                : "未找到可用的 HID 电流表接口，请重新连接。"
            let err = NSError(domain: "MeterMacHID", code: 4, userInfo: [NSLocalizedDescriptionKey: msg])
            DispatchQueue.main.async { completion(.failure(err)) }
        }
    }

    func open(completion: @escaping (Result<MeterDeviceInfo, NSError>) -> Void) {
        runOnIO { [weak self] in
            guard let self else { return }
            if self.isOpen, let aid = self.activeId, let entry = self.devices[aid] {
                DispatchQueue.main.async { completion(.success(entry.info)) }
                return
            }

            self.refreshDeviceMap()
            if self.devices.isEmpty {
                let err = NSError(domain: "MeterMacHID", code: 4, userInfo: [
                    NSLocalizedDescriptionKey: "未找到可用的 HID 电流表接口，请重新连接。"
                ])
                DispatchQueue.main.async { completion(.failure(err)) }
                return
            }
            if self.devices.count > 1 {
                let err = NSError(domain: "MeterMacHID", code: 2, userInfo: [
                    NSLocalizedDescriptionKey: "检测到多台电流表，请只连接一台 RK-X3 或 RK-X3SE 后重试。"
                ])
                DispatchQueue.main.async { completion(.failure(err)) }
                return
            }

            let entry = self.devices.values.first!
            let dev = entry.device
            let ret = IOHIDDeviceOpen(dev, IOOptionBits(kIOHIDOptionsTypeSeizeDevice))
            if ret != kIOReturnSuccess {
                let msg: String
                if ret == kIOReturnNotPermitted {
                    msg = "系统拒绝访问 HID 设备。请在「系统设置 → 隐私与安全性 → 输入监控」中允许 MeterMac，然后重启应用重试。"
                } else if ret == kIOReturnExclusiveAccess {
                    msg = "电流表已被其他程序占用，请退出其他读表软件或已连接的浏览器标签页后重试。"
                } else {
                    msg = String(format: "打开 HID 设备失败 (0x%08x)，请重新插拔电流表后重试。", UInt32(bitPattern: ret))
                }
                let err = NSError(domain: "MeterMacHID", code: Int(ret), userInfo: [NSLocalizedDescriptionKey: msg])
                DispatchQueue.main.async { completion(.failure(err)) }
                return
            }

            self.activeDevice = dev
            self.activeId = entry.info.id
            self.isOpen = true
            self.batchQueue.removeAll(keepingCapacity: true)

            if let rl = self.ioRunLoop {
                IOHIDDeviceScheduleWithRunLoop(dev, rl, CFRunLoopMode.defaultMode.rawValue)
            }
            let ctx = Unmanaged.passUnretained(self).toOpaque()
            IOHIDDeviceRegisterInputReportCallback(dev, &self.inputBuf, self.inputBuf.count, { ctx, _, _, _, reportId, report, reportLen in
                guard let ctx else { return }
                let me = Unmanaged<MeterHIDManager>.fromOpaque(ctx).takeUnretainedValue()
                me.handleInputReport(reportId: reportId, report: report, length: reportLen)
            }, ctx)

            DispatchQueue.main.async { completion(.success(entry.info)) }
        }
    }

    func close(completion: @escaping () -> Void) {
        runOnIO { [weak self] in
            self?.closeActiveOnIO()
            DispatchQueue.main.async { completion() }
        }
    }

    func flush(completion: @escaping () -> Void) {
        runOnIO { [weak self] in
            // CRITICAL: Deliver all already-received packets to main queue BEFORE resolving flush!
            self?.flushBatchToUI()
            DispatchQueue.main.async { completion() }
        }
    }

    private static func meterCRC16(_ bytes: [UInt8], count: Int) -> UInt16 {
        var v: UInt32 = 17
        for i in 0..<count {
            v ^= UInt32(bytes[i]) << 8
            for _ in 0..<8 {
                v = ((v << 1) ^ ((v & 0x8000) != 0 ? 0x2507 : 0)) & 0xFFFF
            }
        }
        return UInt16((v + 1) & 0xFFFF)
    }

    private static func validateOutbound(_ bytes: [UInt8], maxSize: Int) -> String? {
        guard bytes.count >= 5 && bytes.count <= maxSize else {
            return "HID 输出报告长度无效 (\(bytes.count))"
        }
        guard bytes[0] == 0xAA else {
            return String(format: "拒绝发送非标准帧头命令 (0x%02X)", bytes[0])
        }
        let frameLen = Int(bytes[1])
        guard frameLen >= 5 && frameLen <= bytes.count else {
            return "HID 命令帧长度异常 (\(frameLen))"
        }
        let cmd = bytes[2]
        guard allowedCommands.contains(cmd) else {
            return String(format: "已拦截未授权命令 0x%02X", cmd)
        }
        let expected = meterCRC16(bytes, count: frameLen - 2)
        let actual = (UInt16(bytes[frameLen - 2]) << 8) | UInt16(bytes[frameLen - 1])
        guard expected == actual else {
            return "HID 命令 CRC16 校验不匹配"
        }
        return nil
    }

    func sendReport(reportId: Int, data: Data, completion: @escaping (Result<Void, NSError>) -> Void) {
        runOnIO { [weak self] in
            guard let self else { return }
            guard self.isOpen, let dev = self.activeDevice else {
                let err = NSError(domain: "MeterMacHID", code: 5, userInfo: [NSLocalizedDescriptionKey: "HID 设备未打开"])
                DispatchQueue.main.async { completion(.failure(err)) }
                return
            }

            let bytes = [UInt8](data)
            if let errMsg = Self.validateOutbound(bytes, maxSize: 64) {
                let err = NSError(domain: "MeterMacHID", code: 6, userInfo: [NSLocalizedDescriptionKey: errMsg])
                DispatchQueue.main.async { completion(.failure(err)) }
                return
            }

            if bytes[2] == 0x05 {
                self.stopHeartbeatOnIO()
            }

            var outBuf = [UInt8](repeating: 0, count: 64)
            for i in 0..<bytes.count { outBuf[i] = bytes[i] }

            let ret = IOHIDDeviceSetReport(dev, kIOHIDReportTypeOutput, CFIndex(reportId), outBuf, outBuf.count)
            if ret != kIOReturnSuccess {
                let msg = String(format: "HID 发送失败 (0x%08x)", UInt32(bitPattern: ret))
                let err = NSError(domain: "MeterMacHID", code: Int(ret), userInfo: [NSLocalizedDescriptionKey: msg])
                DispatchQueue.main.async { completion(.failure(err)) }
                return
            }
            if bytes[2] == 0xFF {
                self.startHeartbeatOnIO()
            }
            DispatchQueue.main.async { completion(.success(())) }
        }
    }
}
