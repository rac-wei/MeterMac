#include "native_helpers.h"

#include <CoreFoundation/CoreFoundation.h>
#include <IOKit/IOKitLib.h>
#include <IOKit/IOCFPlugIn.h>
#include <IOKit/usb/IOUSBLib.h>

#include <stdint.h>
#include <stdio.h>

static void set_err(char* buf, size_t sz, const char* msg) {
    if (!buf || sz == 0) return;
    snprintf(buf, sz, "%s", msg ? msg : "未知错误");
}

static int validate_usb_config_descriptor(IOUSBConfigurationDescriptorPtr cfg) {
    if (!cfg || cfg->bConfigurationValue != 1 || cfg->bNumInterfaces != 1) return 0;
    const uint8_t* p = (const uint8_t*)cfg;
    const uint16_t totalLen = cfg->wTotalLength;
    if (totalLen < sizeof(IOUSBConfigurationDescriptor)) return 0;

    int foundIface = 0;
    int epIn1 = 0, epOut1 = 0, epIn4 = 0, epOut4 = 0;
    int epCount = 0;

    size_t offset = 0;
    while (offset + 2 <= totalLen) {
        uint8_t len = p[offset];
        uint8_t type = p[offset + 1];
        if (len < 2 || offset + len > totalLen) break;

        if (type == kUSBInterfaceDesc && len >= sizeof(IOUSBInterfaceDescriptor)) {
            const IOUSBInterfaceDescriptor* iface = (const IOUSBInterfaceDescriptor*)(p + offset);
            if (iface->bInterfaceNumber == 0 &&
                iface->bAlternateSetting == 0 &&
                iface->bInterfaceClass == 3 &&
                iface->bInterfaceSubClass == 0 &&
                iface->bInterfaceProtocol == 0) {
                foundIface = 1;
            }
        } else if (type == kUSBEndpointDesc && len >= sizeof(IOUSBEndpointDescriptor)) {
            const IOUSBEndpointDescriptor* ep = (const IOUSBEndpointDescriptor*)(p + offset);
            uint8_t attr = ep->bmAttributes & 0x03;
            uint16_t pkt = ep->wMaxPacketSize;
            uint8_t num = ep->bEndpointAddress & 0x0F;
            int isIn = (ep->bEndpointAddress & 0x80) != 0;
            epCount++;
            if (attr == kUSBInterrupt && pkt == 64) {
                if (num == 1 && isIn) epIn1 = 1;
                if (num == 1 && !isIn) epOut1 = 1;
                if (num == 4 && isIn) epIn4 = 1;
                if (num == 4 && !isIn) epOut4 = 1;
            }
        }
        offset += len;
    }

    return foundIface && epCount == 2 && ((epIn1 && epOut1) || (epIn4 && epOut4));
}

int meter_ensure_usb_config1(char* errBuf, size_t errBufSize) {
    CFMutableDictionaryRef match = IOServiceMatching(kIOUSBDeviceClassName);
    if (!match) {
        set_err(errBuf, errBufSize, "无法创建 USB 设备匹配条件。");
        return -1;
    }

    int32_t vid = 0x2E3C;
    int32_t pid = 0xAF03;
    CFNumberRef vidNum = CFNumberCreate(kCFAllocatorDefault, kCFNumberSInt32Type, &vid);
    CFNumberRef pidNum = CFNumberCreate(kCFAllocatorDefault, kCFNumberSInt32Type, &pid);
    if (!vidNum || !pidNum) {
        if (vidNum) CFRelease(vidNum);
        if (pidNum) CFRelease(pidNum);
        CFRelease(match);
        set_err(errBuf, errBufSize, "无法构建 VID/PID 过滤器。");
        return -1;
    }
    CFDictionarySetValue(match, CFSTR("idVendor"), vidNum);
    CFDictionarySetValue(match, CFSTR("idProduct"), pidNum);
    CFRelease(vidNum);
    CFRelease(pidNum);

    io_iterator_t iter = 0;
    kern_return_t kr = IOServiceGetMatchingServices(kIOMainPortDefault, match, &iter);
    if (kr != KERN_SUCCESS) {
        set_err(errBuf, errBufSize, "枚举 USB 设备失败。");
        return -1;
    }

    io_service_t found = 0;
    int count = 0;
    io_service_t svc = 0;
    while ((svc = IOIteratorNext(iter)) != 0) {
        count++;
        if (count == 1) {
            found = svc;
        } else {
            IOObjectRelease(svc);
        }
    }
    IOObjectRelease(iter);

    if (count == 0) {
        set_err(errBuf, errBufSize, "未检测到电流表 (2E3C:AF03)。请先将 RK-X3 或 RK-X3SE 的电脑通信接口连接到 Mac。");
        return -1;
    }
    if (count > 1) {
        IOObjectRelease(found);
        set_err(errBuf, errBufSize, "检测到多台电流表，请只连接一台 RK-X3 或 RK-X3SE 后重试。");
        return -1;
    }

    IOCFPlugInInterface** plugIn = NULL;
    SInt32 score = 0;
    kr = IOCreatePlugInInterfaceForService(found, kIOUSBDeviceUserClientTypeID, kIOCFPlugInInterfaceID, &plugIn, &score);
    IOObjectRelease(found);
    if (kr != KERN_SUCCESS || !plugIn) {
        set_err(errBuf, errBufSize, "无法访问 USB 设备接口，请重新插拔电流表后重试。");
        return -1;
    }

    IOUSBDeviceInterface** dev = NULL;
    HRESULT hr = (*plugIn)->QueryInterface(plugIn, CFUUIDGetUUIDBytes(kIOUSBDeviceInterfaceID), (LPVOID*)&dev);
    (*plugIn)->Release(plugIn);
    if (hr != S_OK || !dev) {
        set_err(errBuf, errBufSize, "无法获取 IOUSBDeviceInterface。");
        return -1;
    }

    UInt8 numConfigs = 0;
    if ((*dev)->GetNumberOfConfigurations(dev, &numConfigs) != kIOReturnSuccess || numConfigs != 1) {
        (*dev)->Release(dev);
        set_err(errBuf, errBufSize, "USB 接口描述符与 RK-X3 或 RK-X3SE 不符，未修改配置。");
        return -1;
    }

    IOUSBConfigurationDescriptorPtr cfgDesc = NULL;
    if ((*dev)->GetConfigurationDescriptorPtr(dev, 0, &cfgDesc) != kIOReturnSuccess ||
        !validate_usb_config_descriptor(cfgDesc)) {
        (*dev)->Release(dev);
        set_err(errBuf, errBufSize, "USB 接口描述符与 RK-X3 或 RK-X3SE 不符，未修改配置。");
        return -1;
    }

    UInt8 curCfg = 0;
    IOReturn ir = (*dev)->GetConfiguration(dev, &curCfg);
    if (ir != kIOReturnSuccess) {
        (*dev)->Release(dev);
        set_err(errBuf, errBufSize, "无法读取电流表当前 USB 配置状态。");
        return -1;
    }

    if (curCfg == 1) {
        (*dev)->Release(dev);
        return 0;
    }
    if (curCfg != 0) {
        (*dev)->Release(dev);
        set_err(errBuf, errBufSize, "当前 USB 配置未知，未修改设备。");
        return -1;
    }

    ir = (*dev)->USBDeviceOpen(dev);
    if (ir == kIOReturnExclusiveAccess) {
        (*dev)->Release(dev);
        set_err(errBuf, errBufSize, "USB 设备正被其他程序占用，请关闭其他读表软件后重试。");
        return -1;
    }
    if (ir != kIOReturnSuccess) {
        (*dev)->Release(dev);
        if (errBuf && errBufSize) {
            snprintf(errBuf, errBufSize, "无法打开 USB 设备进行配置 (0x%08x)。", (unsigned)ir);
        }
        return -1;
    }

    ir = (*dev)->SetConfiguration(dev, 1);
    (*dev)->USBDeviceClose(dev);
    (*dev)->Release(dev);

    if (ir != kIOReturnSuccess) {
        if (errBuf && errBufSize) {
            snprintf(errBuf, errBufSize, "启用 USB 配置 1 失败 (0x%08x)，请重新插拔电流表。", (unsigned)ir);
        }
        return -1;
    }

    return 1;
}
