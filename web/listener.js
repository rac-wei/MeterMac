// The channels share one firmware byte. AUTO only chooses where to listen.
// An 0x03 acknowledgement is not a charging contract.
let serialSums=0,probeKey='',probeStart=0;
let selectedMode='', switching=false, evidence='', poweredSince=null, routeSince=0,
    pdGrace=0, scans=0, wireError='', lastSwitch=0, routeToken=0;
const serialOK=()=>revision?.software===110||P.x3(revision);
function routeText(){
  const node=$('routeNow');
  node.hidden=source==='offline'||mode!=='live';
  if(node.hidden)return;
  node.textContent=wireError?'监听异常':listening?'自动监听中':'等待监听';
  node.title=wireError||'设备一次只转发一路，网页根据表端编号和报文自动选择。';
}
function resetSearch(){
  probeKey='';probeStart=0;poweredSince=null;pdGrace=0;scans=0;serialSums=0;evidence='';routeSince=performance.now();
}
function trackEvent(event,detail=''){
  if(tapping&&capture&&capture.events.length<128)
    capture.events.push({ms:Math.round(performance.now()-origin),event,detail});
}
function releaseListener(){
  routeToken++;switching=false;listening=false;accepted=false;selectedMode='';
  resetSearch();contract.reset();protoDirty=dirty=true;routeText();
}
async function setRoute(choice,wire,why){
  if(mode!=='live'||switching||source==='offline')return false;
  if(['PAIR','BUS'].includes(wire)&&!P.x3(revision)){
    status('本机版本未开放 X3 实验通道。',true);
    return false;
  }
  if(wire==='UFCS'&&revision?.software===103){
    status('V1.03 对应的 D1 镜像未发现此通道的上报路径，仅支持 PD。',true);
    return false;
  }
  const id=session,token=++routeToken,was=listening,old=protocolKind;
  if(!choice&&!was){selectedMode='';resetSearch();buttons();return true}
  if(why!=='auto')resetSearch();
  selectedMode=choice;wireError='';
  if(was&&wire===old&&choice){
    if(choice==='AUTO'&&contract.active)evidence=wire;
    routeText();buttons();return true;
  }
  switching=true;accepted=false;

  routeFrames=0;
  if(choice){
    if(!was){protoStart=performance.now();source='live'}
    protocolKind=wire;listening=true;listenerRun++;
    if(was&&P.x3(revision)){
      // Keep the source PDO table, never join an exchange across a listener gap.
      contract.reset();pdState.pending=null;pdState.summary='已切换监听，等待新请求';
    }else newPD();
    protoPage=0;protoDirty=true;
    routeSince=lastSwitch=performance.now();pdGrace=0;serialSums=0;evidence='';
  }
  buttons();routeText();
  const command=choice?wire:old;
  trackEvent('select',choice?wire:'off');
  try{
    // The firmware replaces the mode on each enable. No stop/start gap or power request.
    await send(P.monitor(command,!!choice,revision));
    if(id!==session||token!==routeToken)return false;
    trackEvent('write-complete',choice?wire:'off');
    switching=false;
    if(!choice)releaseListener();
    if(why!=='auto')status(choice?'自动监听已请求'+(was?'。继续接收测量数据。':'。请接入负载。'):'监听已停止，已有记录保留。');

    buttons();routeText();return true;
  }catch(e){
    if(id!==session||token!==routeToken)return false;
    wireError=String(e.message||e);trackEvent('error',wireError);
    releaseListener();status('监听切换失败，请重新连接电流表。'+wireError,true);buttons();return false;
  }
}
async function selectMode(choice,why='manual'){
  if(mode!=='live'||switching||busy||source==='offline')return false;
  const hint=current?.V>=2&&revision?.software===202&&P.realtime(P.displayReport(current))?.key;
  const keep=serialOK()&&listening&&contract.active&&['PD','UFCS'].includes(protocolKind);
  const wire=choice==='AUTO'?(hint==='PD'?'PD':serialOK()&&['UFCS','VFC'].includes(hint)?'UFCS':keep?protocolKind:'PD'):choice;
  return setRoute(choice,wire,why);
}
function seeWire(kind,d){
  if(!listening||mode!=='live'||selectedMode!=='AUTO'||kind!==protocolKind)return;
  const now=performance.now(),prior=evidence;
  if(kind==='PD'&&d.crcOK&&d.sop){
    if(['Soft_Reset','PR_Swap','Data_Reset'].includes(d.name)){resetSearch();routeSince=now}
    if(d.name==='Source_Capabilities')pdGrace=Math.max(pdGrace,now+650);
    if(['Request','EPR_Request','PPS_Status','PS_RDY','Get_PPS_Status'].includes(d.name))evidence='PD';
  }else if(kind==='UFCS'&&d.serialVerified&&['Soft_Reset','Exit_UFCS_Mode'].includes(d.name))resetSearch();
  else if(kind==='UFCS'&&(d.serialVerified||d.vfc||d.name==='VIVO VFC 候选'))evidence='UFCS';
  // Keep listening after repeated additive frames, without assigning a protocol badge.
  else if(kind==='UFCS'&&d.name==='加和校验帧'&&++serialSums>=2)evidence='serial';
  if(evidence!==prior)routeText();
}
function watchPower(v,t,key=''){
  if(!listening||selectedMode!=='AUTO'||!serialOK()||mode!=='live')return;
  if(v<2){
    if(poweredSince!==null||evidence)resetSearch();
    if(protocolKind!=='PD'&&!switching&&t-lastSwitch>=100)setRoute('AUTO','PD','auto');
    return;
  }
  // A 2.02 report selects the passive input only. It never proves a contract.
  if(key!==probeKey){probeKey=key;probeStart=t}
  let target=key==='PD'?'PD':key==='VFC'||key==='UFCS'?'UFCS':'';
  if(P.x3(revision)){
    // Ignore short SVOOC misclassifications at the start of UFCS / VFC.
    if(['SVOOC','SVOOC1'].includes(key)){if(t-probeStart<1000)return;target='PAIR'}
    if(['SCP','FCP','AFC'].includes(key)&&t-probeStart>=180)target='BUS';
    if(!target&&['PAIR','BUS'].includes(protocolKind)&&t-probeStart>=450)target='PD';
  }
  if(target){
    if(target!==protocolKind&&!busy&&!switching&&t-lastSwitch>=200)setRoute('AUTO',target,'auto');
    return;
  }
  if(poweredSince===null)poweredSince=t;
  if(switching||busy||evidence||contract.active||contract.pending||t-lastSwitch<200)return;
  if(protocolKind==='PD'){
    if(t-Math.max(poweredSince,routeSince)<850)return;
    if(t<pdGrace&&t-Math.max(poweredSince,routeSince)<2300)return;
    setRoute('AUTO','UFCS','auto');
  }else if(scans<2&&t-routeSince>=2500){
    scans++;setRoute('AUTO','PD','auto');
  }
}
