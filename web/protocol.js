'use strict';
// Fixed offsets verified against this version of app.exe. No IAP commands.
const Meter = (() => {
  const vendorId = 0x2e3c, productId = 0xaf03;
  const intervals = [10,20,100,200,1000];
  function crc(bytes) {
    let v = 17;
    for (const byte of bytes) {
      v ^= byte << 8;
      for (let bit = 0; bit < 8; bit++)
        v = ((v << 1) ^ (v & 0x8000 ? 0x2507 : 0)) & 65535;
    }
    return (v + 1) & 65535;
  }
  function frame(id,payload){return frameWithHeader(170,id,payload)}
  function frameWithHeader(header,id, payload) {
    const result = Uint8Array.of(header, payload.length + 5, id, ...payload, 0, 0);
    const sum = crc(result.subarray(0, -2));
    result.set([sum >>> 8, sum & 255], result.length - 2);
    return result;
  }
  function hello(d = new Date()) {
    const stamp = [d.getFullYear()%100, d.getMonth()+1, d.getDate(), d.getHours(), d.getMinutes()];
    return {stamp, data:frame(0, stamp)};
  }
  function claim(b, stamp) {
    if (b.length < 4 || b[2] !== 0) throw Error('无效握手响应');
    if (b[3] === 1) throw Error('设备被占用，请关闭其他上位机');
    if (b.length < 24 || stamp.length !== 5) throw Error('握手响应过短');
    const sum = crc([...b.subarray(3,20), ...stamp]);
    if (sum !== (b[22]<<8 | b[23])) throw Error('握手校验失败，请重新连接');
    return frame(255,[114,101,97,100,121,b[22],b[23]]);
  }
  function valid(b) {
    const n=b[1];
    return b[0]===85 && n>=5 && n<=64 && n<=b.length &&
      crc(b.subarray(0,n-2))===((b[n-2]<<8)|b[n-1]);
  }
  function inbound(command,data) {return frameWithHeader(85,command,data)}
  function start(ms) {
    if (!intervals.includes(ms)) throw Error('采样间隔无效');
    return ms; // Local recording interval only.
  }
  // V1.3: these IDs belong to 0x20 only. 0x11 and 0x14 have separate namespaces.
  const ids='- PD30 QC20 QC30 QC31 UFCS VFC SCP FCP AFC SVOOC TFCP PE11 PE20 SFCP SVOOC1 DCP DC IP05 IP10 IP21 IP24 SM20 QC4 QC5'.split(' ');
  const names={PD30:'PD',QC20:'QC 2.0',QC30:'QC 3.0',QC31:'QC 3+',PE11:'PE 1.1',PE20:'PE 2.0',
    IP05:'IP 0.5',IP10:'IP 1.0',IP21:'IP 2.1',IP24:'IP 2.4',QC4:'QC 4',QC5:'QC 5'};
  // X3 2.02, bytes 23..31. 0x01 alone only identifies the family.
  function meterPD(hex){
    if(hex.length!==18||hex.slice(0,2)!=='01')return null;
    const index=parseInt(hex.slice(2,4),16)&15,mode=parseInt(hex.slice(4,6),16)>>>4;
    const mv=parseInt(hex.slice(10,14),16),ma=parseInt(hex.slice(14),16);
    if(!index||index>7||!ma||ma>5000)return null;
    const pps=mode===1&&mv>=3300&&mv<=21000&&mv%20===0&&ma%50===0;
    const fix=mode===0&&mv>=4750&&mv<=20000&&mv%50===0&&ma%10===0;
    if(!pps&&!fix)return null;
    return {index,supply:pps?'PPS':'FIX',info:mv/1000+' V / '+ma/1000+' A'+(pps?' · '+Math.round(mv*ma/1e6)+' W':'')};
  }
  // X3 2.02 oscillates between 01 and 11 while the fixed-mode metadata stays unchanged.
  // Never alter the bytes used by export or diagnostics. DC does not renew the hold.
  function stabilize(x,prev,t){
    const h=x.report;
    if(h?.length!==18||x.V<2||x.gap)return;
    if(h.startsWith('012007'))x.lastPD=t;
    else if(h.startsWith('112007')&&prev?.lastPD!=null&&prev.run===x.run&&
      t>=prev.lastPD&&t-prev.lastPD<=160&&prev.report.slice(2)===h.slice(2)){
      x.lastPD=prev.lastPD;x.pdHeld=true;
    }
  }
  function displayReport(x){
    return x?.pdHeld?'01'+x.report.slice(2):x?.report;
  }
  function realtime(hex){
    if(!hex||!/^[a-f0-9]{16}(?:[a-f0-9]{2})?$/i.test(hex))return null;
    const code=parseInt(hex.slice(0,2),16),id=code?ids[code]:null;
    const key=id==='PD30'?'PD':id||'';
    return {code,key,pd:key==='PD'?meterPD(hex):null,label:names[id]||key,raw:id||(code?'未知编号':'无协议编号'),hex};
  }
  function detection(b){
    if(b[2]!==0x11||!valid(b)||b[1]<7)return null;
    const type=b[3],p=b.subarray(4,b[1]-2),n=p.length,a=p[0];
    const le=i=>p[i]+256*p[i+1],unit=i=>le(i)/1000;
    const icon=['QC20','QC30','QC31','UFCS','VFC','SCP','FCP','AFC',a===2?'VOOC':'SVOOC','TFCP','PE11','PE20'][type-2];
    const result=(name,info='')=>({type,name,info,icon});
    if([2,3,4].includes(type)&&n===1&&a)
      return result(['QC 2.0','QC 3.0','QC 3+'][type-2],'最高 '+a+' V');
    if(type===5&&a&&n===2+8*a){
      const modes=[];
      for(let i=2;i<n;i+=8){
        if(le(i)>le(i+2)||le(i+6)>le(i+4))return null;
        modes.push(unit(i)+'–'+unit(i+2)+' V / '+unit(i+6)+'–'+unit(i+4)+' A');
      }
      return result('UFCS',a+' 档 · '+p[1]+' W · '+modes.join('，'));
    }
    if(type===6&&n===3)return result('VFC',a+' W · 11 V / '+p[1]/10+' A · 20 V / '+p[2]/10+' A');
    if(type===7&&n===13&&le(1)<=le(3)&&le(5)<=le(7))
      return result('SCP',a+' W · '+unit(1)+'–'+unit(3)+' V / '+unit(5)+'–'+unit(7)+' A · 步进 '+unit(9)+' V / '+unit(11)+' A');
    if((type===8||type===9)&&n===1&&a)
      return result(type===8?'FCP':'AFC',a+' 档'+(a===3?' · 5 / 9 / 12 V':''));
    if(type===10&&n===1&&(a===1||a===2))return a===1?result('SVOOC','10 / 11 V'):result('VOOC','5.5 V');
    if(type===11&&n===10&&le(0)<=le(2)&&le(4)<=le(6))return result('TFCP',le(8)/10+' W');
    if((type===12||type===13)&&n===1&&a===1)return result(type===12?'PE 1.1':'PE 2.0');
    if(type!==14||n!==17)return null;
    const parts=[],groups=[];
    function tag(icon,label){groups.push({icon,label});parts.push(label)}
    if(a===1)tag('DCP','DCP');
    if(p[1])tag('IP24','iPhone 2.4');
    if(p[2]===1||p[2]===2)tag(p[2]===1?'QC4Plus':'QC4',p[2]===1?'QC 4+':'QC 4');
    if(p[3]===1)tag('QC5','QC 5');
    const pd=[],brand=['','MI','SVOOC','NUBIA'][p[9]]||'PVT';
    for(const [label,w,count] of [['FIX',p[4],p[11]],['PPS',p[5],p[12]],['SPR AVS',p[6],+!!p[13]],
      [brand+' PPS',p[9]?p[10]:0,p[14]],['EPR',p[7],p[15]],['AVS',p[8],p[16]]]){
      if(w)pd.push([label.replaceAll(' ',''),label+' '+w+' W'+(count?' ('+count+' 档)':'')]);
    }
    if(pd.length){
      const version=p[6]?'3.2':p[7]?'3.1':'3.0';
      tag('PD'+version.replace('.',''),'PD '+version+' 能力');
      for(const [key,label] of pd)tag(key,label);
    }
    return {type,name:'检测汇总',info:parts.join(' / ')||'无额外能力',groups};
  }
  // 0x11/0E supplies the counts. X3 2.02 writes SPR AVS in display order.
  function summaryOf(store){return store.find(x=>x[2]===17&&x[3]===14)}
  // X3 2.02 can send a presence flag (01) even after several fixed PDOs.
  // Preserve V1.3 explicit positions and never rewrite CRC-protected input.
  function pdCounts(summary){
    const [fix,pps,spr,priv,epr,avs]=summary.slice(15,21);
    return [fix,pps,spr===1&&fix>1?fix:spr,priv,epr,avs];
  }
  function pdLevels(summary,b){
    if(Array.isArray(b))b=Uint8Array.from(b);
    if(!summary||summary.length!==23||summary[3]!==14||!valid(Uint8Array.from(summary))||!b||b[2]!==18||!valid(b))return null;
    const p=summary.slice(4,21),[fix,pps,pos,priv,epr,avs]=pdCounts(summary);
    if(b[1]!==5+3*(fix+epr)+5*(pps+priv)+4*(!!pos+avs)||b[1]===5)return null;
    const brand=['','MI','SVOOC','NUBIA'][p[9]]||'PVT';
    const plan=[];
    for(const [name,n] of [['FIX',fix],['PPS',pps],[brand+' PPS',priv],['EPR',epr],['AVS',avs]])
      for(let i=0;i<n;i++)plan.push(name);
    if(pos){
      if(pos>fix+pps)return null;
      plan.splice(pos,0,'SPR AVS');
    }
    function parse(order){
      let i=3;
      const byte=()=>b[i++],le=()=>byte()+256*byte(),out=[];
      const amp=x=>x.toFixed(Math.abs(x*100-Math.round(x*100))<1e-7?2:3)+' A';
      const volt=x=>Number(x.toFixed(3))+' V';
      const current=x=>x>0&&x<=10;
      for(const key of order){
        let v,a;
        if(key==='FIX'||key==='EPR'){
          const x=byte(),y=le()/1000;
          if(x<3||x>50||!current(y))return null;
          v=volt(x);a=amp(y);
        }else if(key==='SPR AVS'){
          const x=le()/100,y=le()/100;
          if(!current(x)||y>10)return null;
          v='9–15 V';a=amp(x);
          if(y){v+='\n15–20 V';a+='\n'+amp(y)}
        }else{
          const av=key==='AVS',lo=byte()/(av?1:10),hi=le()/1000,y=av?byte():le()/1000;
          if(lo<1||hi<lo||hi>50||!(av?y>0:current(y)))return null;
          v=lo+'–'+volt(hi);a=av?y+' W':amp(y);
        }
        out.push({key,v,a});
      }
      return out;
    }
    const levels=parse(plan);
    if(levels||!pos||pos===fix+pps+priv)return levels;
    // V1.3 also describes a grouped layout with SPR following all PPS entries.
    plan.splice(pos,1);plan.splice(fix+pps+priv,0,'SPR AVS');
    const grouped=parse(plan);
    if(grouped)grouped.splice(pos,0,...grouped.splice(fix+pps+priv,1));
    return grouped;
  }
  function extraLevels(store){
    const list=[];
    for(const bytes of store){
      if(bytes[2]!==17||bytes[3]===14)continue;
      const d=detection(Uint8Array.from(bytes)),p=bytes.slice(4,-2);
      if(!d)continue;
      const add=info=>list.push({key:d.name,icon:d.icon,info});
      if(d.type===5){
        const u=i=>(p[i]+256*p[i+1])/1000;
        for(let i=2,j=1;i<p.length;i+=8,j++)
          add('#'+j+'　'+u(i)+'–'+u(i+2)+' V · '+u(i+6)+'–'+u(i+4)+' A');
      }else if(d.type===6){
        for(const i of [1,2])if(p[i])add((i===1?11:20)+' V · '+p[i]/10+' A');
      }else if(d.type===11){
        const u=i=>(p[i]+256*p[i+1])/1000;
        add(u(0)+'–'+u(2)+' V · '+u(4)+'–'+u(6)+' A · '+d.info);
      }else if(d.type===2&&[5,9,12,20].includes(p[0])){
        add([5,9,12,20].filter(x=>x<=p[0]).join(' / ')+' V（按最高电压换算）');
      }else add(d.info||'支持 · 未提供逐档参数');
    }
    const summary=summaryOf(store);
    if(summary)for(const g of detection(Uint8Array.from(summary)).groups)
      if(['DCP','IP24','QC4','QC4Plus','QC5'].includes(g.icon))list.push({key:g.label,icon:g.icon,info:'支持 · 未提供逐档参数'});
    return list;
  }
  // Retain one CRC-validated response per subtype. A new scan replaces an old batch.
  function collect(store,b){
    if(b[2]===16&&b[1]===6&&valid(b)){store.length=0;return true}
    if(b[2]===18){
      if(!pdLevels(summaryOf(store),b))return false;
      const at=store.findIndex(x=>x[2]===18);
      store[at<0?store.length:at]=Array.from(b.subarray(0,b[1]));
      return true;
    }
    const d=detection(b);
    if(!d)return false;
    if(summaryOf(store)){
      if(d.type!==14)store.length=0;
      else {const at=store.findIndex(x=>x[2]===18);if(at>=0)store.splice(at,1)}
    }
    const i=store.findIndex(a=>a[3]===d.type);
    store[i<0?store.length:i]=Array.from(b.subarray(0,b[1]));
    return true;
  }
  function identify(hardware,software){
    const model=(software===201||software===202)&&[13,14,15].includes(hardware)?'X3':
      software===103||software===110?'X3 SE':'未核对';
    return {model,hardware,software};
  }
  function x3(rev){return identify(rev?.hardware,rev?.software).model==='X3'}
  function sample(b,version=0) {
    if (b.length < 23 || b[2] !== 32) return null;
    const v = new DataView(b.buffer,b.byteOffset,b.byteLength);
    const V = v.getFloat32(3), A = v.getFloat32(7);
    if (!Number.isFinite(V) || !Number.isFinite(A)) return null;
    const mv = p => v.getUint16(p)/1000, t = v.getUint16(19);
    if(b[1]===33||b[1]===34&&version===202){
      if(!valid(b))return null;
      const report=v.getUint32(23).toString(16).padStart(8,'0')+v.getUint32(27).toString(16).padStart(8,'0')+
        (b[1]===34?b[31].toString(16).padStart(2,'0'):'');
      return {V,A,W:V*A,dp:mv(11),dm:mv(13),cc1:mv(15),cc2:mv(17),
        tempRaw:t===10000?null:v.getInt16(19),phonePower:v.getUint16(21)/10,report};
    }
    if(version===201||version===202){
      if(b[1]!==27||b.length<27)return null;
      return {V,A,W:V*A,dp:mv(11),dm:mv(13),cc1:mv(15),cc2:mv(17),
        tempRaw:t===10000?null:v.getInt16(19),phonePower:v.getUint16(21)/10};
    }
    if(version===103||version===110){
      if(b[1]!==27||b.length<27)return null;
      return {V,A,W:V*A,dp:mv(11),dm:mv(13),cc1:mv(15),cc2:null,
        tempRaw:version===103||t===10000?null:v.getInt16(19),
        phonePower:version===103?null:v.getUint16(21)/10};
    }
    return {V,A,W:V*A,dp:mv(11),dm:mv(13),cc1:mv(15),cc2:mv(17),
      tempRaw:t===10000 ? null : t,phonePower:v.getUint16(21)/10};
  }
  function integrate(prev,now,ms) {
    const dt = now.t - prev.t;
    if (dt <= 0 || dt > Math.max(3*ms,250)) return null;
    return {mAh:(prev.A+now.A)*dt/7200, Wh:(prev.W+now.W)*dt/7200000};
  }
  function monitor(type,on,rev){
    const slot=['PD','UFCS','PAIR','BUS'].indexOf(type);
    if(slot<0||slot>1&&!x3(rev)||slot===1&&rev?.software===103)throw Error('该设备未开放此监听通道');
    return frame(3,[Number(!!on),slot]);
  }
  return {summaryOf,pdCounts,pdLevels,extraLevels,queryPD:()=>frame(18,[1]),identify,x3,stabilize,displayReport,realtime,detection,collect,valid,inbound,monitor,vendorId,productId,intervals,crc,hello,claim,start,sample,integrate,
    heartbeat:()=>frame(6,[1]), goodbye:()=>frame(5,[1])};
})();
if(typeof module !== 'undefined') module.exports=Meter;
