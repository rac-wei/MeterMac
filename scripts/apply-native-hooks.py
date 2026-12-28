#!/usr/bin/env python3
"""
Apply native desktop app hooks (matching original MeterMac.app) to a vanilla
browser MeterMac-*.html file. Produces the clean unhardened native HTML used
directly by macOS MeterMac.app and as the input to Windows Level 1+2 hardening.
"""
import sys
from pathlib import Path

HOOKS = [
    (
        "backgroundHid native skip",
        "if(typeof Worker!=='function'||selected.opened||!Number.isFinite(performance.timeOrigin))return selected;",
        "if(selected.native||typeof Worker!=='function'||selected.opened||!Number.isFinite(performance.timeOrigin))return selected;",
    ),
    (
        "transport label",
        "const kind='浏览器 · WebHID';",
        "const kind=window.__meterMacNative?(window.__meterMacNative.transportLabel||'macOS 原生 · IOKit HID'):'浏览器 · WebHID';",
    ),
    (
        "clean error message",
        "const message=stage+' · '+(e.name||'Error')+' · '+(tip||String(e.message||e));",
        "const message=window.__meterMacNative&&e.name==='Error'?(stage+' · '+(tip||String(e.message||e))):(stage+' · '+(e.name||'Error')+' · '+(tip||String(e.message||e)));",
    ),
    (
        "stop recording notify",
        "recording=false;prev=null;offset=rows.length?rows.at(-1).t:0;",
        "recording=false;window.__meterMacNative?.setRecording(false);prev=null;offset=rows.length?rows.at(-1).t:0;",
    ),
    (
        "start recording notify",
        "source=mode;stopAt=Infinity;started=performance.now();nextPoint=started;prev=null;run++;recording=true;",
        "source=mode;stopAt=Infinity;started=performance.now();nextPoint=started;prev=null;run++;recording=true;window.__meterMacNative?.setRecording(true);",
    ),
    (
        "native streaming save",
        "async function save(name,body,binary=false){\n\n  const a=document.createElement('a');",
        "async function save(name,body,binary=false){\n  if(typeof window.__meterMacSave==='function'){\n    return await window.__meterMacSave(name,body,binary,Records.mask);\n  }\n  const a=document.createElement('a');",
    ),
    (
        "saved status text",
        "status('已请求下载 '+count+",
        "status((window.__meterMacNative?'已保存 ':'已请求下载 ')+count+",
    ),
    (
        "exit native quit",
        "if(mode!=='off')await closeMeter();\n  status('连接已关闭。确认已导出后，可关闭此标签页。');",
        "if(mode!=='off')await closeMeter();\n  if(window.__meterMacNative){window.__meterMacNative.requestQuit();return}\n  status('连接已关闭。确认已导出后，可关闭此标签页。');",
    ),
]

APP_BRIDGE_TAIL = """

window.__meterMacNativeDisconnect = reason => {
  if (mode === 'live' || mode === 'wait') closeMeter(reason || '电流表已拔出，已有记录可导出');
};
window.__meterMacApp = {
  status: () => ({
    mode,
    recording: !!recording,
    unsaved: !!(unsaved || pendingFrames || tapping || capture?.reports.length || sealed.size)
  }),
  shutdown: async () => {
    if (mode !== 'off') await closeMeter();
  },
  openNativeFiles: async (items) => {
    if (!Array.isArray(items) || !items.length || busy) return;
    if (mode !== 'off' || rows.length || frames.length) {
      status('请先断开设备并清空当前记录后再打开新文件。', true);
      return;
    }
    busy = true; buttons(); status('正在读取文件…');
    try {
      const files = items.map(it => {
        const bin = atob(it.data);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return new File([bytes], it.name);
      });
      if (files.length > 2 || (files.length === 2 && files.some(f => !/[.]csv$/i.test(f.name))))
        throw Error('一次可选一个记录文件，或同一次测量的明细 CSV 和协议 CSV');
      const docs = [];
      for (const file of files) docs.push(await Records.readLocal(file, p => status('正在载入 ' + file.name + ' · ' + p + '%')));
      openRecord(docs.length === 1 ? docs[0] : Records.combine(...docs));
    } catch (err) {
      status('导入失败 · ' + err.message, true);
    } finally {
      busy = false; buttons();
    }
  }
};

})();</script>
</html>"""


def main():
    if len(sys.argv) != 3:
        print("Usage: apply_native_hooks.py <input-browser.html> <output-native.html>")
        sys.exit(1)

    src_path = Path(sys.argv[1])
    dst_path = Path(sys.argv[2])
    text = src_path.read_text(encoding="utf-8")

    for label, old, new in HOOKS:
        if old not in text:
            raise RuntimeError(f"Hook failed ({label}): pattern not found in {src_path}")
        text = text.replace(old, new, 1)

    tail_marker = "\n})();</script>\n</html>"
    if not text.rstrip().endswith(tail_marker.strip()):
        # Match flexibly with optional trailing newline
        idx = text.rfind("})();</script>")
        if idx < 0:
            raise RuntimeError("Missing closing })();</script> in HTML")
        text = text[:idx] + APP_BRIDGE_TAIL.lstrip("\n") + "\n"
    else:
        idx = text.rfind("})();</script>")
        text = text[:idx] + APP_BRIDGE_TAIL.lstrip("\n") + "\n"

    dst_path.parent.mkdir(parents=True, exist_ok=True)
    dst_path.write_text(text, encoding="utf-8")
    print(f"Applied all {len(HOOKS)} native hooks + __meterMacApp -> {dst_path} ({dst_path.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
