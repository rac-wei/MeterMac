'use strict';
const $=id=>document.getElementById(id);
const P=Meter, filter={vendorId:P.vendorId,productId:P.productId};
const kind='浏览器 · WebHID';
$('transport').textContent=kind+'　2E3C : AF03';
let mode='off', busy=false, recording=false, session=0, device, outSize, stamp, timeout, heartbeat;
let current, lastRx=0, lost=false, invalid=0, received=0, sending=false;
let rows=new Samples(), source='', run=0, started=0, offset=0, prev, peaks={}, sums={}, mAh=0, Wh=0, gaps=0, ms=200, unsaved=false;
let dirty=true, hover=null;
function status(s,alert=false){$('status').textContent=s;$('status').classList.toggle('alert',alert)}

function buttons(){
  const off=mode==='off';
  featureButtons();tapUI();
  $('state').dataset.mode=source==='offline'?'offline':mode;
  $('state').textContent=({off:source==='offline'?'已导入':resumeHid?'USB 已就绪 · 2/2':usbNext?'待配置 USB':'未连接',wait:'握手中',live:'已连接'})[mode]+(recording?' · 记录中':'');
  $('link').textContent=source==='offline'?'退出回放':off?(busy?'请稍候…':'连接电流表'):'断开连接';
  $('link').disabled=busy||exporting;
  $('period').disabled=recording||busy;syncChoices();
  $('run').textContent=recording?'停止记录':rows.length&&source===mode?'继续记录':'开始记录';
  $('run').className=recording?'stop':'primary';
  $('run').disabled=busy||(exporting&&!recording)||mode!=='live';
  $('export').disabled=exporting||(!rows.length&&!frames.length);
  $('clear').disabled=busy||exporting||recording||(!rows.length&&!frames.length&&!rows.detected.length);
  $('clear').title=recording?'请先停止记录':listening?'清空已有数据，保留连接和实时监听':'清空已有数据';
  dirty=true;
}
function reset(){
  const keepLive=mode==='live'&&listening;
  resetFeatures(keepLive);rows=new Samples();showDetection();source=keepLive?'live':'';hover=prev=null;peaks={};sums={};mAh=Wh=gaps=offset=run=0;unsaved=false;buttons();
}
function asHex(b){return Array.from(b,a=>a.toString(16).padStart(2,'0')).join(' ')}
function sizes(collections){
  let list=[];
  for(const c of collections||[]){
    for(const r of c.outputReports||[])if(r.reportId===0){
      const bits=(r.items||[]).reduce((n,i)=>n+i.reportSize*i.reportCount,0);
      if(bits>0)list.push(Math.ceil(bits/8));
    }
    list.push(...sizes(c.children));
  }
  return list;
}
async function send(b){
  if(b.length>outSize)throw Error('HID 输出报告长度不足');
  const buf=new Uint8Array(outSize);buf.set(b);
  return device.sendReport(0,buf);
}
// RK-X3 或 RK-X3SE: WebUSB sets configuration 1 only when missing. All application I/O is HID.
let stage='未连接',resumeHid=false,usbNext=false;
const target=d=>d?.vendorId===P.vendorId&&d?.productId===P.productId;
const usable=d=>target(d)&&sizes(d.collections).includes(64);
function issue(){
  if(window.isSecureContext===false)return '请将 HTML 下载到电脑，再用桌面 Chrome 单独打开。';
  if(window.top&&window.top!==window)return '请在桌面 Chrome 的独立标签页中打开下载的 HTML。';
  if(typeof navigator.hid?.requestDevice!=='function')return '当前浏览器没有 WebHID，请用桌面 Chrome 打开。';
  return '';
}
function errorTip(e,where){
  if(e.name==='NotFoundError'&&where.startsWith('选择'))return '没有选中电流表。请重新连接并选择 RK-X3 或 RK-X3SE。';
  if(e.name==='SecurityError'||e.name==='NotAllowedError')return '浏览器拒绝访问。请在桌面 Chrome 中打开并允许连接 RK-X3 或 RK-X3SE。';
  if(where==='打开 HID'&&e.name!=='Error')return '电流表已识别，但无法打开。请退出其他读表程序和已连接的标签页后重试。';
  return '';
}
function matchesLayout(d){
  if(!target(d)||d.configurations?.length!==1)return false;
  const cfg=d.configurations[0],i=cfg.interfaces?.[0],a=i?.alternates?.[0];
  if(cfg.configurationValue!==1||cfg.interfaces?.length!==1||i.interfaceNumber!==0||
     i.alternates?.length!==1||a.alternateSetting!==0||a.interfaceClass!==3||
     a.interfaceSubclass!==0||a.interfaceProtocol!==0||a.endpoints?.length!==2)return false;
  return [1,4].some(number=>['in','out'].every(direction=>a.endpoints.some(ep=>
    ep.endpointNumber===number&&ep.direction===direction&&ep.type==='interrupt'&&ep.packetSize===64)));
}
function progress(step,msg){
  stage=step;status(msg);
  $('state').textContent=step;
}
async function granted(api){
  if(typeof api?.getDevices!=='function')return [];
  try{return (await api.getDevices()).filter(target)}
  catch(e){return []}
}
function unique(list){
  if(list.length>1)throw Error('检测到多台已授权的电流表，请只连接一台 RK-X3 或 RK-X3SE 后重试。');
  return list[0];
}
async function configureUSB(usb){
  if(!matchesLayout(usb))throw Error('USB 接口与 RK-X3 或 RK-X3SE 不符，未修改配置。');
  if(usb.configuration?.configurationValue===1){return false}
  if(usb.configuration!==null)throw Error('当前 USB 配置未知，未修改设备。');
  if(usb.opened)throw Error('USB 接口已打开，请关闭其他连接后重试。');
  progress('配置 USB','正在启用 RK-X3 或 RK-X3SE 的 USB 配置 1…');
  await usb.open();
  try{
    if(!matchesLayout(usb))throw Error('USB 接口已变化，请重新连接。');
    if(usb.configuration===null)await usb.selectConfiguration(1);
    if(usb.configuration?.configurationValue!==1)throw Error('USB 配置 1 未生效，请重新连接。');

  }finally{
    await usb.close();
  }
  return true;
}
function needGesture(){
  resumeHid=true;
  return null;
}
function noHid(afterUSB){
  // A cancelled HID chooser cannot distinguish an empty list from user cancellation.
  // Offer USB setup on the next explicit click, never open another prompt on cancel.
  usbNext=!afterUSB&&typeof navigator.usb?.requestDevice==='function';
  if(!usbNext)throw Error('未选择 HID 设备。请再点「连接电流表」并选择 RK-X3 或 RK-X3SE。');
  return null;
}
async function chooseHid(afterUSB){
  if(afterUSB&&navigator.userActivation?.isActive===false)return needGesture();
  progress('选择 HID','请在 HID 授权窗口选择 RK-X3 或 RK-X3SE。');
  let chosen;
  try{chosen=await navigator.hid.requestDevice({filters:[filter]})}
  catch(e){
    if(e.name==='NotFoundError')return noHid(afterUSB);
    if(afterUSB&&(e.name==='SecurityError'||e.name==='NotAllowedError'))return needGesture();
    throw e;
  }
  if(!chosen.length)return noHid(afterUSB);
  const d=unique(chosen.filter(usable));
  if(!d)throw Error('所选设备没有匹配的 RK-X3 或 RK-X3SE 接口，未发送数据。');
  return d;
}
async function prepareMeter(route){
  const blocked=issue();if(blocked)throw Error(blocked);
  // Prefer an existing HID grant, including one published after the previous click.
  const direct=resumeHid,setup=usbNext;
  resumeHid=usbNext=false;
  const ready=unique((await granted(navigator.hid)).filter(usable));
  if(ready){return ready}
  if(route==='granted')return needGesture();
  if(direct||typeof navigator.usb?.requestDevice!=='function')return chooseHid(false);
  let usb=unique(await granted(navigator.usb));
  // For new pages and devices, request HID first unless initialization is needed.
  if(!usb&&!setup)return chooseHid(false);
  if(!usb){
    progress('选择 USB','步骤 1/2 · 请在 USB 窗口选择 RK-X3 或 RK-X3SE，配置完成后授权 HID。');
    usb=await navigator.usb.requestDevice({filters:[filter]});
  }
  stage='准备 USB';
  const changed=await configureUSB(usb);
  progress('等待 HID','USB 配置 1 已就绪，正在等待 HID 接口…');
  // Re-enumeration is asynchronous. Only re-read existing grants, never loop pickers.
  for(const delay of (changed?[0,60,120,200,300,400,500]:[0])){
    if(delay)await new Promise(resolve=>setTimeout(resolve,delay));
    const d=unique((await granted(navigator.hid)).filter(usable));
    if(d){return d}
  }
  return chooseHid(true);
}
if(issue())status(issue(),true);

async function openMeter(route='auto'){
  if(busy||mode!=='off'||source==='offline')return;
  stage='选择设备';
  busy=true;buttons();status('正在查找 2E3C:AF03…');
  const id=++session;
  received=invalid=0;

  try{
    {
      const selected=await prepareMeter(route);
      if(id!==session)return;
      if(!selected&&usbNext){
        busy=false;buttons();
        status('未选择 HID 设备。若列表为空，再点「连接电流表」配置 USB，选择 RK-X3 或 RK-X3SE。');

        return;
      }
      if(!selected&&resumeHid){
        busy=false;buttons();
        status('USB 已就绪 · 步骤 2/2，请再点「连接电流表」，在 HID 窗口选择 RK-X3 或 RK-X3SE。');

        return;
      }
      device=await backgroundHid(selected,id);
      $('transport').textContent=kind+' · '+(device.background?'独立读取':'兼容读取')+'　2E3C : AF03';

      outSize=64;
      progress('打开 HID','正在打开电流表…');
      if(!device.opened)await device.open();
      if(id!==session){if(device?.opened)await device.close();return}
      device.oninputreport=e=>{
        if(id!==session)return;
        const buffer=new Uint8Array(e.data.buffer,e.data.byteOffset,e.data.byteLength);
        const now=performance.now();
        const time=Number.isFinite(e.timeStamp)&&e.timeStamp>0&&e.timeStamp<=now+1?Math.min(now,e.timeStamp):now;
        const utc=e.utc??(Date.now()-Math.round(now-time));
        if(tapping&&time>=origin)observeReport(e.reportId,buffer,time);
        if(e.reportId!==0){return}
        input(buffer,time,utc);
      };
    }
    if(id!==session)return;
    if(!Number.isInteger(outSize)||outSize<12||outSize>1024)throw Error('不支持的 HID 报告大小 '+outSize);

    mode='wait';received=invalid=0;buttons();status('正在校验设备响应…');
    stage='握手';
    const hello=P.hello();stamp=hello.stamp;
    timeout=setTimeout(()=>{if(id===session)closeMeter('握手超时，请关闭其他上位机，重新插拔后再试')},3000);
    await send(hello.data);
  }catch(e){if(id===session){
    const tip=errorTip(e,stage);
    const message=stage+' · '+(e.name||'Error')+' · '+(tip||String(e.message||e));
    await closeMeter(message)
  }}
}
async function input(b,rx=performance.now(),utc=Date.now()){
  const id=session;
  if(mode==='live'&&[3,16,17,18,32,48].includes(b[2])&&!P.valid(b)){
    badCRC++;if(b[2]===18)receiveLevels(b);return;
  }
  if(mode==='live'&&b[2]===3){
    if(b[1]===11&&asHex(b.slice(3,9))==='61 63 63 65 70 74'){
      accepted=true;trackEvent('accept',protocolKind);tapUI();
    }
    return;
  }
  if(mode==="live"&&b[2]===18){receiveLevels(b);return}
  if(mode==='live'&&(b[2]===16||b[2]===17)){
    scanInput(b);
    return;
  }
  if(b[2]===48){if(listening&&mode==='live')acceptProtocol(b,rx,utc);return}
  if(mode==='wait'&&stamp&&b[2]===0){
    const challenge=stamp;stamp=null;
    try{

      if(b[1]!==26||!P.valid(b))throw Error('握手外层长度或校验异常');
      const ready=P.claim(b,challenge);
      await send(ready);
      if(id!==session)return;
      recentSource={};rows.scan=undefined;rows.detected=[];showDetection();revision=P.identify(b[20],b[21]);

      resetRates();clearTimeout(timeout);showInfo(b);mode='live';busy=false;lastRx=performance.now();lost=false;
      stage='已连接';
      status('握手通过，等待测量数据。');buttons();
      if(!device.background)heartbeat=setInterval(async()=>{
        if(sending||id!==session)return;
        sending=true;
        try{await send(P.heartbeat())}
        catch(e){if(id===session)closeMeter('心跳失败 · '+e)}
        finally{sending=false}
      },1000);
      await selectMode('AUTO','connect');
    }catch(e){if(id===session)closeMeter(String(e.message||e))}
    return;
  }
  if(mode!=='live')return;
  if(b[2]!==32)return;
  const x=P.sample(b,revision.software);
  if(!x){invalid++;return}
  if(mode==='live'&&(!received||lost))status(recording?'正在记录实测数据。':'正在预览实测数据，点击「开始记录」保存采样点。');
  if(revision.software===202)P.stabilize(x,current,rx);
  const rt=x.report?P.realtime(P.displayReport(x)):null;
  if(rt?.key&&contract.active&&rt.key!==contract.active.key){
    contract.reset();resetSearch();capabilities=[];pdState.pending=null;pdState.summary='表端协议已切换';protoDirty=true;
  }
  if(received&&rx-lastRx>250){
    const gap=Math.round(rx-lastRx)+' ms · '+(listening?protocolKind:'关闭');
    trackEvent('measurement-gap',gap);
  }
  if(revision.software===202&&current?.report&&x.report&&P.displayReport(x).slice(0,2)!==P.displayReport(current).slice(0,2)&&rt?.key!=='PD'){
    capabilities=[];pdState.pending=null;
  }
  received++;lost=false;lastRx=Math.max(lastRx,rx);current=x;dirty=true;
  if(mode==='live'){arrival(lastRx);}
  const previouslyLow=contract.low;
  contract.power(x.V);
  if(contract.low&&!previouslyLow&&listening){capabilities=[];pdState.pending=null;clearIdentity();pdState.summary='等待接入负载';protoDirty=true}
  watchPower(x.V,lastRx,revision.software===202&&x.report?.length===18?rt?.key:'');
  if(!recording)return;
  if(rx<started||rx>stopAt||ms&&lastRx<nextPoint)return;
  if(ms)nextPoint+=ms*(1+Math.floor((lastRx-nextPoint)/ms));
  if(rows.length>=maxRows())sealPart(rx);
  const t=offset+Math.round(lastRx-started);
  const item={V:x.V,A:x.A,W:x.W,cc1:x.cc1,cc2:x.cc2,dp:x.dp,dm:x.dm,tempRaw:x.tempRaw,phonePower:x.phonePower,report:x.report,t,run,ms,utc,gap:false,mAh:0,Wh:0};
  if(prev){
    const sum=P.integrate(prev,item,ms);
    if(sum){mAh+=sum.mAh;Wh+=sum.Wh}
    else if(item.t!==prev.t){gaps++;item.gap=true;noteGap(prev,item);}
  }
  if(!prev&&rows.length)noteGap(rows.at(-1),item);
  accumulateReadings(x);
  item.mAh=mAh;item.Wh=Wh;
  prev=item;rows.push(item);unsaved=true;
  if(!(rows.length&15))indexBlock(rows.length-16);
  if(rows.length===1)buttons();
  checkStop(item);
}
const meterRemoved=()=>{if(mode==='live'||mode==='wait')closeMeter('电流表已拔出，已有记录可导出')};
// If an already authorized interface appears late, finish the pending USB step.
navigator.hid?.addEventListener('connect',e=>{
  if(resumeHid&&!busy&&mode==='off'&&source!=='offline'&&usable(e.device)){
    const id=session;
    granted(navigator.hid).then(list=>{
      if(id===session&&resumeHid&&!busy&&list.filter(usable).length===1&&list.includes(e.device))
        openMeter('granted');
    });
  }
});
navigator.hid?.addEventListener('disconnect',e=>{
  if(e.device===device&&!device?.background)meterRemoved()
});
navigator.usb?.addEventListener?.('disconnect',e=>{if(target(e.device)&&(resumeHid||usbNext)){resumeHid=usbNext=false;buttons();status('电流表已断开，请重新连接。')}});
let stopAt=Infinity;
async function pauseRecording(){
  if(!device?.background)return stop();
  stopAt=performance.now();busy=true;buttons();
  const id=session;
  try{await device.flush()}catch(e){}
  if(id===session){busy=false;if(recording)stop();else buttons()}
}
function stop(){
  recording=false;prev=null;offset=rows.length?rows.at(-1).t:0;
  buttons();status('已停止记录，读数继续更新。关闭前请导出 CSV。');
}
async function closeMeter(reason=''){
  finishTap('设备已断开');cancelLevels();$('detection').hidden=true;
  const was=mode;
  ++session;clearTimeout(timeout);clearInterval(heartbeat);
  stamp=null;if(recording)stop();
  const wasListening=listening;endMonitor();
  mode='off';busy=true;current=null;

  showInfo();buttons();
  if(wasListening&&was==='live'&&!reason){try{await send(P.monitor(protocolKind,false,revision))}catch(e){}}
  try{if(was==='live'&&!reason)await send(P.goodbye())}catch(e){}
  try{
    if(device){device.oninputreport=null;if(device.opened)await device.close()}
  }catch(e){}
  if(source==='offline'&&rows.length)current=rows.at(-1);
  device=null;busy=false;buttons();
  status(reason||(rows.length?'已断开。记录仍在内存中，请导出 CSV。':'已断开，可以重新连接。'),!!reason);
}
async function start(){
  if((rows.length||frames.length)&&mode!==source){
    status('已有另一种来源的记录。请先导出并清空，避免离线数据与实测混合。',true);return;
  }
  if(!settingsOK())return;below=null;
  const id=session;
  ms=parseInt($('period').value,10);
  busy=true;buttons();
  try{
    if(ms)P.start(ms); // Validate selection, no 0x02 command on these images.
    if(id!==session)return;
    source=mode;stopAt=Infinity;started=performance.now();nextPoint=started;prev=null;run++;recording=true;

    status((ms?'电脑端记录间隔 '+ms+' ms':'正在记录全部实收帧')+'。停止后请导出 CSV。');
  }catch(e){if(id===session)status('采样命令失败 · '+e,true)}
  finally{if(id===session){busy=false;buttons()}}
}
$('link').onclick=()=>source==='offline'?$('clear').onclick():mode==='off'?openMeter():closeMeter();
$('run').onclick=()=>recording?pauseRecording():start();
$('clear').onclick=()=>{
  if($('clear').disabled)return;
  const note=listening?'连接和协议监听将继续。':'';
  if(source!=='offline'&&!window.confirm('清空已有测量和协议记录？未导出的记录将丢失。'+note))return;
  reset();status(listening?'记录已清空，协议监听继续。可开始新记录。':'记录已清空。');
};
async function save(name,body,binary=false){

  const a=document.createElement('a');
  a.href=URL.createObjectURL(body instanceof Blob?body:new Blob([binary?Records.mask(new TextEncoder().encode(body)):body],{type:binary?'application/octet-stream':'text/plain;charset=utf-8'}));
  a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),5000);return true;
}

window.addEventListener('beforeunload',e=>{if(unsaved||pendingFrames||tapping||capture?.reports.length||sealed.size){e.preventDefault();e.returnValue=''}});
window.addEventListener('pagehide',()=>{if(mode==='live')closeMeter()});
function clock(t){
  const sec=Math.floor(t/1000);
  return [Math.floor(sec/3600),Math.floor(sec/60)%60,sec%60].map(i=>String(i).padStart(2,'0')).join(':');
}
const canvas=$('plot');
function lowerBound(t){
  let a=0,b=rows.length;
  while(a<b){const m=(a+b)>>>1;if(rows.t(m)<t)a=m+1;else b=m}
  return a;
}
