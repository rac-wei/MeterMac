// Passive evidence only. A level, a capability or a Request alone never confirms a contract.
function ufcsInfo(volts,amps){
  const watts=Math.round(Math.round(volts*1000)*Math.round(amps*1000)/1e6);
  return '请求 '+volts+' V / '+amps+' A · '+watts+' W';
}
class Contract{
  constructor(){this.reset()}
  reset(){
    this.active=null;this.pending=null;this.supply=null;this.receiver=null;
    this.low=false;this.unknown=false;this.at=0;
  }
  power(v){
    if(!Number.isFinite(v))return;
    if(v<2&&!this.low){this.reset();this.low=true}
    if(v>=2)this.low=false;
  }
  feed(kind,d,packet,now=performance.now()){
    if(kind==='PD'){
      if(!d.crcOK){this.pending=null;return}
      if(!d.sop)return;
      if(d.spec){if(d.src)this.supply=d.spec;else this.receiver=d.spec;return}
      if(d.name==='Source_Capabilities'&&d.src){
        this.pending=null;return;
      }
      if((d.name==='Request'||d.name==='EPR_Request')&&!d.src){
        this.pending={rq:d.request,rev:d.rev,revCode:d.revCode,accepted:false,time:now};return;
      }
      if(d.name==='Accept'&&d.src&&this.pending){this.pending.accepted=true;return}
      if(d.name==='PS_RDY'&&d.src){
        const p=this.pending;this.pending=null;
        if(!p?.accepted){this.active=null;this.unknown=true;return}
        const rq=p.rq;
        const supply=({'固定':'FIX','PPS':'PPS','SPR AVS':'AVS','EPR AVS':'AVS'})[rq?.type]||'';
        const prefix=supply==='AVS'?rq.type.slice(0,3)+' · ':'';
        this.active={key:'PD',supply,base:p.rev,revCode:p.revCode,
          info:rq?prefix+rq.volts+' V / '+rq.amps+' A'+(supply==='PPS'&&Number.isFinite(rq.watts)?' · '+rq.watts+' W':''):'档位未确认'};
        this.unknown=false;this.at=now;return;
      }
      if(['Soft_Reset','PR_Swap','Data_Reset'].includes(d.name))this.reset();
      if(['Reject','Wait','Not_Supported','DR_Swap','VCONN_Swap'].includes(d.name))this.pending=null;
    }else if(kind==='UFCS'){
      if(d.vfc){
        const {mv,ma}=d.vfc;
        this.pending=null;this.unknown=false;
        this.active={key:'VFC',info:'请求 '+mv/1000+' V / '+ma/1000+' A'};
        this.at=now;return;
      }
      if(d.name==='VIVO VFC 候选'){
        if(this.active?.key==='VFC'&&!this.active.candidate)return;
        this.pending=null;this.active={key:'VFC',candidate:true,info:'候选报文 · 未确认'};this.at=now;return;
      }
      if(!d.serialVerified){this.pending=null;return}
      if(['Soft_Reset','Exit_UFCS_Mode'].includes(d.name)){this.reset();return}
      // A one-direction capture identifies UFCS, but does not prove that power is ready.
      // Use distinct snapshots so later replies cannot change an earlier playback cursor.
      if(this.pending&&(now<this.pending.time||now-this.pending.time>3500))this.pending=null;
      if(d.name==='Request'&&d.direction==='→ Source'){
        this.pending=null;
        if(!d.ufcsRequest)return;
        const {volts,amps}=d.ufcsRequest;
        const info=ufcsInfo(volts,amps);
        this.active={key:'UFCS',phase:'报文识别',info};
        this.pending={time:now,accepted:false,info};
        this.unknown=false;this.at=now;return;
      }
      if(!this.pending||d.direction!=='→ Sink')return;
      if(d.name==='Refuse'){
        this.active={key:'UFCS',phase:'请求被拒',info:this.pending.info};
        this.pending=null;return;
      }
      if(d.name==='Accept'){this.pending.accepted=true;return}
      if(d.name==='Power_Ready'){
        if(this.pending.accepted){
          this.active={key:'UFCS',phase:'供电就绪',info:this.pending.info};this.at=now;
        }
        this.pending=null;
      }
    }
  }
  version(){
    if(this.active?.key!=='PD')return '';
    const {base,revCode}=this.active;
    if(revCode!==2)return (base==='1.0'||base==='2.0')?base:'';
    if(this.supply&&this.receiver)return this.supply===this.receiver?this.supply:'';
    if(this.supply)return '电源 '+this.supply;
    if(this.receiver)return '受电端 '+this.receiver;
    return '';
  }
}
const contract=new Contract();
const historyMarks=[];
let previousBadge='';
function showContract(cursor){
  const offline=mode==='off'&&source==='offline',active=mode==='live'&&listening&&!lost;
  const recent=offline||active;
  let c=recent?contract.active:null;
  const scrub=offline&&cursor&&historyMarks.length;
  let mark=null;
  if(scrub){
    let a=0,b=historyMarks.length;
    while(a<b){const i=(a+b)>>>1;if(historyMarks[i].t<=cursor.t)a=i+1;else b=i}
    mark=historyMarks[a-1];c=cursor.V>=2?mark?.active:null;
  }
  let key=c?.key||'',title=offline?(offlineDemo?'历史样本':'回放末次'):'当前协议';
  let word=c?contract.version():'',info=c?.info||'',state='';
  if(scrub){
    title=offlineDemo?'历史样本':'回放 · 光标处';
    word=c?mark.version:'';
  }
  if(!c){
    state=offline?'未识别':mode!=='live'?'待连接':lost?'信号中断':!listening?'未监听':contract.low?'待接入':contract.pending?'协商中':'待握手';
    info=offline?(scrub?'此处无握手记录':'未找到完整协商'):mode!=='live'?'连接后识别协议':lost?'等待数据恢复':!listening?'等待自动监听':contract.low?'等待接入负载':contract.pending?'等待供电就绪':'请在监听后接入负载';
  }else if(c.candidate)word='候选';
  else if(key==='UFCS')word='';
  else if(key==='VFC')word='报文识别';
  else if(!offline&&contract.pending)title='当前协议 · 协商中';
  if(!c&&active&&typeof protocolKind!=='undefined'&&['PAIR','BUS'].includes(protocolKind)){
    state='采集原始帧';info='通道 '+(protocolKind==='PAIR'?'02':'03')+' · 见协议分析';
  }
  // A 0x20 reading may identify a family even with the 0x30 listener disabled.
  const point=offline?(cursor||current):mode==='live'&&!lost?current:null;
  const raw=point?.report?Meter.realtime(point.report):null;
  const rt=point?.pdHeld?Meter.realtime(Meter.displayReport(point)):raw;
  const panel=$('meterReport');
  let detail='';
  if(raw){
    const hex=raw.hex.toUpperCase();
    detail='表端实时编号　0x'+hex.slice(0,2)+' · '+raw.raw;
    if(rt.pd)detail+='　｜　档位 '+rt.pd.index+' · '+rt.pd.supply+' · '+rt.pd.info;
    if(hex.length===18){
      detail+='　｜　原始字段 '+hex.slice(2,4)+' '+hex.slice(4,6)+' '+hex.slice(6,10)+' '+hex.slice(10,14)+' '+hex.slice(14);
    }else if(rt.key==='PD')detail+='　｜　原始字段　类型与档位 '+hex.slice(2,4)+'　最大功率 '+hex.slice(4,8)+'　请求电压 '+hex.slice(8,12)+'　请求电流 '+hex.slice(12);
  }else if(point&&mode==='live')detail='测量帧未提供实时协议编号，当前协议依据监听报文判断。';
  // Prefer verified exchanges when current. The meter can update while PD forwarding is off.
  const reported=rt?.pd;
  const changed=reported&&(!c?.supply||c.supply!==reported.supply||c.info!==reported.info);
  const fromMeter=rt?.key&&point.V>=2&&(!key||key!==rt.key||c?.candidate||changed);
  if(fromMeter){
    key=rt.key;word='表端上报';
    state=['PD','UFCS','VFC'].includes(key)?'':rt.label;
    info=reported?reported.info:'实时协议 · 0x'+rt.hex.slice(0,2).toUpperCase();
    if(offline&&cursor)title='回放 · 光标处';
  }
  let supply=fromMeter?(reported?.supply||''):c?.supply||'';
  if(key==='UFCS'){
    word='';
    if(fromMeter){
      const h=rt.hex,mv=parseInt(h.slice(10,14),16),ma=parseInt(h.slice(14),16);
      info=h.length===18&&mv>0&&ma>0&&mv<65535&&ma<65535?ufcsInfo(mv/1000,ma/1000):'';
    }
  }
  const uncertain=point?.V>=2&&rt?.hex.length===18&&/^012007/i.test(rt.hex)&&!c?.supply;
  if(uncertain){
    const mv=parseInt(raw.hex.slice(10,14),16),ma=parseInt(raw.hex.slice(14),16);
    const fields=mv>0&&mv<=48000&&ma>0&&ma<=6000?mv/1000+' V / '+ma/1000+' A':'';
    info=fields?'表端字段 '+fields+' · 未确认':'未确认申请值';
    if(fields)detail+='　｜　表端申请字段 '+fields+'（档位索引为零）';
    word='表端模式';supply='FIX';
  }
  if(panel.textContent!==detail){panel.hidden=!detail;panel.textContent=detail}
  const sig=[title,key,supply,info,state,word].join('|');
  if(sig===previousBadge)return;
  previousBadge=sig;
  $('contractTitle').textContent=title;$('contractState').textContent=state;
  $('contractInfo').textContent=info;$('contractVersion').textContent=word;
  $('contractVersion').hidden=!word;$('contractState').hidden=!!key&&!state;
  const art=$('logoMeter');
  art.hidden=!fromMeter||!state||!iconSources[key];
  if(!art.hidden){
    art.src=iconSources[key];art.alt=rt.label;
    $('contractState').hidden=true;
  }
  // Only a precise, unqualified revision may use a versioned PD mark.
  if(key==='PD'){
    const precise=!supply&&/^([12]\.0|3\.[012])$/.test(word);
    const name=precise?'PD'+word.replace('.',''):'PD';
    $('logoPD').src=iconSources[name];$('logoPD').alt=precise?'PD '+word:'PD';
    if(precise)$('contractVersion').hidden=true;
    if(supply==='AVS'){
      const flavor=/^(SPR|EPR) ·/.exec(info)?.[1]||'';
      $('logoAVS').src=iconSources[flavor+'AVS'];
      $('logoAVS').alt=flavor?flavor+' AVS':'AVS';
    }
  }
  $('contract').dataset.protocol=key;
  $('contract').dataset.supply=supply;
  $('modeDivider').hidden=!supply;
  for(const name of ['PD','FIX','AVS','PPS','UFCS','VFC'])$('logo'+name).hidden=name!==key&&name!==supply;
}
