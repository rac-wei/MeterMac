// Seal full buffers without stopping the meter. A completed part remains local
// until the user saves it and explicitly releases it or closes the page.
const sealed=new Set();
let partNo=0,packing=Promise.resolve();
function wireKind(list){
  return !list.length?'':list.some(f=>f.channel!==list[0].channel||['PAIR','BUS'].includes(f.channel))?'MIX':list[0].channel;
}
const recordExt=k=>({PD:'rpd',UFCS:'rud',MIX:'mmx'})[k]||'rdb';
function sealPart(rx){
  const part={number:++partNo,points:rows,messages:frames,sys:$('system').checked,title:chartNames()};
  sealed.add(part);
  const container=$('parts'),line=document.createElement('div'),saveBtn=document.createElement('button'),release=document.createElement('button');
  container.hidden=false;
  const label='第 '+part.number+' 段 · '+rows.length+' 点 · '+frames.length+' 条协议消息';
  line.className='tools';saveBtn.textContent='正在整理 '+label;saveBtn.disabled=true;
  release.textContent='移除';release.disabled=true;
  line.appendChild(saveBtn);line.appendChild(release);container.appendChild(line);
  release.onclick=()=>{
    if(!window.confirm('请核对下载文件。移除此段后，本页将不再保留它。'))return;
    line.remove();sealed.delete(part);container.hidden=!sealed.size;
  };
  async function pack(){
    try{
      const k=wireKind(part.messages);
      part.name='MeterMac-part-'+part.number+'-'+Date.now()+'.'+recordExt(k);
      part.blob=await exportSnapshot(part.points,part.messages,[k,part.title,part.sys,'live','archive'],()=>{});
      part.points=part.messages=null;saveBtn.textContent='下载 '+label;
    }catch(e){saveBtn.textContent='重试整理 '+label;}
    saveBtn.disabled=false;
  }
  saveBtn.onclick=async()=>{
    if(!part.blob){saveBtn.disabled=true;return pack()}
    if(await save(part.name,part.blob))release.disabled=false;
  };
  packing=packing.then(pack);
  // Keep integration, rate, trigger, protocol state and the original time origin.
  // No report is shared between parts or sent to the meter here.
  const detections=rows.detected.slice(),scan=rows.scan;rows=new Samples();rows.scan=scan;rows.detected=detections;frames=[];epoch++;blockCache.clear();
  markers=[];hover=null;selected=-1;protoPage=0;peaks={};sums={};
  breaks=pauseMs=missingMs=gaps=0;firstGap=null;protoDirty=dirty=true;
  $('detail').textContent='选择一条消息查看原始字节。';$('focusPacket').hidden=true;
  if(listening)newPD(true);
  if(!recording){prev=null;offset=mAh=Wh=run=0;protoStart=rx}
  buttons();
}
