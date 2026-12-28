'use strict';
let below=null,frames=[],protocolKind='',listening=false,pendingFrames=false,protoStart=0,protoPage=0,
    protoDirty=false,selected=-1,capabilities=[],sub=false,measure=false,markers=[],offlineDemo=false,epoch=0;
const maxRows=()=>Math.floor(Math.min(200,Math.max(1,Number($('depth').value)||100))*5120);
const choices={
  period:{rateAll:'0',rate1:'1000',rate5:'200',rate10:'100',rate50:'20',rate100:'10'},
  basis:{byW:'W',byA:'A'}
};
function syncChoices(){
  for(const [key,options] of Object.entries(choices))for(const [id,val] of Object.entries(options)){
    $(id).disabled=!!$(key).disabled;
    $(id).setAttribute('aria-pressed',String($(key).value===val));
  }
}
for(const [key,options] of Object.entries(choices))for(const [id,val] of Object.entries(options)){
  $(id).onclick=()=>{
    if($(key).disabled||$(key).value===val)return;
    $(key).value=val;$(key).onchange();syncChoices();
  };
}
function estimate(){
  const seconds=maxRows()*parseInt($('period').value,10)/1000;
  $('estimate').textContent=!seconds?'按实收速率 · '+maxRows()+' 点':'约 '+(seconds>=3600?(seconds/3600).toFixed(1)+' 小时':Math.round(seconds/60)+' 分钟');
  $('unit').textContent=$('basis').value==='A'?'A':'W';below=null;
}
function settingsOK(){
  for(const k of ['depth','threshold','hold'])if($(k).value===''||!$(k).checkValidity()){
    status('请检查缓存深度、触发阈值和持续时间。',true);return false;
  }
  return true;
}
function checkStop(x){
  let why='';
  if($('auto').checked&&settingsOK()){
    if(x.gap||x[$('basis').value]>=Number($('threshold').value))below=null;
    else{
      if(below===null)below=x.t;
      if(x.t-below>=1000*Number($('hold').value))why='已满足持续低于阈值的条件';
    }
  }
  if(why){stop();status(why+'，已停止记录。请导出数据。');}
}
for(const k of ['depth','period','hold','threshold','auto','basis','system'])$(k).onchange=()=>{estimate();dirty=true};
function showInfo(b){
  $('deviceFamily').textContent=b?revision.model:'X3 / X3 SE';
  $('info').textContent=b?'SN　'+asHex(b.slice(16,20)).replace(/ /g,'').toUpperCase()+'\nHW '+(b[20]/10).toFixed(1)+' · FW '+(b[21]/100).toFixed(2)+'\n已连接　1':
    'SN　—\n版本　—\n已连接　0';
}
// Source broadcasts are frozen at the completion report. Never search old files or other scans.
let recentSource={},levelRequest=null;
function rememberSource(raw,d){
  if(mode!=='live'||source==='offline')return;
  const part=Analyzer.scanFrame(raw,d);
  if(!part)return;
  const at=performance.now(),bytes=Array.from(raw);
  if(part.part===-1)recentSource={spr:{at,bytes}};
  else if(part.part===0){recentSource.lo={at,bytes};delete recentSource.hi}
  else if(recentSource.lo&&at-recentSource.lo.at<=1500)recentSource.hi={at,bytes};
}
function scanInput(b){
  const complete=b[2]===17&&b[3]===14;
  if(!P.collect(rows.detected,b))return;
  if(b[2]===16)recentSource={};
  if(complete){
    const caps=Object.values(recentSource).filter(x=>performance.now()-x.at<=45000).map(x=>x.bytes);
    rows.scan={caps:Analyzer.scanMatch(P.summaryOf(rows.detected),caps)?caps:[]};
    recentSource={};
  }else rows.scan=undefined;
  showDetection();buttons();
}
function endQuery(){
  if(levelRequest)for(const t of levelRequest.timers)clearTimeout(t);
  levelRequest=null;
}
function cancelLevels(){
  endQuery();
  $('levelNote').textContent='';
  $('levelRetry').hidden=true;
  $('levelBody').hidden=true;
  $('levelToggle').textContent='档位详情';
  $('levelToggle').setAttribute('aria-expanded','false');
}
function levelMessage(text,retry=false){
  $('levelNote').textContent=text;
  $('levelRetry').hidden=!retry;
}
function receiveLevels(b){
  const req=levelRequest;
  if(!req||req.id!==session||req.summary!==P.summaryOf(rows.detected))return;
  if(b[0]!==85)return;
  rows.scan={...rows.scan,reply:Array.from(b.slice(0,Math.min(64,b[1],b.length)))};
  if(!P.valid(b)){req.error='详情响应长度或校验异常';return}
  if(!P.collect(rows.detected,b)){req.error='收到 '+b[1]+' 字节详情，与检测汇总不匹配';return}
  endQuery();renderLevels();
}
function requestLevels(){
  const summary=P.summaryOf(rows.detected);
  if(!summary||levelRequest||mode!=='live'||source==='offline'||!P.x3(revision)||revision.software!==202)return;
  const req=levelRequest={id:session,summary,timers:[],attempts:0};
  rows.scan={caps:rows.scan?.caps||[]};
  async function attempt(){
    if(levelRequest!==req||req.id!==session||req.summary!==P.summaryOf(rows.detected)||req.writing)return;
    req.writing=true;
    req.attempts++;
    rows.scan={...rows.scan,attempts:req.attempts};
    levelMessage('正在读取表端 PD 详情 · '+req.attempts+'/3');
    try{await send(P.queryPD())}catch(e){req.error='详情查询发送失败'}
    finally{req.writing=false}
  }
  for(const ms of [367,1189])req.timers.push(setTimeout(attempt,ms));
  req.timers.push(setTimeout(()=>{
    if(levelRequest!==req)return;
    endQuery();
    levelMessage((req.error||'未收到表端 PD 详情响应')+'。可在检测结果页重新读取，或从文件菜单导出记录。',true);
  },3000));
  return attempt();
}
function renderLevels(){
  const summary=P.summaryOf(rows.detected);
  if(!summary)return;
  const verified=P.pdLevels(summary,rows.detected.find(b=>b[2]===18));
  const broadcast=verified?null:Analyzer.scanMatch(summary,rows.scan?.caps);
  const pd=verified||broadcast||[];
  const [fix,pps,pos,priv,epr,avs]=P.pdCounts(summary);
  const expected=fix+pps+Number(!!pos)+priv+epr+avs;
  const missing=[];
  if(!verified&&expected<=13){
    const names=Array(fix).fill('FIX').concat(Array(pps).fill('PPS'));
    if(pos)names.splice(pos,0,'SPR AVS');
    names.push(...Array(priv).fill('私有 PPS'),...Array(epr).fill('EPR'),...Array(avs).fill('AVS'));
    for(const key of names.slice(pd.length))missing.push({key,v:'—',a:'未收到'});
  }
  const extra=P.extraLevels(rows.detected);
  const wantsPD=summary.slice(15,21).some(Boolean);
  const body=$('levelRows'),other=$('otherRows');
  body.textContent=other.textContent='';
  function cell(parent,text,tag='span'){
    const node=document.createElement(tag);node.textContent=text;parent.appendChild(node);return node;
  }
  $('pdLevels').hidden=!pd.length&&!missing.length;
  $('otherLevels').hidden=!extra.length;
  if(pd.length||missing.length){
    $('levelCount').textContent=verified?pd.length+' 档 · 表端详情':pd.length+'/'+expected+' 档'+(broadcast?' · 匹配的供电广播':' · 仅汇总');
    pd.concat(missing).forEach(({key,v,a},i)=>{
      const row=cell(body,'','tr');
      for(const s of [String(i+1),key==='EPR'?'EPR FIX':key==='AVS'?'EPR AVS':key,v,a])cell(row,s,'td');
    });
  }
  for(const item of extra){
    const row=cell(other,'','div');
    cell(row,item.key,'strong');cell(row,item.info);
  }
  if(verified||!wantsPD){
    levelMessage(!verified&&!extra.length?'本次检测未返回可展开的档位。':'');
  }else if(mode!=='live'||source==='offline')levelMessage(broadcast?'记录中已保存匹配的供电广播。':'记录中没有可用的逐档响应。');
  else if(!P.x3(revision)||revision.software!==202)levelMessage('此固件的 PD 详情查询尚未核实，仅显示已上报的能力。');
  else if(!levelRequest)requestLevels();
}
$('levelToggle').onclick=()=>{
  if($('detection').hidden||!P.summaryOf(rows.detected))return;
  const open=$('levelBody').hidden;
  $('levelBody').hidden=!open;
  $('levelToggle').textContent=open?'收起详情':'档位详情';
  $('levelToggle').setAttribute('aria-expanded',String(open));
  if(open)renderLevels();else endQuery();
};
$('levelRetry').onclick=requestLevels;

function showDetection(){
  cancelLevels();
  const summary=P.summaryOf(rows.detected);
  $('levelToggle').hidden=!summary;
  const el=$('detection');
  el.hidden=!summary;
  const list=$('detectionText');
  list.textContent='';
  const descriptions=[];
  function add(icon,label){
    const row=document.createElement('div');
    if(iconSources[icon]){
      const img=document.createElement('img');
      img.src=iconSources[icon];img.alt='';row.appendChild(img);
    }
    const text=document.createElement('span');
    text.textContent=label;row.appendChild(text);list.appendChild(row);
  }
  for(const bytes of rows.detected){
    if(bytes[2]!==17)continue;
    const d=P.detection(Uint8Array.from(bytes)),text=d.name+(d.info?'　'+d.info:'');
    descriptions.push(text);
    if(d.groups?.length)for(const {icon,label} of d.groups)add(icon,label);
    else add(d.icon,text);
  }
  list.title=descriptions.join('\n');
}
function featureButtons(){
  const empty=!rows.length&&!frames.length&&!rows.detected.length;
  $('load').disabled=exporting||busy||recording||listening||mode!=='off'||!empty;
  $('load').title=$('load').disabled?'请先断开设备并清空当前记录':'支持 RDB、RPD、RUD、MMX、CSV 和 X3 / X3 SE JSON';
  $('depth').disabled=recording;
  routeText();
  $('dataTab').className=analysisOpen?'':'active';$('analysisTab').className=analysisOpen?'active':'';
  $('export').textContent=frames.length&&(analysisOpen||!rows.length)?'导出协议 CSV':'导出 CSV';
  $('archive').disabled=empty||exporting;$('windowCSV').disabled=$('standard').disabled=$('extra').disabled=!rows.length||exporting;
  $('protoSave').disabled=!frames.length||exporting;
  $('analyzer').hidden=!analysisOpen;
  $('pdPanel').hidden=protocolKind!=='PD';
  $('emPanel').hidden=$('pdPanel').hidden||!$('emValue').textContent;
  $('ppsPanel').hidden=$('pdPanel').hidden||!(pdState.pps||pdState.statuses);
  $('analysisTitle').textContent='协议分析';
  showContract();
}
function clearIdentity(){
  $('emPanel').hidden=true;$('emValue').textContent='';
}
// Track ordered SOP exchanges only. GoodCRC and SOP-prime do not advance negotiations.
let listenerRun=0,pdState={},missingMs=0,firstGap=null;
function newPD(keepLive=false){
  // A history clear must not interrupt a contract or discard the live PDO table.
  const pending=keepLive?pdState.pending:null;
  if(!keepLive){contract.reset();capabilities=[];clearIdentity()}
  pdState={good:0,bad:0,pending,complete:0,pps:0,statuses:0,limited:0,vMin:Infinity,vMax:-Infinity,lastStatus:'',summary:keepLive?'已清空历史，等待新报文':'等待供电能力与请求报文'};
}
function observePD(d,packet){
  const s=pdState;
  if(!d.crcOK){
    s.bad++;s.pending=null;capabilities=[];s.summary='存在校验或长度异常，等待下一次协商';return;
  }
  s.good++;
  if(!d.sop)return;
  if(d.ppsStatus&&d.src){
    s.statuses++;if(d.ppsStatus.limited)s.limited++;
    s.lastStatus=packet.time+' · '+d.note;
  }
  if(d.name==='Source_Capabilities'&&d.src){
    capabilities=d.objects;s.pending=null;s.summary='已收到 '+d.objects.length+' 个供电档位，等待请求';
  }else if((d.name==='Request'||d.name==='EPR_Request')&&!d.src){
    s.pending=d.request?{label:d.note,request:d.request,accepted:false}:null;
    s.summary=d.note+(d.request?' · 等待 Accept':'');
  }else if(d.name==='Accept'&&d.src&&s.pending){
    s.pending.accepted=true;s.summary=s.pending.label+' · 已接受，等待 PS_RDY';
  }else if(d.name==='PS_RDY'&&d.src&&s.pending?.accepted){
    s.complete++;
    const rq=s.pending.request;
    if(rq.type==='PPS'){s.pps++;s.vMin=Math.min(s.vMin,rq.volts);s.vMax=Math.max(s.vMax,rq.volts)}
    s.summary=s.pending.label+' · Request → Accept → PS_RDY'+(Number.isFinite(packet.V)?' · 就绪时 '+packet.V.toFixed(3)+' V':'');
    s.pending=null;
  }else if(['Soft_Reset','Reject','Wait','Not_Supported','PR_Swap','DR_Swap','VCONN_Swap'].includes(d.name)){
    if(d.name==='Soft_Reset')capabilities=[];
    s.summary=d.name+' · 等待新请求';s.pending=null;
  }
}
let breaks=0,pauseMs=0;
function noteGap(a,b){
  if(a&&a.run!==b.run){
    breaks++;
    if(a.utc!=null&&b.utc!=null)pauseMs+=Math.max(0,b.utc-a.utc-(b.t-a.t));
  }
  if(!a||!b.gap||a.run!==b.run)return;
  missingMs+=b.t-a.t;
  if(!firstGap)firstGap=Records.time(a.t)+' 至 '+Records.time(b.t);
}
function resetFeatures(keepLive){
  recentSource={};
  historyMarks.length=0;newPD(keepLive);
  if(keepLive){protoStart=performance.now();listenerRun=1}
  else{protocolKind='';listenerRun=0;analysisOpen=false}
  breaks=pauseMs=0;blockCache.clear();missingMs=0;firstGap=null;
  frames=[];pendingFrames=false;protoDirty=true;offlineDemo=false;
  $('packets').textContent='';$('statdata').textContent='';
  epoch++;below=null;markers=[];selected=-1;protoPage=0;
  $('focusPacket').hidden=true;$('detail').textContent='选择一条消息查看原始字节。';$('query').value='';
  $('chartTitle').value=defaultTitle;$('auxTitle').value='';$('range').value='120';
  if(mode==='off'){current=null;showInfo()}
  packets();

}
let analysisOpen=false,exporting=false;
$('dataTab').onclick=()=>{analysisOpen=false;buttons()};
$('analysisTab').onclick=()=>{analysisOpen=true;protoDirty=true;buttons()};
function endMonitor(){releaseListener()}
function addPacket(packet){
  const wire=packet.channel||protocolKind;
  const prior=frames.at(-1);
  const changed=source==='offline'&&prior&&(packet.listenerRun!==prior.listenerRun||wire!==prior.channel);
  if(changed){contract.reset();pdState.pending=null;if(!rows.reports.length)capabilities=[]}
  if(source==='offline')protocolKind=wire;
  const d=Analyzer.decode(wire,packet.raw,capabilities,packet.strictSerial);
  if(wire==='PD')rememberSource(packet.raw,d);
  const relevant=source==='offline'||wire===protocolKind;
  if(relevant){
    if(changed&&packet.recordMs!=null)
      historyMarks.push({t:packet.recordMs,active:null,version:''});
    seeWire(wire,d);
    if(d.em){$('emValue').textContent=(offlineDemo?'模拟 · ':'')+'最近应答 '+packet.time+' · '+d.em;$('emPanel').hidden=protocolKind!=='PD'}
    if(protocolKind==='PD')observePD(d,packet);
    const before=contract.active;
    // A file may replay 30 seconds of traffic in milliseconds. Use the capture clock.
    const wireTime=source==='offline'&&protocolKind==='UFCS'?Records.millis(packet.time):NaN;
    const stamp=Number.isFinite(wireTime)?wireTime:(source==='offline'?packet.recordMs:null);
    contract.feed(protocolKind,d,packet,Number.isFinite(stamp)?stamp:undefined);dirty=true;
    if(source==='offline'&&packet.recordMs!=null&&(before!==contract.active||d.spec)){
      historyMarks.push({t:packet.recordMs,active:contract.active,version:contract.version()});
    }
  }
  frames.push({channel:wire,raw:packet.raw,time:packet.time,V:packet.V,A:packet.A,recordMs:packet.recordMs,listenerRun:packet.listenerRun,strictSerial:packet.strictSerial,
    name:d.name,note:d.note,id:d.id,rev:d.rev,direction:d.direction,em:d.em,crcOK:d.crcOK,ppsStatus:d.ppsStatus,hex:asHex(packet.raw).toUpperCase()});protoDirty=true;
}
function acceptProtocol(b,rx=performance.now(),utc=Date.now()){
  const raw=Analyzer.payload(b);
  if(!raw||!raw.length){return}
  routeFrames++;
  if(frames.length>=100000)sealPart(rx);
  const now=Math.max(protoStart,rx);
  addPacket({raw,channel:Analyzer.channel(raw,protocolKind),listenerRun,recordMs:recording&&rx>=started&&rx<=stopAt?offset+Math.round(rx-started):null,strictSerial:mode==='live',time:Records.time(now-protoStart,$('system').checked?utc:null),V:current?.V??null,A:current?.A??null});
  pendingFrames=true;
  if(frames.length===1)buttons();
}
function tr(parent,values){
  const r=document.createElement('tr');
  for(const v of values){const td=document.createElement('td');td.textContent=String(v);r.appendChild(td)}
  parent.appendChild(r);return r;
}
function fixed(n,d=3){return Number.isFinite(n)?n.toFixed(d):'—'}
function packets(){
  const p=pdState;
  $('ppsPanel').hidden=$('pdPanel').hidden||!(p.pps||p.statuses);
  $('ppsTotals').textContent='本轮完成 '+p.complete+' 次协商 · PPS '+p.pps+' 次'+(p.pps?'（'+p.vMin+'–'+p.vMax+' V）':'')+' · 状态 '+p.statuses+' 条';
  $('ppsLast').textContent=p.lastStatus?'最近状态 '+p.lastStatus:'';
  $('showRequests').textContent=$('query').value==='Request'?'全部消息':'仅看请求';
  $('pdSummary').textContent=(offlineDemo?'模拟 · ':'')+pdState.summary;
  $('pdValid').textContent='本轮 CRC32 通过 '+pdState.good+' 条'+(pdState.bad?' · 异常或不完整 '+pdState.bad+' 条':'');
  const q=$('query').value.trim().toLowerCase(),matches=[];
  const first=protoPage*60;let count=0;
  for(let i=frames.length-1;i>=0;i--){
    const f=frames[i];
    if(!q||($('query').value==='Request'&&protocolKind==='PD'?(f.name==='Request'||f.name==='EPR_Request'):(Analyzer.label(f)+' '+f.name+' '+f.note+' '+f.hex).toLowerCase().includes(q))){
      if(count>=first&&matches.length<60)matches.push(i);count++;
    }
    if(!q&&matches.length===60){count=frames.length;break}
  }
  const pages=Math.max(1,Math.ceil(count/60));
  protoPage=Math.min(protoPage,pages-1);
  $('prior').disabled=!protoPage;$('next').disabled=protoPage===pages-1;
  $('packetCount').textContent=count+' 条 · '+(protoPage+1)+' / '+pages;
  const box=$('packets');box.textContent='';
  for(const i of matches){
    const f=frames[i],r=tr(box,[i+1,f.time,Analyzer.label(f),f.direction,f.name,f.id,f.rev,fixed(f.V)+' V / '+fixed(f.A)+' A',f.note]);
    if(i===selected)r.className='chosen';
    r.onclick=()=>{selected=i;dirty=protoDirty=true;$('focusPacket').hidden=source!=='offline'||!rows.length||!Number.isFinite(f.recordMs)||f.recordMs>rows.at(-1).t;$('detail').textContent='#'+(i+1)+'  '+f.name+'  '+f.note+(f.crcOK?' · CRC32 通过':'')+
      (Number.isFinite(f.recordMs)?' · 曲线时间 '+Records.time(f.recordMs):'')+'\nHEX  '+f.hex};
  }
}
$('focusPacket').onclick=()=>{
  const time=frames[selected]?.recordMs,end=rows.at(-1)?.t;
  if(!Number.isFinite(time)||!end||time>end||source!=='offline')return;
  const begin=rows.t(0)>1000?rows.t(0):0,span=Math.max(1,end-begin);
  $('lo').value=Math.max(0,Math.floor((time-begin-5000)*1000/span));
  $('hi').value=Math.min(1000,Math.ceil((time-begin+5000)*1000/span));
  $('range').value='-1';dirty=true;canvas.scrollIntoView?.({block:'center'});
};
$('prior').onclick=()=>{protoPage=Math.max(0,protoPage-1);protoDirty=true};
$('next').onclick=()=>{protoPage++;protoDirty=true};
$('showRequests').onclick=()=>{$('query').value=$('query').value==='Request'?'':'Request';$('query').oninput()};
$('query').oninput=()=>{protoPage=0;protoDirty=true};
setInterval(()=>{if(protoDirty&&!document.hidden&&!$('analyzer').hidden){protoDirty=false;packets()}},300);
function loadBytes(bytes,name){
  if(mode!=='off'||rows.length||frames.length||busy)throw Error('请先断开并清空记录');
  openRecord(Records.unpack(bytes,name));
}
function openRecord(doc){
  reset();rows=doc.rows;showDetection();source='offline';offlineDemo=doc.sim;
  hover=null;$('chartTitle').value=doc.title;$('auxTitle').value=doc.auxTitle||'';$('range').value='0';
  let previous=null;
  for(let i=0;i<rows.length;i++){
    const x=rows.at(i);
    P.stabilize(x,previous,x.t);
    if(x.pdHeld){
      const pages=rows.heldPages??=[];
      (pages[i>>>11]??=new Uint8Array(2048))[i&2047]=1;
    }
    if(previous){
      const hard=x.run!==previous.run||x.V<2&&previous.V>=2;
      const key=!hard&&x.report&&previous.report&&P.displayReport(x).slice(0,2)!==P.displayReport(previous).slice(0,2)&&P.realtime(P.displayReport(x)).key;
      if(hard||key)historyMarks.push({t:x.t,active:null,version:'',key});
    }
    run=Math.max(run,x.run);if(x.gap)gaps++;
    noteGap(previous,x);previous=x;
    accumulateReadings(x);
  }
  if(rows.length){current=rows.at(-1);mAh=current.mAh;Wh=current.Wh;offset=current.t}
  protocolKind=doc.kind;
  // Drop earlier session declarations at a measured loss of VBUS or a new record segment.
  const boundaries=historyMarks.slice();let nextBoundary=0;
  function applyBoundary(){
    const mark=boundaries[nextBoundary++];
    // Firmware may update DCP → PD between Accept and PS_RDY.
    if(mark.key&&mark.key===contract.active?.key){
      mark.active=contract.active;mark.version=contract.version();return;
    }
    const keepPD=mark.key==='PD'&&contract.pending?.rq&&mark.t-contract.pending.time<=3500;
    if(keepPD){contract.active=null;return}
    contract.reset();
  }
  for(const f of doc.packets){
    if(f.recordMs!=null)while(nextBoundary<boundaries.length&&boundaries[nextBoundary].t<=f.recordMs){
      applyBoundary();
    }
    addPacket(f);
  }
  if(doc.packets.some(f=>f.recordMs!=null))while(nextBoundary<boundaries.length)applyBoundary();
  historyMarks.sort((a,b)=>a.t-b.t);
  analysisOpen=!!doc.kind||!!rows.detected.length;
  $('info').textContent='离线文件';
  protoDirty=true;buttons();
  status('已导入'+(offlineDemo?'模拟':'离线')+'记录 · '+rows.length+' 个采样点，'+frames.length+' 条协议消息'+(doc.pairNote||'')+'。');
}
$('load').onclick=()=>{$('picker').click()};
$('picker').onchange=async e=>{
  const files=Array.from(e.target.files);if(!files.length||busy)return;
  if(mode!=='off'||rows.length||frames.length)return;
  busy=true;buttons();status('正在读取文件，长记录需要一些时间…');
  try{
    if(files.length>2||(files.length===2&&files.some(f=>!/[.]csv$/i.test(f.name))))throw Error('一次可选一个记录文件，或同一次测量的明细 CSV 和协议 CSV');
    if(files.reduce((n,f)=>n+f.size,0)>480*1024*1024)throw Error('单次导入限 480 MiB');
    const docs=[];
    for(const file of files)docs.push(await Records.readLocal(file,p=>status('正在载入 '+file.name+' · '+p+'%')));
    openRecord(docs.length===1?docs[0]:Records.combine(...docs));
  }catch(err){status('导入失败 · '+err.message,true)}
  finally{e.target.value='';busy=false;buttons()}
};
const defaultTitle='实时测量曲线';
function chartNames(){
  return {main:$('chartTitle').value.trim()||defaultTitle,aux:$('auxTitle').value.trim()};
}
for(const id of ['chartTitle','auxTitle']){
  const field=$(id);
  field.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing)field.blur()};
  field.onblur=()=>{field.value=field.value.trim()||(id==='chartTitle'?defaultTitle:'')};
}
let csvSerial=0;
function csvName(names,now){
  const pad=n=>String(n).padStart(2,'0');
  const stamp=now.getFullYear()+pad(now.getMonth()+1)+pad(now.getDate())+'-'+pad(now.getHours())+pad(now.getMinutes())+pad(now.getSeconds());
  const clean=(s,limit)=>{
    const safe=s.normalize('NFC').replace(/[\\/:*?"<>|\x00-\x1f\x7f]+/g,'-').trim();
    const utf=new TextEncoder();
    let result='',size=0;
    for(const ch of safe){
      size+=utf.encode(ch).length;
      if(size>limit)break;
      result+=ch;
    }
    return result.replace(/[ .]+$/,'');
  };
  const second=names.aux&&names.aux!==names.main?clean(names.aux,100):'';
  const first=clean(names.main,second?100:208)||defaultTitle;
  const key='metermac-csv-sequence';
  try{
    const last=Number(localStorage.getItem(key));
    if(Number.isSafeInteger(last)&&last>=0&&last<Number.MAX_SAFE_INTEGER)csvSerial=Math.max(csvSerial,last);
  }catch{}
  ++csvSerial;
  try{localStorage.setItem(key,String(csvSerial))}catch{}
  return stamp+'_'+first+(second?' + '+second:'')+'_'+String(csvSerial).padStart(3,'0')+'.csv';
}
async function writeData(format,visible=false){
  if(exporting)return;
  const names=chartNames(),now=new Date();
  exporting=true;buttons();
  try{
    // Lock the visible bounds on click. Full snapshots first drain earlier worker reports.
    if(!visible&&device?.background&&mode==='live')await device.flush();
    const rc=rows.length,fc=frames.length,{a,b}=visible?bounds():{a:0,b:rc};
    if(visible&&a>=b){status('当前区间没有采样点，请调整时间范围。');return}
    let pctShown=-1;
    const sim=offlineDemo,kind=wireKind(frames),snapshotEpoch=epoch;
    const ext=format==='archive'?(recordExt(kind)):'csv';
    const name=format==='archive'?'MeterMac-'+(sim?'demo':source)+'-archive-'+now.toISOString().slice(0,19).replace(/:/g,'-')+'.'+ext:csvName(names,now);
    const sys=$('system').checked;
    const body=await exportSnapshot(rows,frames,[kind,names,sys,sim?'demo':source,format],
      pct=>{if(pct!==pctShown){pctShown=pct;status('正在导出 '+pct+'%'+(recording?' · 记录继续':''))}},a,b);
    if(await save(name,body)){
      const count=format==='protocol'?fc+' 条协议消息':(b-a)+' 个采样点'+(format==='archive'?'、'+fc+' 条协议消息':'');
      const added=epoch===snapshotEpoch?rows.length-rc:0;
      if(!(mode==='live'&&!recording&&source==='live'&&$('status').textContent.includes('已停止记录')))status('已请求下载 '+count+(added?' · 导出期间新增 '+added+' 点保留在当前记录':'')+(recording?' · 正在记录':'')+'。');
    }
  }catch(e){status('导出失败 · '+e,true)}
  finally{exporting=false;buttons()}
}
$('archive').onclick=()=>writeData('archive');
$('export').onclick=()=>writeData(frames.length&&(analysisOpen||!rows.length)?'protocol':'regular');
$('standard').onclick=()=>writeData('regular');
$('extra').onclick=()=>writeData('detail');
$('windowCSV').onclick=()=>writeData('detail',true);
$('protoSave').onclick=()=>writeData('protocol');
$('exit').onclick=async()=>{

  if(recording){status('请先停止记录，再退出。',true);return}
  if(mode!=='off')await closeMeter();
  status('连接已关闭。确认已导出后，可关闭此标签页。');
};
function fileBar(open){
  $('menu').hidden=!open;$('file').setAttribute('aria-expanded',String(open));
}
$('file').onclick=()=>fileBar($('menu').hidden);
$('menu').onclick=()=>fileBar(false);
window.addEventListener('click',e=>{if(e.target!==$('file')&&!$('menu').hidden&&!$('menu').contains(e.target))fileBar(false)});
const series={
 V:['VBUS','V','#32db77'],A:['IBUS','A','#529aff'],W:['POWER','W','#ff7377'],
 cc1:['CC1','V','#ff3555'],cc2:['CC2','V','#0ae3b1'],dp:['D+','V','#ff3d9b'],dm:['D−','V','#bc7edc'],
 phonePower:['手机电量','%','#ffd090'],Ah:['容量','Ah','#ffa83e'],Wh:['能量','Wh','#ed8750'],
 tempRaw:['TEMP','°C','#b7a2ff'],ed:['能占比','%','#f0f4f7']
};
const keys=Object.keys(series),auxKeys=['dp','dm','cc1','cc2'];
const defaults={colors:Object.fromEntries(keys.map(k=>[k,series[k][2]])),V:1.05,A:1.1,W:1.15};
let prefs=defaults;
try{
  const o=JSON.parse(localStorage.getItem('meter-settings-v2'));
  if(o&&keys.every(k=>/^#[0-9a-f]{6}$/i.test(o.colors[k]))&&['V','A','W'].every(k=>o[k]>=1&&o[k]<=10))prefs={colors:o.colors,V:o.V,A:o.A,W:o.W};
}catch{}
const enabled=new Set(['V','A']),legend={},colors={};
for(const k of keys){
  const button=document.createElement('button'),chip=document.createElement('button');
  chip.textContent=button.textContent=series[k][0];
  chip.onclick=()=>editColor(k);
  $('colors').appendChild(chip);$('legend').appendChild(button);
  colors[k]=chip;legend[k]=button;
  button.onclick=()=>{if(enabled.has(k))enabled.delete(k);else enabled.add(k);syncLegend()};
}
function syncLegend(){
  for(const k of keys){legend[k].style.setProperty('--c',prefs.colors[k]);legend[k].setAttribute('aria-pressed',String(enabled.has(k)))}
  dirty=true;
}
let editing='V',draft={};
const swatches=Object.values(defaults.colors).concat(['#ffffff','#92a4b8','#ffda56','#b7ef71']).map(hex=>{
  const b=document.createElement('button');b.title=hex;b.setAttribute('aria-label',hex);
  b.style.setProperty('--chip',hex);b.onclick=()=>{draft[editing]=hex;editColor(editing)};
  $('swatches').appendChild(b);return b;
});
function paintDraft(){
  for(const k of keys){
    colors[k].style.setProperty('--chip',draft[k]);
    colors[k].setAttribute('aria-pressed',String(k===editing));
  }
  for(const b of swatches)b.setAttribute('aria-pressed',String(b.title===draft[editing].toLowerCase()));
}
function editColor(k){
  editing=k;$('colorName').textContent=series[k][0];$('hexCode').value=draft[k];
  $('colorError').hidden=true;paintDraft();
}
$('hexCode').oninput=()=>{
  const hex=$('hexCode').value.trim();
  const valid=/^#[a-f0-9]{6}$/i.test(hex);
  $('colorError').hidden=valid;
  if(valid){draft[editing]=hex;paintDraft()}
};
function fillSettings(p){
  draft={...p.colors};editColor('V');
  for(const k of ['V','A','W'])$('scale'+k).value=p[k];
}
$('config').onclick=()=>{fillSettings(prefs);$('settings').hidden=false};
$('defaults').onclick=()=>fillSettings(defaults);
$('cancel').onclick=()=>{$('settings').hidden=true};
$('apply').onclick=()=>{
  if(!$('colorError').hidden)return;
  const p={colors:{...draft}};
  for(const k of ['V','A','W']){
    const el=$('scale'+k);
    if(!el.value||!el.reportValidity())return;
    p[k]=Number(el.value);
  }
  prefs=p;
  try{localStorage.setItem('meter-settings-v2',JSON.stringify(prefs))}catch{status('当前环境不支持持久化，设置仅在本次生效。')}
  $('settings').hidden=true;syncLegend();
};
window.addEventListener('keydown',e=>{if(e.key==='Escape'){$('settings').hidden=true;fileBar(false)}});
$('sub').onclick=()=>{
  sub=!sub;$('sub').className=sub?'active':'';$('aux').hidden=$('auxTitle').hidden=!sub;
  if(sub){enabled.add('dp');enabled.add('dm')}syncLegend();
};
$('stats').onclick=()=>{$('statbox').hidden=!$('statbox').hidden;$('stats').className=$('statbox').hidden?'':'active';dirty=true};
$('measure').onclick=()=>{
  measure=!measure;markers=[];$('measure').className=measure?'active':'';$('delta').hidden=!measure;dirty=true;
};
function value(x,k){
  if(k==='Ah')return x.mAh/1000;
  if(k==='ed')return x.ed??(Wh?x.Wh*100/Wh:null);
  return x[k];
}
const offsets={V:3,A:4,W:5,cc1:6,cc2:7,dp:8,dm:9,tempRaw:10,phonePower:11,ed:12,Ah:14,Wh:15};
function fieldAt(i,k){
  const n=rows.field(i,offsets[k]);
  if(k==='Ah')return n/1000;
  if(k==='ed'&&Number.isNaN(n)&&Wh)return rows.field(i,15)*100/Wh;
  return n;
}
function bounds(){
  const end=rows.length?rows.t(rows.length-1):0;
  const n=Number($('range').value);
  const begin=rows.length&&rows.t(0)>1000?rows.t(0):0;
  let from=n>0?Math.max(begin,end-n*1000):begin,to=end;
  if(n===-1){from=begin+(end-begin)*Number($('lo').value)/1000;to=begin+(end-begin)*Number($('hi').value)/1000}
  else{$('lo').value=end>begin?Math.floor(1000*(from-begin)/(end-begin)):0;$('hi').value=1000}
  const a=lowerBound(from),b=to>=end?rows.length:lowerBound(to+1e-7);
  return {a,b,from,to,span:Math.max(1,to-from)};
}
for(const id of ['lo','hi'])$(id).oninput=()=>{
  $('range').value='-1';
  if(+ $('lo').value>=+ $('hi').value){
    if(id==='lo')$('lo').value=Math.max(0,+$('hi').value-1);
    else $('hi').value=Math.min(1000,+$('lo').value+1);
  }
  dirty=true;
};
function nearest(px,c,win){
  const {from,span,a,b}=win;
  if(a>=b||px==null||px<56||px>c.clientWidth-56)return null;
  const t=from+(px-56)*span/(c.clientWidth-112);
  let j=Math.min(b-1,Math.max(a,lowerBound(t)));
  if(j>a&&t-rows.t(j-1)<rows.t(j)-t)j--;
  return rows.at(j);
}
function chartStamp(x){
  return Records.time(x.t,$('system').checked?x.utc:null);
}
// A 16-point leaf is immutable after append. Store two 4-bit offsets per series,
// with the smaller time index first. Unusable blocks are always replayed in full.
const blockCache=new Map(),fieldSlots=[3,4,5,6,7,8,9,10,11,12,14,15];
function indexBlock(j){
  const page=j>>>11,p=rows.pages[page],base=(j&2047)*16,b=j&2032;
  let table=blockCache.get(page);
  if(!table)blockCache.set(page,table=new Uint8Array(2048));
  if(table[b])return table;
  const run=p[base+13];table[b]=1;
  for(let i=0;i<16;i++)if(run<0||p[base+i*16+13]!==run)return table;
  table[b]=2;
  for(const k of fieldSlots){
    let lo=0,hi=0,finite=0;
    for(let i=0;i<16;i++){
      const v=p[base+i*16+k];
      if(v!==v)continue;
      if(!finite||v<p[base+lo*16+k])lo=i;
      if(!finite||v>p[base+hi*16+k])hi=i;
      finite++;
    }
    // 0xf0 = all missing, 0xf1 = mixed availability. Neither is a sorted pair.
    table[b+k]=!finite?240:finite<16?241:lo<hi?lo*16+hi:hi*16+lo;
  }
  return table;
}
function denseRange(k,a,b,X){
  if(b-a<4096)return null;
  const out=[],col=offsets[k],round=Math.round;
  let j=a;
  while(j<b){
    if((j&15)||j+16>b){out.push(j++);continue}
    const table=indexBlock(j),base=j&2032;
    let pair=table[base+col];
    if(k==='ed'&&pair===240&&Wh)pair=table[base+15];
    if(table[base]===2&&pair===240){out.push(j);j+=16;continue}
    if(table[base]!==2||pair===241||round(X(rows.t(j)))!==round(X(rows.t(j+15)))){
      for(let i=0;i<16;i++)out.push(j++);
      continue;
    }
    const l=pair>>>4,h=pair&15;
    out.push(j);
    if(l>0&&l<15)out.push(j+l);
    if(h!==l&&h<15)out.push(j+h);
    out.push(j+15);j+=16;
  }
  return out;
}
function draw(c,channels,win,at){
  const {from,span,a,b}=win,w=c.clientWidth,h=c.clientHeight,scale=window.devicePixelRatio||1;
  if(w<=112||h<60)return;
  if(c.width!==Math.round(w*scale)||c.height!==Math.round(h*scale)){c.width=Math.round(w*scale);c.height=Math.round(h*scale)}
  const ctx=c.getContext('2d');ctx.setTransform(scale,0,0,scale,0,0);ctx.clearRect(0,0,w,h);
  const left=56,right=w-56,top=14,bottom=h-27,X=t=>left+(t-from)/span*(right-left);
  ctx.font='12px -apple-system,sans-serif';ctx.textAlign='center';ctx.lineWidth=1;
  const yTicks=h<220?4:6,xTicks=w<660?3:Math.min(10,Math.floor((w-112)/120));
  for(let j=0;j<=yTicks;j++){
    const y=top+(bottom-top)*j/yTicks;
    if(j%2===0&&j<yTicks){ctx.fillStyle='#111b27';ctx.fillRect(left,y,right-left,(bottom-top)/yTicks)}
    ctx.strokeStyle='#283746';ctx.beginPath();ctx.moveTo(left,y);ctx.lineTo(right,y);ctx.stroke();
  }
  for(let j=0;j<=xTicks;j++){
    const t=from+span*j/xTicks,x=X(t);
    ctx.fillStyle='#9caec0';
    let label=span<10000?(t/1000).toFixed(2)+'s':clock(t);
    if($('system').checked&&rows.at(a)?.utc!=null){
      const ref=rows.at(Math.min(b-1,Math.max(a,lowerBound(t))))||rows.at(a);
      if(ref.utc!=null)label=Records.time(0,ref.utc+t-ref.t).slice(11,span<10000?23:19);
    }
    ctx.fillText(label,x,h-6);ctx.strokeStyle='#253441';ctx.beginPath();ctx.moveTo(x,top);ctx.lineTo(x,bottom);ctx.stroke();
  }
  if(a>=b||!channels.length){
    ctx.fillStyle='#99acbf';ctx.font='14px sans-serif';
    ctx.fillText(!channels.length?'在图例中选择曲线':rows.length?'区间内没有采样点':recording?'等待测量帧…':'开始记录或导入文件后显示曲线',w/2,h/2);return;
  }
  const focus=frames[selected]?.recordMs;
  if(source==='offline'&&!$('analyzer').hidden&&Number.isFinite(focus)&&focus>=from&&focus<=win.to){
    ctx.strokeStyle='#ffe281';ctx.beginPath();ctx.moveTo(X(focus),top);ctx.lineTo(X(focus),bottom);ctx.stroke();
    ctx.fillStyle='#ffe281';ctx.fillText('#'+(selected+1),Math.max(left+28,Math.min(right-28,X(focus))),top+14);
  }
  for(const item of [...markers,at]){
    if(!item||item.t<from||item.t>win.to)continue;
    ctx.strokeStyle=item===at?'#9aaaba':'#ffbd62';ctx.beginPath();ctx.moveTo(X(item.t),top);ctx.lineTo(X(item.t),bottom);ctx.stroke();
  }
  let axis=0;
  for(const k of channels){
    let min=Infinity,max=-Infinity;
    const idx=b-a>(w-112)*20?denseRange(k,a,b,X):null,limit=idx?idx.length:b-a;
    for(let m=0;m<limit;m++){const v=fieldAt(idx?idx[m]:a+m,k);if(Number.isFinite(v)){min=Math.min(min,v);max=Math.max(max,v)}}
    if(!Number.isFinite(min))continue;
    const factor=prefs[k]||1.05,lo=Math.min(0,min*factor),hi=Math.max(0.001,max*factor);
    const Y=n=>bottom-(n-lo)/(hi-lo)*(bottom-top);
    ctx.fillStyle=ctx.strokeStyle=prefs.colors[k];
    if(axis<2){
      ctx.textAlign=axis?'left':'right';
      for(let j=0;j<=yTicks;j++){
        const n=lo+j*(hi-lo)/yTicks;
        ctx.fillText(n.toFixed(hi-lo<1?3:2)+series[k][1],axis?right+5:left-5,Y(n)+4);
      }
    }
    axis++;
    ctx.lineWidth=1.6;ctx.lineJoin='round';ctx.beginPath();
    let old=null,px=-1,minY=0,maxY=0,lastY=0;
    function flush(){if(px>=0){ctx.lineTo(px,minY);ctx.lineTo(px,maxY);ctx.lineTo(px,lastY)}}
    for(let m=0;m<limit;m++){
      const j=idx?idx[m]:a+m,v=fieldAt(j,k);
      if(!Number.isFinite(v)){flush();old=null;px=-1;continue}
      const seg=rows.segment(j),x=Math.round(X(rows.t(j))),y=Y(v),split=old===null||seg<0||old!==seg;
      if(x!==px||split){
        flush();px=x;minY=maxY=y;
        if(split)ctx.moveTo(x,y);else ctx.lineTo(x,y);
      }else{minY=Math.min(minY,y);maxY=Math.max(maxY,y)}
      lastY=y;old=Math.abs(seg);
    }
    flush();ctx.stroke();
    const dot=at||rows.at(b-1),v=value(dot,k);
    if(Number.isFinite(v)){ctx.beginPath();ctx.arc(X(dot.t),Y(v),3,0,2*Math.PI);ctx.fill()}
  }
}
function accumulateReadings(x){
  for(const k of ['V','A','W']){
    peaks[k]=Math.max(peaks[k]??-Infinity,x[k]);
    sums[k]=(sums[k]??0)+x[k];
  }
}
$('gateEnabled').onchange=$('gateWatts').oninput=()=>{dirty=true};
function summarize(points,a,b,gate){
  const s={n:0,t:0,V:0,A:0,W:0,lo:Infinity,hi:-Infinity,mAh:0,Wh:0};
  for(let i=a;i<b;i++){
    const x=points.at(i);
    if(gate!==null&&x.W<=gate)continue;
    s.n++;s.V+=x.V;s.A+=x.A;s.W+=x.W;
    s.lo=Math.min(s.lo,x.V);s.hi=Math.max(s.hi,x.V);
    if(gate!==null&&i>a&&!x.gap){
      const p=points.at(i-1);
      if(p.run!==x.run||p.W<=gate)continue;
      const d=P.integrate(p,x,x.ms);
      if(d){s.t+=x.t-p.t;s.mAh+=d.mAh;s.Wh+=d.Wh}
    }
  }
  if(gate===null&&s.n){
    const f=points.at(a),l=points.at(b-1);s.t=l.t-f.t;s.mAh=l.mAh-f.mAh;s.Wh=l.Wh-f.Wh;
  }
  return s;
}
// Complete 512-sample blocks are reused for both the whole run and the visible
// window. Gated integration must include the edge between two adjacent blocks.
let statBlocks=[],statGate,statEpoch=-1;
function rangeStats(a,b,gate){
  if(epoch!==statEpoch||gate!==statGate){statEpoch=epoch;statGate=gate;statBlocks=[]}
  const s=summarize(rows,a,a,gate);
  for(let j=a;j<b;){
    const end=Math.min(b,(j&~511)+512);
    const part=end-j===512?(statBlocks[j>>>9]??=summarize(rows,j,end,gate)):summarize(rows,j,end,gate);
    if(j>a&&gate!==null&&rows.segment(j)>0&&rows.segment(j)===Math.abs(rows.segment(j-1))){
      const p=rows.at(j-1),x=rows.at(j);
      if(p.W>gate&&x.W>gate){
        const d=P.integrate(p,x,x.ms);
        if(d){s.t+=x.t-p.t;s.mAh+=d.mAh;s.Wh+=d.Wh}
      }
    }
    s.n+=part.n;s.V+=part.V;s.A+=part.A;s.W+=part.W;
    s.t+=part.t;s.Wh+=part.Wh;s.mAh+=part.mAh;
    s.lo=Math.min(s.lo,part.lo);s.hi=Math.max(s.hi,part.hi);
    j=end;
  }
  if(gate===null&&s.n){
    const f=rows.at(a),l=rows.at(b-1);s.t=l.t-f.t;s.Wh=l.Wh-f.Wh;s.mAh=l.mAh-f.mAh;
  }
  return s;
}
const statsCache={};
function statistics(a,b,label){
  const field=$('gateWatts'),on=$('gateEnabled').checked;
  const bad=on&&(!field.value||!field.checkValidity());
  $('gateHint').textContent=bad?'请输入非负功率，步进 0.1 W。':on?
    '仅统计超阈值样本。相邻两点都达标且连续时才累计时长、容量和能量。':
    '只影响下表统计，原始记录与自动停止保持不变。';
  if(bad)return;
  const gate=on?Number(field.value):null;
  const cacheKey=[epoch,a,b,gate].join('|');
  if(statsCache[label]?.key!==cacheKey)statsCache[label]={key:cacheKey,data:rangeStats(a,b,gate)};
  const s=statsCache[label].data;
  tr($('statdata'),[label,s.n,Records.time(s.t),...['V','A','W'].map(k=>fixed(s[k]/s.n,5)),
    s.n>1?fixed((s.hi-s.lo)*1000,2):'—',fixed(s.mAh/1000,6),fixed(s.Wh,6)]);
}
function render(){
  syncSpan();
  for(const k of ['V','A','W']){
    $(k).textContent=fixed(current?.[k],5);
    $(k.toLowerCase()+'peak').textContent='最大值　'+fixed(peaks[k],5)+' '+k;
    $(k.toLowerCase()+'avg').textContent='平均值　'+fixed(rows.length?sums[k]/rows.length:null,5)+' '+k;
  }
  $('deviceTemp').textContent='温度　'+(Number.isFinite(current?.tempRaw)?current.tempRaw+' °C':'—');
  ['dp','dm','cc1','cc2'].forEach((key,i)=>{$('pin'+i).textContent=Number.isFinite(current?.[key])?fixed(current[key])+' V':'—'});
  $('charge').textContent=(mAh/1000).toFixed(6)+' Ah';$('energy').textContent=Wh.toFixed(5)+' Wh';
  $('duration').textContent=clock(rows.length?rows.at(-1).t:0);
  $('count').textContent=rows.length.toLocaleString()+' 点';
  $('timing').hidden=!firstGap&&!breaks;
  $('timing').textContent=firstGap?'首个接收间断 '+firstGap+' · 累计跳过积分 '+(missingMs/1000).toFixed(3)+' 秒。请结合记录判断，时间间断不能单独证明丢帧。':'';
  if(breaks)$('timing').textContent=(breaks+1)+' 段记录'+(pauseMs?' · 段间暂停约 '+(pauseMs/1000).toFixed(2)+' 秒':'')+'。'+$('timing').textContent;
  const win=bounds(),at=nearest(hover,canvas,win),active=keys.filter(k=>enabled.has(k));
  showContract(at);
  draw(canvas,active.filter(k=>!sub||!auxKeys.includes(k)),win,at);
  if(sub)draw($('aux'),active.filter(k=>auxKeys.includes(k)),win,at);
  const label=offlineDemo?'模拟记录':source==='offline'?'离线记录':'实测记录';
  const cursor=at||rows.at(win.b-1);
  $('hint').textContent=cursor&&win.a<win.b?label+' · '+chartStamp(cursor)+'　'+active.map(k=>series[k][0]+' '+fixed(value(cursor,k),k==='Ah'||k==='Wh'?6:4)+' '+series[k][1]).join('　')+
    '　· '+gaps+' 次间断':'点击图例切换曲线。前两条有效曲线显示左右轴，其余曲线独立缩放。';
  if(measure){
    const [a,b]=markers;
    $('delta').textContent=!a?'点击曲线选择测量起点':!b?'起点 '+chartStamp(a)+' · 再点击一次选择终点':
      'Δt '+((b.t-a.t)/1000).toFixed(3)+' s　'+['V','A','W','Ah','Wh'].map(k=>'Δ'+k+' '+fixed(value(b,k)-value(a,k),6)).join('　');
  }
  if(!$('statbox').hidden){$('statdata').textContent='';statistics(0,rows.length,'全部');statistics(win.a,win.b,'选定区间')}
}
for(const c of [canvas,$('aux')]){
  c.onmousemove=e=>{hover=e.offsetX;dirty=true};
  c.onmouseleave=()=>{hover=null;dirty=true};
  c.onclick=e=>{
    const at=nearest(e.offsetX,c,bounds());
    if(!at||!measure)return;
    if(markers.length>=2)markers=[];
    markers.push(at);markers.sort((a,b)=>a.t-b.t);dirty=true;
  };
}
const spans=['30','120','600','0','-1'];
let shownSpan='';
function syncSpan(){
  const range=$('range').value;if(shownSpan===range)return;shownSpan=range;
  for(const t of spans)$('span'+(t==='-1'?'Custom':t)).setAttribute?.('aria-pressed',String(t===range));
}
for(const t of spans)$('span'+(t==='-1'?'Custom':t)).onclick=()=>{
  $('range').value=t;hover=null;syncSpan();dirty=true;
};
$('range').onchange=window.onresize=()=>{dirty=true};
setInterval(()=>{
  if(mode==='live'&&!lost&&performance.now()-lastRx>3500){
    lost=true;resetSearch();contract.reset();capabilities=[];pdState.pending=null;current=null;clearIdentity();dirty=true;status('已超过 3.5 秒没有测量帧，请检查连接。',true);
  }
  if(contract.pending&&mode==='live'&&performance.now()-contract.pending.time>3500){contract.pending=null;dirty=true}
  if(dirty&&!document.hidden){dirty=false;render()}
},100);
// RK-X3 SE diagnostic sidecar. Observe only, no extra HID writes.
let capture=null,tapping=false,origin=0,revision=null;
function tapUI(){
  $('tapStart').disabled=mode!=='live'||busy||tapping||!!capture;
  $('tapEnd').disabled=!tapping;
  $('tapSave').disabled=!capture||tapping;
  $('tapClear').disabled=!capture||tapping;
  if(!capture){
    $('tapText').textContent=mode==='live'?'可开始采集。建议在采集开始后再接入待充电设备。':'先连接电流表，点击「采集 30 秒」，再接入待充电设备。';
    return;
  }
  const c=capture.counts;
  $('tapText').textContent=(tapping?'采集中 · 剩余 '+Math.max(0,Math.ceil((30000-performance.now()+origin)/1000))+' 秒':capture.reason)+
    '　测量 '+c.measure+'　协议 '+c.protocol+'　其他 '+c.other+'　已跳过 '+c.skipped+(tapping?'':'　导出后清除诊断可再测一次。');
}
function finishTap(why){
  if(!tapping)return;
  tapping=false;capture.reason=why;capture.elapsed_ms=Math.round(performance.now()-origin);buttons();
}
function observeReport(id,b,t=performance.now()){
  if(mode!=='live')return;
  if(!tapping)return;
  if(t-origin>=30000){finishTap('采集完成');return}
  const c=capture;
  if(b.length<3||b[2]===0||b[2]===0xf0||b[3]===0xf0&&b[0]===0||(b[0]===0&&b[3]===0)){c.counts.skipped++;return}
  if(c.bytes+b.length>4*1024*1024){finishTap('达到字节上限');return}
  const type=id===0&&b[2]===32?'measure':id===0&&b[2]===48?'protocol':'other';
  // X3 pads every packet to 64 bytes. Its last byte is a rolling
  // counter on the common transmit path. Exclude all unused buffer bytes.
  let seq;
  if(P.x3(revision)){
    if(id!==0||b[0]!==85||b[1]<5||b[1]>64||b[1]>b.length){c.counts.skipped++;return}
    if(b.length===64&&b[1]<64&&b[63]<10&&[32,48].includes(b[2]))seq=b[63];
    b=b.subarray(0,b[1]);
  }
  c.counts[type]++;c.bytes+=b.length;
  const lag=Math.round(performance.now()-t);
  c.reports.push({ms:Math.round((t-origin)*1000)/1000,delivery_delay_ms:lag>=50?lag:undefined,report_id:id,seq,kind:type,listener:listening?protocolKind:null,
    mode:selectedMode,recording,local_interval_ms:recording?ms:null,hex:asHex(b)});
  if(c.reports.length>=(P.x3(revision)?20000:12000))finishTap('达到帧数上限');
}
function startTap(){
  if(mode!=='live'||busy||tapping||capture)return;
  origin=performance.now();tapping=true;
  capture={purpose:'raw',events:[],format:P.x3(revision)?'MeterMac-X3-1':'MeterMac-X3SE-1',vid_pid:'2e3c:af03',revision,output_size:outSize,bytes:0,
    counts:{measure:0,protocol:0,other:0,skipped:0},reports:[]};
  buttons();
}
$('tapStart').onclick=()=>startTap();
$('tapEnd').onclick=()=>finishTap('手动结束');
$('tapClear').onclick=()=>{
  if(!tapping&&window.confirm('清除本次 HID 诊断？请先确认文件已保存。')){capture=null;tapUI()}
};
$('tapSave').onclick=async()=>{
  if(!capture||tapping)return;
  try{await save((P.x3(capture.revision)?'X3-HID-':'X3SE-HID-')+Date.now()+'.json',JSON.stringify(capture,null,2))}
  catch(e){status('诊断导出失败 · '+e,true)}
};
setInterval(()=>{
  if(tapping){if(performance.now()-origin>=30000)finishTap('采集完成');else tapUI()}
},250);

const arrivals=new Float64Array(1024);
let head=0,countRx=0,routeFrames=0;
function arrival(t){arrivals[head]=t;head=(head+1)&1023;countRx=Math.min(countRx+1,1024)}
let nextPoint=0,badCRC=0,accepted=false,connectedAt=0;
function resetRates(){
  connectedAt=performance.now();head=countRx=routeFrames=0;badCRC=0;accepted=false;
}
setInterval(()=>{
  if(mode!=='live'){$('rxRate').textContent=source==='offline'?'本地回放':'等待连接';return}
  const now=performance.now(),windowMs=Math.min(3000,now-connectedAt);
  while(countRx&&arrivals[(head-countRx)&1023]<=now-3000)countRx--;
  const speed=windowMs<1000?'统计中':(countRx*1000/windowMs).toFixed(1)+' 帧/秒';
  $('rxRate').textContent='测量 '+speed+' · '+received.toLocaleString()+' 帧'+(listening?' · 当前通道报文 '+routeFrames:'')+(now-lastRx>250?' · 测量间隔 '+Math.round(now-lastRx)+' ms':'')+(badCRC?' · 异常 '+badCRC:'')+
    (listening?(accepted?' · 监听中':' · 等待监听确认'):'');
},500);
newPD();estimate();syncLegend();buttons();render();
