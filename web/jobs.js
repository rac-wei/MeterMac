// Both workers live inside the offline HTML. Only the page can request permission.
function localWorker(source,name){
  const url=URL.createObjectURL(new Blob([source],{type:'text/javascript'}));
  try{return new Worker(url,{name})}finally{URL.revokeObjectURL(url)}
}
function hidReader(){
  let port,pulse,writing=false,closing=false,seq=0;
  const failure=e=>postMessage({fault:String(e.message||e)});
  async function beat(report){
    if(writing||closing)return;
    writing=true;
    try{await port.sendReport(0,report)}catch(e){if(!closing)failure(e)}
    finally{writing=false}
  }
  self.onmessage=async({data:m})=>{
    const {id,op}=m;
    try{
      if(op==='open'){
        const list=(await navigator.hid.getDevices()).filter(d=>d.vendorId===m.vendorId&&d.productId===m.productId&&sizes(d.collections).includes(64));
        if(list.length!==1||list[0].productName!==m.productName)throw Error('未找到唯一的已授权接口');
        port=list[0];
        await port.open();
        port.oninputreport=e=>{
          if(closing)return;
          const t=performance.now(),at=Number.isFinite(e.timeStamp)&&e.timeStamp>0&&e.timeStamp<=t?e.timeStamp:t;
          const data=new Uint8Array(e.data.buffer,e.data.byteOffset,e.data.byteLength).slice();
          postMessage({seq:++seq,reportId:e.reportId,bytes:data,at:performance.timeOrigin+at,utc:Date.now()-Math.round(t-at)},[data.buffer]);
        };
        navigator.hid.addEventListener('disconnect',e=>{if(e.device===port&&!closing)failure('电流表已拔出')});
      }else if(op==='send'){
        if(m.buf[2]===5)clearInterval(pulse);
        await port.sendReport(0,m.buf);
        if(m.buf[2]===255&&!pulse)pulse=setInterval(()=>beat(m.beat),1000);
      }else if(op==='close'){
        closing=true;clearInterval(pulse);
        if(port?.opened){port.oninputreport=null;await port.close()}
      }
      // A flush reply follows all reports already received by this worker.
      postMessage({id});
    }catch(e){postMessage({id,error:String(e.message||e)})}
  };
}
async function backgroundHid(selected,sessionId){
  if(typeof Worker!=='function'||selected.opened||!Number.isFinite(performance.timeOrigin))return selected;
  let worker,serial=0,previous=0,failed=false;
  const waiting=new Map();
  function halt(reason){
    failed=true;worker?.terminate();
    for(const p of waiting.values()){clearTimeout(p.timer);p.reject(Error(reason))}
    waiting.clear();
  }
  function request(op,args={}){
    if(failed)return Promise.reject(Error('读取线程已结束'));
    const id=++serial;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{waiting.delete(id);reject(Error(op+' 超时'))},op==='open'?2200:4000);
      waiting.set(id,{resolve,reject,timer});
      worker.postMessage({id,op,...args});
    });
  }
  const proxy={
    background:true,opened:false,selected,oninputreport:null,
    sendReport:(_,buf)=>request('send',{buf,beat:buf[2]===255?beat:undefined}),
    flush:()=>request('flush'),
    async close(){try{if(!failed)await request('close')}finally{proxy.opened=false;halt('已关闭')}}
  };
  const beat=new Uint8Array(64);beat.set(P.heartbeat());
  function fatal(reason){
    halt(reason);
    if(proxy.opened&&session===sessionId)closeMeter('独立读取中断 · '+reason);
  }
  try{
    worker=localWorker(sizes.toString()+';('+hidReader.toString()+')()','MeterMac HID');
    worker.onerror=e=>{e.preventDefault?.();fatal(e.message||'无法启动')};
    worker.onmessageerror=()=>fatal('消息传递失败');
    worker.onmessage=({data:m})=>{
      if(m.fault){fatal(m.fault);return}
      if(m.seq){
        if(session!==sessionId)return;
        if(m.seq!==previous+1)status('接收队列序号间断，请检查记录。',true);
        previous=m.seq;
        proxy.oninputreport?.({reportId:m.reportId,data:new DataView(m.bytes.buffer),timeStamp:m.at-performance.timeOrigin,utc:m.utc});
        return;
      }
      const p=waiting.get(m.id);
      if(!p)return;
      clearTimeout(p.timer);waiting.delete(m.id);
      if(m.error)p.reject(Error(m.error));else p.resolve();
    };
    await request('open',{...filter,productName:selected.productName});
    proxy.opened=true;return proxy;
  }catch(e){
    halt('回退');return selected;
  }
}

// Export worker asks for a bounded copy of one page at a time. A live page's
// ArrayBuffer must never be transferred because that would detach the recorder.
function writer(){
  let resume;
  const take=(kind,index)=>new Promise(resolve=>{resume=resolve;postMessage({kind,index})});
  self.onmessage=async({data:m})=>{
    if(m.chunk){resume(m.chunk);return}
    try{
      const pages=new Samples();pages.length=m.rc;
      const view={extended:m.extended,detected:m.detected,scan:m.scan,length:m.rc,at(i,temp){
        if(i===-1)return m.last;
        if(i===0&&!pages.pages[0])return m.first;
        return pages.at(i,temp);
      }};
      const frames={length:m.fc};
      async function fetchPage(kind,i){
        let chunk=await take(kind,i);
        if(kind==='rows'){
          const n=i>>>11;
          if(n)pages.pages[n-1]=pages.reports[n-1]=null;
          pages.reports[n]=chunk.reports;chunk=chunk.values;
          pages.pages[n]=chunk;
        }
        return chunk;
      }
      const blob=await Records.fileBlob(view,frames,...m.options,null,fetchPage);
      postMessage({blob});
    }catch(e){postMessage({error:String(e.message||e)})}
  };
}
async function exportSnapshot(points,messages,options,progress,start=0,end=points.length){
  const rc=end-start,fc=messages.length;
  const last=rc?points.at(end-1):undefined,first=rc?points.at(start):undefined;
  const extended=!!points.reports?.length,detected=points.detected?.slice();
  const scan=points.scan;
  const view={extended,detected,scan,length:rc,at:(i,tmp)=>points.at(start+i,tmp)};
  const fallback=()=>Records.fileBlob(view,messages,...options,progress,null,{rc,fc,last,first});
  if(typeof Worker!=='function')return fallback();
  const source=[Samples,present,makeRecords,makeAnalyzer].map(f=>f.toString()).join('\n')+
    '\nconst Records=makeRecords(),Analyzer=makeAnalyzer();('+writer.toString()+')();';
  let worker;
  try{
    worker=localWorker(source,'MeterMac export');
    return await new Promise((resolve,reject)=>{
      worker.onerror=e=>{e.preventDefault?.();reject(Error(e.message||'无法启动导出线程'))};
      worker.onmessageerror=()=>reject(Error('导出线程消息异常'));
      worker.onmessage=({data:m})=>{
        try{
          if(m.error)throw Error(m.error);
          if(m.blob){resolve(m.blob);return}
          const i=m.index;
          if(m.kind==='rows'){
            // A visible interval can start in the middle of a physical page.
            const pos=start+i,offset=pos&2047,count=Math.min(2048,rc-i);
            const chunk=new Float64Array(count*16);
            const n=Math.min(count,2048-offset);
            chunk.set(points.pages[pos>>>11].subarray(offset*16,(offset+n)*16));
            if(n<count)chunk.set(points.pages[(pos>>>11)+1].subarray(0,(count-n)*16),n*16);
            let reports;
            if(extended){
              reports=new Array(count);
              for(let j=0;j<count;j++)reports[j]=points.reports[(pos+j)>>>11]?.[(pos+j)&2047];
            }
            worker.postMessage({chunk:{values:chunk,reports}},[chunk.buffer]);
          }else{
            worker.postMessage({chunk:messages.slice(i,Math.min(i+256,fc))});
          }
          const n=['archive','protocol'].includes(options[4])?fc:0;
          progress(Math.floor((m.kind==='rows'?n+i:i)*100/Math.max(1,n+(options[4]==='protocol'?0:rc))));
        }catch(e){reject(e)}
      };
      worker.postMessage({rc,fc,last,first,options,extended,detected,scan});
    });
  }catch(e){

    worker?.terminate();return fallback();
  }finally{worker?.terminate()}
}
