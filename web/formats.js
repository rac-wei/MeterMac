'use strict';
function makeRecords(){
  const pad=(n,l=2)=>String(n).padStart(l,'0');
  function time(t,utc){
    t=Math.round(t);
    const d=utc==null?null:new Date(utc);
    if(d)return d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate())+' '+pad(d.getHours())+':'+pad(d.getMinutes())+':'+pad(d.getSeconds())+'.'+pad(d.getMilliseconds(),3);
    return pad(Math.floor(t/3600000))+':'+pad(Math.floor(t/60000)%60)+':'+pad(Math.floor(t/1000)%60)+'.'+pad(Math.floor(t%1000),3);
  }
  function millis(v){
    if(typeof v==='number')return v;
    const m=/^(\d+):(\d\d):(\d\d)(?:\.(\d+))?$/.exec(v);
    if(m)return +m[1]*3600000 + +m[2]*60000 + +m[3]*1000 + Math.round(Number('0.'+(m[4]||'0'))*1000);
    if(/^\d{4}-\d\d-\d\d/.test(v))return Date.parse(v.replace(' ','T'));
    return NaN;
  }
  function mask(bytes){for(let i=0;i<bytes.length;i++)bytes[i]^=85;return bytes}
  function readReport(s){
    if(s==null||s==='')return;
    if(typeof s!=='string'||!/^[a-f0-9]{16}(?:[a-f0-9]{2})?$/i.test(s))throw Error('实时协议字段格式无效');
    return s.toLowerCase();
  }
  function row(x,system,total){
    return {time:time(x.t,system?x.utc:null),voltage:x.V,current:x.A,power:x.W,
      cc1:x.cc1,cc2:x.cc2,d_plus:x.dp,d_minus:x.dm,temperature:x.tempRaw,phone_power:x.phonePower,meter_report_hex:x.report,
      charge:x.mAh/1000,energy:x.Wh,ed:x.ed??(total?100*x.Wh/total:0),segment:x.run,gap:x.gap,elapsed_ms:x.t,utc_ms:x.utc,interval_ms:x.ms};
  }
  const header='time,voltage,current,power,cc1,cc2,dPlus,dMinus,temperature,phonePower,charge,energy,ed';
  // Assemble bounded text blocks; never build a second array of all samples or a giant JSON string.
  async function fileBlob(rows,frames,kind,title,system,source,format,onProgress,fetchPage=null,snapshot=null){
    const rc=snapshot?.rc??rows.length,fc=snapshot?.fc??frames.length,last=snapshot?snapshot.last:rows.at(-1),total=last?.Wh||0,block=[],parts=[];
    const extended=rows.extended??!!rows.reports?.length;
    let batch;
    const small=!fetchPage&&typeof requestAnimationFrame==='function';
    const binary=format==='archive',encoder=new TextEncoder(),temp={};
    // The first data row carries both titles once. Keep old columns in place.
    const main=typeof title==='string'?title:title.main,aux=typeof title==='string'?'':title.aux;
    const tagged=!binary&&typeof title==='object'&&(main!=='实时测量曲线'||aux);
    const quote=s=>{
      const t=s.replace(/[\r\n]+/g,' ').replace(/^([=+@'\-])/,"'$1");
      return '"'+t.replaceAll('"','""')+'"';
    };
    const titleKeys=tagged?',chart_title,aux_title':'';
    const firstTitles=tagged?','+quote(main)+','+quote(aux):'';
    const tail=i=>!tagged?'':i===0?firstTitles:',,';
    function flush(){
      if(!block.length)return;
      const bytes=encoder.encode(block.join(''));block.length=0;
      parts.push(new Blob([binary?mask(bytes):bytes]));
    }
    async function pause(i,n){
      flush();
      if(onProgress)onProgress(Math.floor(i*100/Math.max(1,n)));
      if(small){
        if(globalThis.scheduler?.yield)await globalThis.scheduler.yield();
        else await new Promise(r=>setTimeout(r,0));
      }
    }
    if(binary){
      const meta={meter_scan:rows.scan,meter_detection:rows.detected?.length?rows.detected:undefined,version:1,created_at:new Date().toISOString(),chartTitle:main,auxTitle:aux||undefined,pollInterval:rows.at(0)?.ms??100,
        source,stats:{total_read:rc,elapsed_time:last?.t||0}};
      const props=kind?{type:'protocol_'+kind.toLowerCase(),protocolType:kind,protoCount:fc,protoRegCount:rc}:{type:'regular_data',count:rc};
      block.push(JSON.stringify({...meta,...props}).slice(0,-1));
      if(kind){
        block.push(',"protocolData":[');
        for(let i=0;i<fc;i++){
          if(fetchPage&&!(i&255))batch=await fetchPage('frames',i);
          const f=fetchPage?batch[i&255]:frames[i];
          block.push(i?',':'',JSON.stringify({channel:f.channel||kind,time:f.time,protocol_data:Array.from(f.raw),record_ms:f.recordMs??null,listener_run:f.listenerRun??null,strict_serial:!!f.strictSerial,voltage:f.V,current:f.A}));
          if(small?(i&255)===255:(i&2047)===2047)await pause(i,rc+fc);
        }
        block.push('],"protocolRegularData":[');
      }else block.push(',"data":[');
    }else if(format==='detail')block.push('\uFEFFsource,segment,utc,elapsed_ms,requested_ms,voltage_V,current_A,power_W,Dplus_V,Dminus_V,CC1_V,CC2_V,temperature_raw,phone_power,charge_mAh,energy_Wh,gap',extended?',meter_report_hex':'',titleKeys,'\r\n');
    else if(format==='protocol'){
      block.push('\uFEFFindex,time,protocol,direction,message,id,revision,voltage,current,hex,note,record_ms,listener_run,pd_crc32_ok,channel',titleKeys,'\r\n');
      for(let i=0;i<fc;i++){
        if(fetchPage&&!(i&255))batch=await fetchPage('frames',i);
        const f=fetchPage?batch[i&255]:frames[i];
        block.push([i+1,/^[0-9:. -]+$/.test(f.time)?f.time:'',Analyzer.label(f),f.direction,f.name,f.id,f.rev,f.V,f.A,f.hex||Array.from(f.raw,x=>x.toString(16).padStart(2,'0')).join(' '),JSON.stringify(f.note||''),f.recordMs??'',f.listenerRun??'',f.channel==='PD'?Number(!!f.crcOK):'',f.channel].join(','),tail(i),'\r\n');
        if(small?(i&255)===255:(i&2047)===2047)await pause(i,fc);
      }
    }else block.push('\uFEFF',header,titleKeys,'\r\n');
    if(format!=='protocol')for(let i=0;i<rc;i++){
      if(fetchPage&&!(i&2047))batch=await fetchPage('rows',i);
      const x=rows.at(i,temp);
      if(binary)block.push(i?',':'',JSON.stringify(row(x,system,total)));
      else if(format==='detail')block.push([source,x.run,x.utc==null?'':new Date(x.utc).toISOString(),x.t,x.ms,x.V,x.A,x.W,x.dp,x.dm,x.cc1,x.cc2,x.tempRaw,x.phonePower,x.mAh,x.Wh,+x.gap].join(','),extended?','+(x.report||''):'',tail(i),'\r\n');
      else block.push([time(x.t,system?x.utc:null),x.V,x.A,x.W,x.cc1,x.cc2,x.dp,x.dm,x.tempRaw,x.phonePower,x.mAh/1000,x.Wh,x.ed??(total?100*x.Wh/total:0)].join(','),tail(i),'\r\n');
      if(small?(i&255)===255:(i&2047)===2047)await pause(i+(binary?fc:0),rc+(binary?fc:0));
    }
    if(binary)block.push(']}');
    flush();
    return new Blob(parts,{type:binary?'application/octet-stream':'text/csv;charset=utf-8'});
  }
  function csvFields(line){
    if(!line.includes('"'))return line.split(',');
    const values=[];let quoted=false,start=0;
    for(let j=0;j<line.length;j++){
      if(line[j]==='"')quoted=!quoted;
      else if(line[j]===','&&!quoted){values.push(line.slice(start,j));start=j+1}
    }
    values.push(line.slice(start));return values;
  }
  function csvTitles(keys,line){
    if(!line||keys.at(-2)!=='chart_title'||keys.at(-1)!=='aux_title')return {};
    const fields=csvFields(line);
    const text=i=>(fields.at(i)||'').replace(/^"|"$/g,'').replaceAll('""','"').replace(/^'(?=[=+@'\-])/,'').slice(0,100);
    return {chartTitle:text(-2),auxTitle:text(-1)};
  }
  function parseCsv(s){
    const lines=s.trim().split(/\r?\n/);
    const keys=lines.shift().split(',').map(k=>k.trim().replace(/^"|"$/g,''));
    const titles=csvTitles(keys,lines[0]);
    if(keys.includes('hex')&&keys.includes('protocol')){
      if(lines.length>100000)throw Error('协议消息超过 10 万条');
      const protocolData=lines.map((line,i)=>{
        // Current exports quote the note. Decode bytes, never trust cached descriptions or CRC flags.
        const parts=line.match(/(?:^|,)(?:"(?:[^"]|"")*"|[^,"]*)(?=,|$)/g);
        if(!parts||parts.length!==keys.length)throw Error('协议 CSV 第 '+(i+2)+' 行列数不符');
        const field=k=>{const j=keys.indexOf(k);return j<0?'':parts[j].replace(/^,/,'').replace(/^"|"$/g,'').trim()};
        const channel=field('channel')||(field('protocol')==='PD'?'PD':['UFCS','VFC','VFC 候选','未分类'].includes(field('protocol'))?'UFCS':'');
        if(!['PD','UFCS','PAIR','BUS'].includes(channel))throw Error('协议 CSV 通道未知');
        const hex=field('hex');
        if(!/^[0-9a-f]{2}(?: [0-9a-f]{2}){0,63}$/i.test(hex))throw Error('协议 CSV 第 '+(i+2)+' 行字节格式异常');
        const time=field('time'),record_ms=number(field('record_ms')),listener_run=number(field('listener_run'));
        if((time&&!Number.isFinite(millis(time)))||(record_ms!=null&&(record_ms<0||record_ms>1e12)))throw Error('协议时间异常');
        return {time,record_ms,listener_run,channel,strict_serial:channel==='UFCS',voltage:field('voltage'),current:field('current'),protocol_data:hex.split(' ').map(x=>parseInt(x,16))};
      });
      return {...titles,protocolType:protocolData.some(x=>x.channel!==protocolData[0].channel)?'MIX':protocolData[0]?.channel,protocolRegularData:[],protocolData};
    }
    if(!keys.includes('voltage')&&!keys.includes('voltage_V'))throw Error('缺少电压列');
    if(lines.length>1048576)throw Error('测量点过多');
    // The legacy 13-column CSV has no interval field. A regular 1 SPS series
    // otherwise gets a 100 ms default and every pair is marked as a break.
    let pollInterval;
    if(keys.includes('time')&&!keys.includes('interval_ms')&&!keys.includes('requested_ms')){
      const col=keys.indexOf('time'),dt=[];
      let previous;
      for(let i=0;i<Math.min(lines.length,129);i++){
        const t=millis(lines[i].split(',')[col]?.replace(/^"|"$/g,''));
        if(t>previous)dt.push(t-previous);
        previous=t;
      }
      if(dt.length>=2&&dt.filter(d=>d>=900&&d<=1100).length>=dt.length*.8)pollInterval=1000;
    }
    return {...titles,lines,keys,pollInterval};
  }
  function readLine(line,keys,i){
    const fields=csvFields(line);
    if(fields.length!==keys.length)throw Error('CSV 第 '+(i+2)+' 行列数不匹配');
    const row=Object.create(null);
    for(let j=0;j<keys.length;j++)row[keys[j]]=fields[j].trim().replace(/^"|"$/g,'');
    return row;
  }
  function combine(a,b){
    if(a.kind)[a,b]=[b,a];
    if(!a.detail||!a.rows.length||!['MIX','PD','UFCS','PAIR','BUS'].includes(b.kind)||!b.packets.length||b.rows.length||a.sim!==b.sim)
      throw Error('请选择同次导出的明细 CSV 和协议 CSV');
    const rows=a.rows;
    let pairs=0,hit=0;
    for(const f of b.packets){
      if(f.recordMs==null||f.V==null||f.A==null)continue;
      pairs++;
      let lo=0,hi=rows.length;
      while(lo<hi){const mid=(lo+hi)>>>1;if(rows.at(mid).t<f.recordMs)lo=mid+1;else hi=mid}
      for(let j=Math.max(0,lo-64);j<Math.min(rows.length,lo+4);j++){
        const r=rows.at(j);
        if(Math.abs(r.t-f.recordMs)<=100&&r.V===f.V&&r.A===f.A){hit++;break}
      }
    }
    // Downsampled curves can legitimately omit the instantaneous snapshot.
    if(!pairs||!hit||(a.rows.at(0).ms===0&&hit/pairs<0.8))
      throw Error('无法核对两份 CSV 的同步样本，请确认来自同一次记录，或分别打开');
    return {...a,kind:b.kind,packets:b.packets,pairNote:' · 同步快照匹配 '+hit+'/'+pairs+'，无曲线时间 '+b.packets.filter(x=>x.recordMs==null).length+' 条'};
  }
  function number(n,otherwise=null){
    if(n==null||n==='')return otherwise;
    if(!['number','string'].includes(typeof n)||!Number.isFinite(+n))throw Error('记录包含非数值字段');
    return +n;
  }
  // Decode saved inputs using the live checks. A screen mark is annotation only.
  function fromDiagnostic(doc){
    if(doc.vid_pid!=='2e3c:af03'||!Array.isArray(doc.reports)||doc.reports.length>(doc.format==='MeterMac-X3-1'?20000:12000))
      throw Error('诊断文件的设备或帧数不符');
    let last=null,prior=-1,skipped=0,run=0,wire='',first=null,vfc=0,ufcs=0,firstUFCS=null;
    const rows=[],packets=[],detected=[];
    for(const r of doc.reports){
      const t=r.ms;
      if(!Number.isFinite(t)||t<0||t<prior||t>3600000)throw Error('诊断时间无效');
      prior=t;
      if(r.report_id!==0||typeof r.hex!=='string'||!/^([0-9a-f]{2} ){0,1023}[0-9a-f]{2}$/i.test(r.hex)){skipped++;continue}
      const b=Uint8Array.from(r.hex.split(' '),x=>parseInt(x,16));
      if(!Meter.valid(b)){skipped++;continue}
      if(b[2]===32){
        const x=Meter.sample(b,doc.revision?.software);
        if(!x){skipped++;continue}
        last=x;
        rows.push({elapsed_ms:t,interval_ms:0,voltage:x.V,current:x.A,power:x.W,
          d_plus:x.dp,d_minus:x.dm,cc1:x.cc1,cc2:x.cc2,temperature:x.tempRaw,phone_power:x.phonePower,meter_report_hex:x.report});
      }else if(b[2]===16||b[2]===17||b[2]===18){
        if(!Meter.collect(detected,b))skipped++;
      }else if(b[2]===48){
        const raw=Analyzer.payload(b);
        if(!raw?.length||raw.length>59){skipped++;continue}
        const channel=Analyzer.channel(raw,r.listener);
        if(!['PD','UFCS','PAIR','BUS'].includes(channel)){skipped++;continue}
        if(wire!==channel){wire=channel;run++}
        if(channel==='UFCS'){
          const d=Analyzer.decode(channel,raw,[],true);
          if(d.vfc){vfc++;if(first==null)first=t}
          if(d.ufcsRequest){ufcs++;if(firstUFCS==null)firstUFCS=t}
        }
        packets.push({channel,time:time(Math.round(t)),record_ms:t,listener_run:run,strict_serial:true,
          protocol_data:Array.from(raw),voltage:last?.V,current:last?.A});
      }
    }
    const kind=packets.some(f=>f.channel!==wire)?'MIX':wire;
    let note=vfc?' · VFC 请求 '+vfc+' 条，首条 '+(first/1000).toFixed(3)+' 秒':'';
    if(ufcs)note+=' · UFCS 请求 '+ufcs+' 条，首条 '+(firstUFCS/1000).toFixed(3)+' 秒';
    if(Number.isFinite(doc.marked_ms)&&doc.marked_ms>=0&&doc.marked_ms<=3600000)
      note+=' · 表头标记 '+(doc.marked_ms/1000).toFixed(3)+' 秒';
    if(skipped)note+=' · 跳过 '+skipped+' 条输入';
    return {protocolType:kind,protocolData:packets,protocolRegularData:rows,data:rows,
      meter_detection:detected,chartTitle:doc.format==='MeterMac-X3-1'?'X3 诊断回放':'X3 SE 诊断回放',diagnosticNote:note};
  }
  function* unpackSteps(bytes,name){
    const isCSV=/\.csv$/i.test(name);
    if(!isCSV&&bytes[0]===0x2e)mask(bytes);
    const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes).trim();
    let obj=isCSV?parseCsv(text):JSON.parse(text);
    if(['MeterMac-X3SE-1','MeterMac-X3-1'].includes(obj?.format))obj=fromDiagnostic(obj);
    const kind=['PAIR','BUS'].includes(obj.protocolType)?obj.protocolType:obj.protocolType==='MIX'?'MIX':obj.protocolType==='UFCS'||obj.type==='protocol_ufcs'||/\.rud$/i.test(name)?'UFCS':
      obj.protocolType==='PD'||obj.type==='protocol_pd'||/\.rpd$/i.test(name)?'PD':'';
    const regular=obj.lines??(kind?obj.protocolRegularData:obj.data)??(Array.isArray(obj)?obj:[]);
    const frames=obj.protocolData||[];
    const rows=new Samples();
    if(Array.isArray(obj.meter_detection)){
      for(const a of obj.meter_detection.slice(0,14)){
        if(Array.isArray(a)&&a.length<=64&&a[1]===a.length&&[17,18].includes(a[2])&&a.every(n=>Number.isInteger(n)&&n>=0&&n<=255))
          Meter.collect(rows.detected,Uint8Array.from(a));
      }
    }
    const scan=obj.meter_scan;
    if(scan&&Meter.summaryOf(rows.detected)){
      const bytes=b=>Array.isArray(b)&&b.length<=64&&b.every(x=>Number.isInteger(x)&&x>=0&&x<256);
      const caps=scan.caps;
      rows.scan={caps:Array.isArray(caps)&&caps.length<=3&&caps.every(bytes)?caps:[]};
      if(bytes(scan.reply)&&scan.reply[0]===85&&scan.reply[2]===18)rows.scan.reply=scan.reply;
      // beta11 saved the last 0x12 reply separately when the old layout failed.
      if(rows.scan.reply&&!rows.detected.some(b=>b[2]===18)&&rows.scan.reply.length===rows.scan.reply[1])
        Meter.collect(rows.detected,Uint8Array.from(rows.scan.reply));
      if(Number.isInteger(scan.attempts)&&scan.attempts>=0&&scan.attempts<=3)rows.scan.attempts=scan.attempts;
    }
    if(!Array.isArray(regular)||!Array.isArray(frames)||(!regular.length&&!frames.length&&!rows.detected.length))throw Error('找不到记录');
    if(regular.length>1048576||frames.length>100000)throw Error('记录过大，请分段导入');
    let prev,base,ah=0,wh=0;
    let simRow=false;
    for(let i=0;i<regular.length;i++){
      if(i&&i%8192===0)yield Math.floor(100*i/regular.length);
      let r=regular[i];
      if(obj.lines){r=readLine(r,obj.keys,i);if(!i)simRow=r.source==='demo'}
      const V=number(r.voltage??r.voltage_V),A=number(r.current??r.current_A);
      if(V===null||A===null)throw Error('第 '+(i+1)+' 个采样点缺失电压或电流');
      const ms=number(r.interval_ms??r.requested_ms??obj.pollInterval,100);
      const raw=millis(r.time);
      if(!i)base=raw;
      const t=number(r.elapsed_ms,Number.isFinite(raw-base)?raw-base:i*ms);
      if(t<0||(prev&&t<prev.t)||!Number.isFinite(t)||t>1e12)throw Error('时间序列异常');
      const utc=number(r.utc_ms,raw>1e11?raw:Date.parse(r.utc)||null);
      if(utc!==null&&Math.abs(utc)>8640000000000000)throw Error('日期异常');
      const item={t,ms,utc,V,A,W:number(r.power??r.power_W,V*A),cc1:number(r.cc1??r.CC1_V),
        cc2:number(r.cc2??r.CC2_V),dp:number(r.d_plus??r.dPlus??r.Dplus_V),dm:number(r.d_minus??r.dMinus??r.Dminus_V),
        tempRaw:number(r.temperature??r.temperature_raw),phonePower:number(r.phone_power??r.phonePower??r.phone_power_pct),
        report:readReport(r.meter_report_hex),run:number(r.segment,1),gap:r.gap===true||r.gap==='1',ed:number(r.ed)};
      if(prev&&prev.run===item.run&&!item.gap){
        const delta=Meter.integrate(prev,item,ms);
        if(delta){ah+=delta.mAh;wh+=delta.Wh}
        else if(item.t!==prev.t)item.gap=true;
      }
      item.mAh=ah=number(r.charge_mAh,number(r.charge,ah/1000)*1000);
      item.Wh=wh=number(r.energy??r.energy_Wh,wh);
      if(!Number.isSafeInteger(item.run)||item.run<1)throw Error('记录段编号无效');
      rows.push(item);prev=item;
    }
    const packets=frames.map(r=>{
      const a=r.protocol_data;
      if(!Array.isArray(a)||a.length>1024||!a.every(n=>Number.isInteger(n)&&n>=0&&n<=255))throw Error('协议字节无效');
      const channel=r.channel||kind;
      if(!['PD','UFCS','PAIR','BUS'].includes(channel)||(kind!=='MIX'&&channel!==kind))throw Error('协议记录通道不符');
      return {channel,recordMs:number(r.record_ms),listenerRun:number(r.listener_run),raw:Uint8Array.from(a),strictSerial:r.strict_serial===true,time:String(r.time||'').slice(0,32),V:number(r.voltage),A:number(r.current)};
    });
    return {rows,packets,kind,pairNote:obj.diagnosticNote||'',detail:!!obj.keys?.includes('elapsed_ms'),title:String(obj.chartTitle||name).slice(0,100),auxTitle:String(obj.auxTitle||'').slice(0,100),sim:simRow||obj.source==='demo'||regular[0]?.source==='demo'||(!obj.chartTitle&&/[-_]demo[-_.]/i.test(name))};
  }
  function unpack(bytes,name){
    const steps=unpackSteps(bytes,name);
    let r=steps.next();while(!r.done)r=steps.next();return r.value;
  }
  // MeterMac detail rows are independent and carry exact cumulative totals and timestamps.
  // Keep at most one decoded slice and a partial line during large browser imports.
  async function readDetail(file,update,head){
    const decoder=new TextDecoder('utf-8',{fatal:true}),rows=new Samples(),keys=head.split(',');
    let pending='',first=true,sim=false,lastTime=-1,titles={};
    for(let offset=0;offset<file.size;offset+=1048576){
      const stop=Math.min(file.size,offset+1048576);
      const chunk=new Uint8Array(await file.slice(offset,stop).arrayBuffer());
      const lines=(pending+decoder.decode(chunk,{stream:stop<file.size})).split(/\r?\n/);
      pending=stop===file.size?'':lines.pop();
      if(pending.length>65536)throw Error('明细行过长');
      for(const line of lines){
        if(first){first=false;continue}
        if(!line.trim())continue;
        if(rows.length>=1048576)throw Error('测量点过多');
        if(!rows.length)titles=csvTitles(keys,line);
        const f=csvFields(line);
        if(f.length!==keys.length)throw Error('明细第 '+(rows.length+2)+' 行列数不符');
        const t=number(f[3]),utc=f[2]?Date.parse(f[2]):null,run=number(f[1]),ms=number(f[4]);
        const V=number(f[5]),A=number(f[6]),mAh=number(f[14]),Wh=number(f[15]);
        if(t==null||t<0||t<lastTime||t>1e12||!Number.isSafeInteger(run)||run<1||ms==null||ms<0||
          (utc!==null&&!Number.isFinite(utc))||V==null||A==null||mAh==null||Wh==null||!['0','1'].includes(f[16]))
          throw Error('明细第 '+(rows.length+2)+' 行时间、累计量或数值无效');
        if(f[0]==='demo')sim=true;
        const gap=f[16]==='1'||(rows.length>0&&run===Math.abs(rows.segment(rows.length-1))&&t-lastTime>Math.max(250,ms*3));
        rows.push({t,utc,ms,V,A,W:number(f[7],V*A),dp:number(f[8]),dm:number(f[9]),cc1:number(f[10]),cc2:number(f[11]),tempRaw:number(f[12]),phonePower:number(f[13]),report:readReport(keys[17]==='meter_report_hex'?f[17]:null),mAh,Wh,run,gap});
        lastTime=t;
      }
      update(Math.floor(stop/file.size*100));
    }
    if(!rows.length)throw Error('找不到记录');
    return {rows,packets:[],title:titles.chartTitle||file.name.slice(0,100),auxTitle:titles.auxTitle,detail:true,sim:sim||(!titles.chartTitle&&/[-_]demo[-_.]/i.test(file.name)),kind:''};
  }
  async function readLocal(file,update){
    if(file.size>=1048576&&/\.csv$/i.test(file.name)&&typeof file.slice==='function'){
      const header=(await file.slice(0,512).text()).split(/\r?\n/)[0];
      if(header.replace(/,chart_title,aux_title$/,'').replace(/,meter_report_hex$/,'')==='source,segment,utc,elapsed_ms,requested_ms,voltage_V,current_A,power_W,Dplus_V,Dminus_V,CC1_V,CC2_V,temperature_raw,phone_power,charge_mAh,energy_Wh,gap')
        return readDetail(file,update,header);
    }
    const steps=unpackSteps(new Uint8Array(await file.arrayBuffer()),file.name);
    for(let r=steps.next();;r=steps.next()){
      if(r.done)return r.value;
      update(r.value);
      if(typeof requestAnimationFrame==='function')await new Promise(resolve=>setTimeout(resolve,0));
    }
  }
  return {mask,unpack,time,millis,fileBlob,combine,readLocal};
}
const Records=makeRecords();
function makeAnalyzer(){
  const pdControl='Reserved GoodCRC GotoMin Accept Reject Ping PS_RDY Get_Source_Cap Get_Sink_Cap DR_Swap PR_Swap VCONN_Swap Wait Soft_Reset Data_Reset Data_Reset_Complete Not_Supported Get_Source_Cap_Extended Get_Status FR_Swap Get_PPS_Status Get_Country_Codes Get_Sink_Cap_Extended Get_Source_Info Get_Revision'.split(' ');
  const pdData='Reserved Source_Capabilities Request BIST Sink_Capabilities Battery_Status Alert Get_Country_Info Enter_USB EPR_Request EPR_Mode Source_Info Revision'.split(' ');
  pdData[15]='Vendor_Defined';
  const pdExtended='Reserved Source_Capabilities_Extended Status Get_Battery_Cap Get_Battery_Status Battery_Capabilities Get_Manufacturer_Info Manufacturer_Info Security_Request Security_Response Firmware_Update_Request Firmware_Update_Response PPS_Status Country_Info Country_Codes Sink_Capabilities_Extended Extended_Control EPR_Source_Capabilities EPR_Sink_Capabilities'.split(' ');
  pdExtended[30]='Vendor_Defined_Extended';
  const ctrl='Ping ACK NCK Accept Soft_Reset Power_Ready Get_Output_Capabilities Get_Source_Info Get_Sink_Info Get_Cable_Info Get_Device_Info Get_Error_Info Detect_Cable_Info Start_Cable_Detect End_Cable_Detect Exit_UFCS_Mode'.split(' ');
  const data='Reserved Output_Capabilities Request Source_Information Sink_Information Cable_Information Device_Information Error_Information Config_Watchdog Refuse Verify_Request Verify_Response'.split(' ');
  data[255]='Test_Request';
  function pdo(w){
    const n=w>>>30,lo=(w>>>10)&1023,hi=(w>>>20)&1023,c=w&1023;
    if(!n)return '固定 '+lo/20+' V · '+c/100+' A';
    if(n===3){
      const sub=w>>>28&3;
      if(sub===0)return 'PPS '+((w>>>8)&255)/10+'–'+((w>>>17)&255)/10+' V · '+(w&127)/20+' A';
      if(sub===1)return 'AVS '+((w>>>8)&255)/10+'–'+((w>>>17)&511)/10+' V · '+(w&255)+' W';
      if(sub===2){
        const a=((w>>>10)&1023)/100,b=(w&1023)/100;
        return 'SPR AVS 9–15 V · '+a+' A'+(b?'，15–20 V · '+b+' A':'');
      }
      return 'APDO '+sub;
    }
    return lo/20+'–'+hi/20+' V · '+(n===1?c/4+' W':c/100+' A');
  }
  // U1 1.10: the UFCS CRC branch has priority over the additive branch.
  function classifySerial(b){
    if(b.length<4)return 'unknown';
    const aa=b[0]===170;
    if(!aa){
      // Documented header-first form. No additive/VFC inference without AA.
      const addr=b[0]>>>5,type=b[1]&7;
      if(addr<1||addr>3||((b[0]&1)<<5|b[1]>>>3)!==1||type>2||
        (type===0&&b.length!==4)||(type===1&&b.length!==5+b[3])||(type===2&&b.length!==6+b[4]))return 'unknown';
    }
    let c=0,sum=0;
    for(const byte of b.subarray(aa?1:0,-1)){
      sum=(sum+byte)&255;c^=byte;
      for(let i=0;i<8;i++)c=((c<<1)^((c&128)?41:0))&255;
    }
    const check=b[b.length-1];
    return c===check?'ufcs':!aa?'unknown':sum===check?'sum':'bad';
  }
  // Cable product types only. Latency encodes a range, not measured length.
  function identity(objects){
    const type=objects[1]>>>27&7,w=objects[4];
    if(type!==3&&type!==4)return null;
    const hex=(v,n=4)=>v.toString(16).toUpperCase().padStart(n,'0');
    const delay=w>>>13&15,amps=w>>>5&3;
    const latency=delay===1?'<10 ns':delay>=2&&delay<=7?((delay-1)*10)+'–'+(delay*10)+' ns':'代码 '+delay;
    return [type===3?'被动型':'主动型','VID '+hex(objects[1]&65535),'PID '+hex(objects[3]>>>16),
      'VDO '+hex(w,8),amps===1?'声明 3 A':amps===2?'声明 5 A':'电流未判定',
      '时延 '+latency,type===3&&delay>=1&&delay<=7?'线长参考约 '+delay+' m':''].filter(Boolean).join(' · ');
  }
  // X3 SE prepends a transport tag. The little-endian PD CRC covers header + payload only.
  function pdCRC(b){
    let crc=0xffffffff;
    for(let i=1;i<b.length-4;i++){
      crc^=b[i];
      for(let bit=0;bit<8;bit++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);
    }
    return (~crc)>>>0;
  }
  function decode(kind,b,caps=[],strictSerial=false){
    const invalid={name:'无法解析',note:'请检查长度和协议类型',id:'—',direction:'—',rev:'—'};
    const v=new DataView(b.buffer,b.byteOffset,b.byteLength);
    if(kind==='PAIR'||kind==='BUS'){
      const base={direction:'—',rev:'—',id:'—'};
      const hex=n=>n.toString(16).padStart(2,'0').toUpperCase();
      if(kind==='PAIR')return b.length===2?
        {...base,name:'双字节对',note:hex(b[0])+' / '+hex(b[1])+' · 含义待实测'}:
        {...base,name:'长度异常',note:'通道 02 预期为 2 字节，仅保留原文'};
      // V2.01: match the same fields as the meter decoder. Outer CRC alone
      // does not establish inner integrity, direction or a completed contract.
      const len=b.length;
      if(len<6&&(b[0]===0x79||b[0]===0x46))
        return {...base,name:'AFC 候选',note:'短帧首字节 '+hex(b[0])+' · 未确认握手'};
      if(len>=6&&[0x0b,0x0c,0x1b,0x1c].includes(b[0])){
        let note='操作 '+hex(b[0])+' · 字段 '+hex(b[1]);
        if(b[0]===0x1b&&b[1]===0xb8&&len>=11)note+=' · 原始值 '+v.getUint16(3)+' / '+v.getUint16(5);
        else if(b[0]===0x1b&&b[1]===0xca&&len>=9)note+=' · 换算值 '+(2950+10*b[3])+' / '+100*b[4];
        else if(b[0]===0x1b&&b[1]===0xba&&b[2]===2&&len>=7)note+=' · 原始值 '+v.getUint16(3);
        return {...base,name:'SCP 候选',note:note+' · 待实测'};
      }
      return {...base,name:'多字节原始帧',note:len+' B · 未确认协议'};
    }
    if(kind==='PD'){
      if(b.length<7)return invalid;
      const h=v.getUint16(1,true),n=h>>>12&7,op=h&31,ext=h>>>15;
      if(b.length!==7+n*4)return {...invalid,note:'报文长度与 PD 头不一致'};
      if(pdCRC(b)!==v.getUint32(b.length-4,true))return {...invalid,name:'CRC32 异常',crcOK:false,note:'已保留原始字节，不用于协商分析'};
      const objects=Array.from({length:n},(_,i)=>v.getUint32(3+4*i,true));
      const name=ext?(pdExtended[op]||'Extended '+op):
        (n?pdData:pdControl)[op]||'PD '+op;
      let note='';
      const cable=(b[0]>>>4)===12;
      let em=null;
      if(cable&&!ext&&op===15&&n>=5&&b.length===7+4*n&&(objects[0]>>>16)===0xff00&&(objects[0]&0x80df)===0x8041){
        em=identity(objects);
        note=em?'Discover Identity ACK · E-Marker · '+em:'Discover Identity ACK · 线缆类型未确认';
      }
      if(!ext&&op===15&&n){
        const vdm=objects[0],svid=(vdm>>>16).toString(16).toUpperCase().padStart(4,'0');
        const cmd=vdm&31,answer=['Request','ACK','NAK','BUSY'][vdm>>>6&3];
        if(!note&&vdm&0x8000)note=((vdm>>>16)===0xff00&&cmd===1?'Discover Identity':'VDM '+cmd)+' '+answer;
        note=(vdm&0x8000?'SVID ':'VID ')+svid+(note?' · '+note:'');
      }
      if(!ext&&n&&(op===1||op===4))note=objects.map(pdo).join(' / ');
      let request=null,ppsStatus=null;
      // Single, four-byte PPSSDB. Never treat subsequent chunks or requests as status.
      if(ext&&op===12&&n===2&&(v.getUint16(3,true)&0x7fff)===4){
        const mv=v.getUint16(5,true),ma=b[7],flag=b[8];
        const volts=mv===65535?null:mv/50,amps=ma===255?null:ma/20;
        ppsStatus={volts,amps,limited:!!(flag&8)};
        note='电源上报 '+(volts==null?'—':volts.toFixed(2))+' V · '+(amps==null?'—':amps.toFixed(2))+' A · '+(ppsStatus.limited?'限流':'恒压');
      }
      // An EPR_Request carries an RDO followed by the requested PDO itself.
      if(!ext&&n&&(op===2||op===9)){
        const w=objects[0],pos=w>>>28,epr=op===9;
        const cap=epr?(n===2&&pos>=1&&pos<=13?objects[1]:null):(n===1&&pos>=1&&pos<=7?caps[pos-1]:null);
        note='对象 '+pos;
        if(cap!=null){
          if(cap>>>28===12&&pos<=7)request={type:'PPS',volts:((w>>>9)&4095)/50,amps:(w&127)/20};
          else if(cap>>>28===14&&pos<=7)request={type:'SPR AVS',volts:((w>>>9)&4095)/40,amps:(w&127)/20};
          else if(epr&&cap>>>28===13&&pos>=8)request={type:'EPR AVS',volts:((w>>>9)&4095)/40,amps:(w&127)/20};
          else if(cap>>>30===0&&((cap>>>10)&1023)>0)request={type:'固定',volts:((cap>>>10)&1023)/20,amps:((w>>>10)&1023)/100};
        }
        if(request){
          note+=' · '+request.type+' '+request.volts+' V · '+request.amps+' A';
          if(request.type==='PPS'){
            // RDO uses 20 mV and 50 mA steps. Their product is in mW.
            request.watts=Math.round(((w>>>9)&4095)*(w&127)/1000);
            note+=' · '+request.watts+' W';
          }
        }
        else if(cap==null)note+=' · 未匹配到供电能力';
      }
      let spec=null;
      if(!ext&&op===12&&n===1){
        const maj=objects[0]>>>28,min=objects[0]>>>24&15;
        if(maj===3&&min<=2&&(h>>>6&3)===2){
          spec=maj+'.'+min;note=(h&256?'供电端':'受电端')+'声明 PD '+spec;
        }
      }
      return {crcOK:true,request,ppsStatus,spec,sop:(b[0]>>>4)===14,src:!!(h&256),name,note,id:h>>>9&7,direction:cable?'SOP′ '+(h&256?'Plug → Port':'Port → Plug'):'SOP '+(h&256?'SRC → SNK':'SNK → SRC'),rev:spec||['1.0','2.0','—','保留'][h>>>6&3],revCode:(h>>>6)&3,objects,em};
    }
    const serial=classifySerial(b);
    if(strictSerial&&b[0]!==170&&serial!=='ufcs')return {...invalid,name:'未知串行帧',note:'无 AA 前导 · 保留原始字节'};
    if(serial==='sum'){
      // The firmware checks 07 03 and uses offsets 3..6 without requiring the exact frame length.
      const candidate=b.length>=8&&b[1]===7&&b[2]===3;
      // X200 Pro + stock adapter, A to C. 07 counts 7 bytes after the length and before the checksum.
      // Bytes 7..8 were zero on all 10 observed requests. Do not infer other variants.
      if(candidate&&b.length===10&&b[7]===0&&b[8]===0&&v.getUint16(5,true)&&v.getUint16(3,true)){
        const mv=v.getUint16(5,true),ma=v.getUint16(3,true);
        return {name:'VIVO VFC 调压请求',id:'—',direction:'—',rev:'—',vfc:{mv,ma},
          note:'请求 '+mv+' mV · '+ma+' mA · 加和通过'};
      }
      return {name:candidate?'VIVO VFC 候选':'加和校验帧',id:'—',direction:'—',rev:'—',
        note:candidate?'推测请求 '+v.getUint16(5,true)+' mV · '+v.getUint16(3,true)+' mA':'未确认子型 · 保留原始字节'};
    }
    if(serial==='bad')return {...invalid,name:'内层校验异常',note:'未通过 UFCS CRC8 或加和校验'};
    const i=b[0]===170?1:0;
    if(b.length<i+4)return invalid;
    const h=v.getUint16(i),type=h&7,op=b[i+2],len=b[i+3],k=i+4;
    if((type===0&&b.length!==i+4)||(type===1&&b.length!==i+5+len)||(type===2&&(b.length<i+6||b.length!==i+6+b[i+4])))return invalid;
    let name=type===0?ctrl[op]:type===1?data[op]:type===2?'Custom_Msg':null,note='';
    if(type===1&&op===1){
      const modes=[];
      for(let a=k;a+8<=k+len;a+=8){
        const step=b[a]&1?50:100;
        modes.push('档位 '+(b[a]>>>4)+' · '+v.getUint16(a+3)/step+'–'+v.getUint16(a+1)/step+' V · '+v.getUint16(a+5)/100+' A');
      }
      note=modes.join(' / ');
    }else if(type===1&&len===8&&[2,3,4].includes(op)){
      note=(op===2?'档位 '+(b[k]>>>4)+' · ':'')+v.getUint16(k+4)/100+' V · '+v.getUint16(k+6)/100+' A';
    }else if(type===2)note='VID 0x'+v.getUint16(i+2).toString(16).padStart(4,'0');
    // Only a CRC-verified 8-byte Request addressed to Source can identify a requested profile.
    const address=h>>>13,serialVerified=serial==='ufcs'&&address>=1&&address<=3&&((h>>>3)&63)===1&&type<=2;
    if(strictSerial&&!serialVerified)return {...invalid,name:'未知串行帧',note:'地址、版本或消息类别保留'};
    let ufcsRequest=null;
    if(serialVerified&&address===1&&type===1&&op===2&&len===8){
      const slot=b[k]>>>4,volts=v.getUint16(k+4)/100,amps=v.getUint16(k+6)/100;
      if(slot&&volts&&amps)ufcsRequest={slot,volts,amps};
    }
    return {serialVerified,ufcsRequest,name:name||'UFCS '+op,note,id:h>>>9&15,direction:['保留','→ Source','→ Sink','→ Cable'][address]||'保留',rev:'V'+(h>>>3&63)};
  }
  function payload(b){return b[2]===48&&b[1]>=5&&b[1]<=b.length?b.slice(3,b[1]-2):null}
  // Classify a late report by its verified wire data, not just the last mode requested.
  function channel(raw,fallback){
    if(fallback==='PAIR'||fallback==='BUS')return fallback;
    if(raw[0]===170||classifySerial(raw)==='ufcs')return 'UFCS';
    if([11,12,14].includes(raw[0]>>>4)&&raw.length>=7&&pdCRC(raw)===new DataView(raw.buffer,raw.byteOffset,raw.byteLength).getUint32(raw.length-4,true))return 'PD';
    return fallback;
  }
  function label(f){
    if(f.channel==='PAIR'||f.channel==='BUS')return f.channel==='PAIR'?'X3 · 02':'X3 · 03';
    if(f.channel==='PD')return 'PD';
    if(f.name==='VIVO VFC 调压请求')return 'VFC';
    if(f.name==='VIVO VFC 候选')return 'VFC 候选';
    if(['未知串行帧','内层校验异常','加和校验帧','无法解析'].includes(f.name))return '未分类';
    return 'UFCS';
  }
  // Preserve only source advertisements, never sink capabilities or requests.
  function scanFrame(raw,d){
    if(!d?.crcOK||!d.src||!d.sop)return null;
    if(d.name==='Source_Capabilities')return {part:-1};
    if(d.name!=='EPR_Source_Capabilities'||raw.length<11)return null;
    const h=raw[3]|raw[4]<<8,size=h&511,part=(h>>11)&15;
    if(h&1024||size<32||size>52||size%4||part>1||!(h&32768))return null;
    const count=Math.min(26,size-part*26);
    if(raw.length!==7+4*Math.ceil((count+2)/4))return null;
    return {part,size,data:raw.slice(5,5+count)};
  }
  function scanMatch(s,packets){
    if(!s||!packets?.length)return null;
    const [fix,pps,pos,priv,epr,avs]=Meter.pdCounts(s);
    if(!fix||priv||fix+pps+!!pos>7||pos>fix+pps||epr+avs>6)return null;
    let ordinary,lo,hi;
    for(const bytes of packets){
      const raw=Uint8Array.from(bytes),d=decode('PD',raw,[],true),part=scanFrame(raw,d);
      if(!part)return null;
      if(part.part===-1)ordinary=d.objects;
      else if(part.part===0)lo=part;
      else hi=part;
    }
    let extended;
    if(lo&&hi&&lo.size===hi.size){
      const buf=Uint8Array.of(...lo.data,...hi.data),dv=new DataView(buf.buffer);
      extended=Array.from({length:buf.length/4},(_,i)=>dv.getUint32(i*4,true)).filter(Boolean);
    }
    function check(words,full){
      if(!words||words.length!==fix+pps+!!pos+(full?epr+avs:0))return null;
      const result=[],max={};
      const amps=x=>x.toFixed(2)+' A';
      for(const w of words){
        const type=w>>>30,sub=w>>>28&3;
        let key,v,a,power;
        if(!type){
          const x=(w>>>10&1023)/20,y=(w&1023)/100;
          if(x<3||!y||y>5||x>48)return null;
          key=x>20?'EPR':'FIX';v=x+' V';a=amps(y);power=x*y;
        }else if(type===3&&sub===2){
          const x=(w>>>10&1023)/100,y=(w&1023)/100;
          if(!x||x>5||y>5)return null;
          key='SPR AVS';v='9–15 V';a=amps(x);
          if(y){v+='\n15–20 V';a+='\n'+amps(y)}
          power=Math.max(x*15,y*20);
        }else if(type===3&&sub<=1){
          const x=(w>>>8&255)/10,y=(w>>>17&(sub?511:255))/10,z=sub?w&255:(w&127)/20;
          if(!x||x>y||!z||(!sub&&z>5))return null;
          key=sub?'AVS':'PPS';v=x+'–'+y+' V';a=sub?z+' W':amps(z);power=sub?z:y*z;
        }else return null;
        max[key]=Math.max(max[key]||0,power);
        result.push({key,v,a});
      }
      const expected=Array(fix).fill('FIX').concat(Array(pps).fill('PPS'));
      if(pos)expected.splice(pos,0,'SPR AVS');
      if(full)expected.push(...Array(epr).fill('EPR'),...Array(avs).fill('AVS'));
      if(result.some((x,i)=>x.key!==expected[i])||result[0]?.v!=='5 V')return null;
      for(const [j,key] of ['FIX','PPS','SPR AVS','EPR','AVS'].entries())
        if(max[key]&&s[8+j]&&Math.abs(s[8+j]-max[key])>=1)return null;
      return result;
    }
    return check(extended,true)||check(ordinary,false);
  }
  return {scanFrame,scanMatch,decode,payload,classifySerial,channel,label};
}
const Analyzer=makeAnalyzer();
