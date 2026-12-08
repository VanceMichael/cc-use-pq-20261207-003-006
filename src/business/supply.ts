import {absent,day,fields,integer,label,pattern,period,present,ref,requireValue,selected,sum} from '../core/input.js';
import {ensureOpen,permissions,stationOf} from './directory.js';
import {pathways,type Batch,type BatchEntry,type Certificate,type Check,type Context,type Event,type Intake,type State} from './model.js';

const versionPattern=/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

export function measures(entry:BatchEntry){
  return {
    accepted:sum(entry.intakes.map(r=>r.acceptedKg),'已签收量'),
    held:sum(entry.intakes.map(r=>r.heldKg),'暂挂量')
  };
}

export function instructBatch(state:State,{actor}:Context,raw:unknown):Event[]{
  const v=fields(raw,['id','station','supplier','supplierLot','pathway','sourceRef','expectedKg','month']);
  const value:Batch={
    id:ref(v.id,'供给批次'),
    station:ref(v.station,'站点'),
    supplier:ref(v.supplier,'供应商'),
    supplierLot:ref(v.supplierLot,'供应商批号'),
    pathway:selected(v.pathway,pathways,'来源路线'),
    sourceRef:label(v.sourceRef,'采购凭据'),
    expectedKg:integer(v.expectedKg,1,100_000_000,'计划签收量'),
    month:period(v.month)
  };
  permissions(actor,['receiving'],value.station);
  const station=stationOf(state,value.station);
  ensureOpen(state,value.station,value.month);
  requireValue(value.month>=station.opened.slice(0,7),'station-month','供给月份早于开站');
  absent(state.batches,value.id);
  requireValue(![...state.batches.values()].some(({batch})=>batch.supplier===value.supplier&&
    batch.supplierLot===value.supplierLot),'supplier-lot','该供应商批次已在站点登记',409);
  return [{type:'batch-instructed',value}];
}

export function recordIntake(state:State,{actor,at}:Context,raw:unknown):Event[]{
  const v=fields(raw,['id','batch','day','acceptedKg','heldKg','ticket']);
  const entry=present(state.batches,ref(v.batch,'供给批次'));
  const {batch}=entry;
  permissions(actor,['receiving'],batch.station);
  ensureOpen(state,batch.station,batch.month);
  const station=stationOf(state,batch.station);
  const value:Intake={
    id:ref(v.id,'签收编号'),
    batch:batch.id,
    station:batch.station,
    day:day(v.day),
    acceptedKg:integer(v.acceptedKg,0,batch.expectedKg,'签收量'),
    heldKg:integer(v.heldKg,0,batch.expectedKg,'暂挂量'),
    ticket:label(v.ticket,'磅单')
  };
  requireValue(entry.certificates.length===0,'intake-frozen','证书登记后签收已冻结',409);
  requireValue(value.day.slice(0,7)===batch.month&&value.day>=station.opened&&value.day<=at.slice(0,10),
    'intake-date','签收日期须为已发生的本站业务日');
  requireValue(value.acceptedKg+value.heldKg>0,'intake-blank','至少有签收或暂挂数量');
  for (const other of state.batches.values()){
    requireValue(!other.intakes.some(i=>i.id===value.id||
      (i.station===value.station&&i.ticket===value.ticket)),'intake-duplicate','签收编号或本站磅单已用',409);
  }
  const {accepted,held}=measures(entry);
  requireValue(accepted+held+value.acceptedKg+value.heldKg<=batch.expectedKg,
    'intake-quantity','签收和暂挂累计超过采购计划',409);
  return [{type:'intake-recorded',value}];
}

export function fileCertificate(state:State,{actor,at}:Context,raw:unknown):Event[]{
  const v=fields(raw,['id','batch','issuer','externalId','serial','acceptedKg','coveredKg',
    'intensity','method','methodVersion','evidence']);
  const batch=present(state.batches,ref(v.batch,'供给批次'));
  permissions(actor,['receiving'],batch.batch.station);
  ensureOpen(state,batch.batch.station,batch.batch.month);
  const method=ref(v.method,'核算方法');
  const methodVersion=pattern(v.methodVersion,versionPattern,'方法版本');
  // 证明绑定方法+版本；若该口径已登记，则必须在当前有效且至少适用一个用途
  const registered=state.methods.get(method+'@'+methodVersion);
  if (registered){
    requireValue(registered.validFrom<=at.slice(0,10),'method-period','该方法版本尚未生效',409);
    requireValue(registered.uses.length>0,'method-use','该方法没有适用用途',409);
  }
  const value:Certificate={
    id:ref(v.id,'证书编号'),batch:batch.batch.id,
    issuer:ref(v.issuer,'出证人'),
    externalId:ref(v.externalId,'外部编号'),
    serial:ref(v.serial,'单据流水号'),
    acceptedKg:integer(v.acceptedKg,1,batch.batch.expectedKg,'证书认可量'),
    coveredKg:integer(v.coveredKg,1,batch.batch.expectedKg,'证明覆盖的批次份额'),
    intensity:integer(v.intensity,0,1_000_000,'合成强度指标'),
    method,
    methodVersion,
    evidence:label(v.evidence,'证明材料索引',400)
  };
  absent(state.certificates,value.id);
  for (const other of state.certificates.values()){
    requireValue(!(other.source.issuer===value.issuer&&other.source.externalId===value.externalId)&&
      other.source.serial!==value.serial,'certificate-dup','外部证书或流水号已经登记',409);
  }
  const {accepted}=measures(batch);
  requireValue(value.acceptedKg<=accepted,'certificate-quantity',
    '证书认可量不得超过实际签收量',409);
  requireValue(value.coveredKg<=value.acceptedKg,'certificate-cover',
    '证明覆盖份额不得超过证书认可量',409);
  // 同一实物份额不能被多份证明重复声明：所有证明覆盖份额合计不得超过实际签收
  const alreadyCovered=sum(batch.certificates.map(id=>present(state.certificates,id).source.coveredKg),'已覆盖份额');
  requireValue(alreadyCovered+value.coveredKg<=accepted,'share-overlap',
    '证明覆盖的实物份额与既有证明重叠，合计超过实际签收量',409);
  // 同一方法版本对同一批次只能有一份证明，避免同口径双花
  requireValue(!batch.certificates.some(id=>{
    const other=present(state.certificates,id).source;
    return other.method===value.method&&other.methodVersion===value.methodVersion;
  }),'certificate-method','该方法版本已为本批次登记证明',409);
  return [{type:'certificate-filed',value}];
}

export function checkCertificate(state:State,{actor,at}:Context,raw:unknown):Event[]{
  const v=fields(raw,['certificate','outcome','note']);
  const entry=present(state.certificates,ref(v.certificate,'证书编号'));
  const batch=present(state.batches,entry.source.batch).batch;
  permissions(actor,['reviewer'],batch.station);
  ensureOpen(state,batch.station,batch.month);
  requireValue(!entry.check&&entry.filedBy!==actor.id,'certificate-check',
    '证书已经复核或操作者是原登记者',409);
  const value:Check={
    signer:actor.id,
    at,
    outcome:selected(v.outcome,['approve','reject'],'复核结果'),
    note:label(v.note,'复核依据',400)
  };
  return [{type:'certificate-checked',certificate:entry.source.id,value}];
}

export function releaseBatch(state:State,{actor}:Context,raw:unknown):Event[]{
  const input=fields(raw,['batch'],['certificate']);
  const entry=present(state.batches,ref(input.batch,'供给批次'));
  permissions(actor,['receiving'],entry.batch.station);
  ensureOpen(state,entry.batch.station,entry.batch.month);
  requireValue(entry.certificates.length,'release-state','批次还没有可发布的证明',409);
  const certificateId=input.certificate===undefined?entry.certificates[0]:ref(input.certificate,'证明编号');
  requireValue(entry.certificates.includes(certificateId),'release-state','该证明不属于本批次',409);
  requireValue(!entry.releasedCertificates.includes(certificateId),'release-state',
    '该证明已经发布',409);
  const proof=present(state.certificates,certificateId);
  requireValue(proof.check?.outcome==='approve','release-check',
    '证明要经审核员确认才可以发布',409);
  // 单一证明批次沿用旧事件，多证明批次使用按证明发布的新事件
  if (entry.certificates.length===1){
    return [{type:'batch-released',batch:entry.batch.id,certificate:certificateId}];
  }
  return [{type:'certificate-released',batch:entry.batch.id,certificate:certificateId}];
}

/** 批次层面的共享实物份额账本：所有证明的预留/发放都落到同一物理份额池。 */
export function physicalShareBalance(state:State,batch:string){
  const entry=present(state.batches,batch);
  const {accepted,held}=measures(entry);
  let reservedKg=0;
  let claimedKg=0;
  for (const hold of state.allocations.values()){
    if (hold.releasedNote!==null) continue;
    for (const line of hold.allocation.items){
      if (line.batch!==batch) continue;
      if (hold.claim) claimedKg+=line.kg;
      else reservedKg+=line.kg;
    }
  }
  const committed=reservedKg+claimedKg;
  requireValue(committed<=accepted,'share-negative','批次实物份额账为负',500);
  return {acceptedKg:accepted,heldKg:held,reservedKg,claimedKg,freePhysicalKg:accepted-committed};
}

export interface CertificateBalance {
  certificate:Certificate;
  released:boolean;
  coveredKg:number;
  reservedKg:number;
  claimedKg:number;
  freeKg:number;
}

/** 单份证明口径下的余量（其覆盖份额内、扣除落在该证明上的预留与发放）。 */
export function certificateBalance(state:State,certificateId:string):CertificateBalance{
  const proof=present(state.certificates,certificateId).source;
  const entry=present(state.batches,proof.batch);
  const released=entry.releasedCertificates.includes(certificateId);
  let reservedKg=0;
  let claimedKg=0;
  for (const hold of state.allocations.values()){
    if (hold.releasedNote!==null) continue;
    for (const line of hold.allocation.items){
      if (line.certificate!==certificateId) continue;
      if (hold.claim) claimedKg+=line.kg;
      else reservedKg+=line.kg;
    }
  }
  const freeKg=proof.coveredKg-reservedKg-claimedKg;
  requireValue(freeKg>=0,'balance-negative','证明余量为负',500);
  return {certificate:proof,released,coveredKg:proof.coveredKg,reservedKg,claimedKg,freeKg};
}

/** 批次下所有已发布证明及其余量，候选预览与分配共用同一计算。 */
export function releasedCertificates(state:State,batch:string){
  const entry=present(state.batches,batch);
  return entry.releasedCertificates
    .map(id=>({entry:present(state.certificates,id),balance:certificateBalance(state,id)}))
    .filter(({entry})=>entry.check?.outcome==='approve');
}

export function supplyBalance(state:State,batch:string){
  const entry=present(state.batches,batch);
  const physical=physicalShareBalance(state,batch);
  // 兼容旧视图：单证明时返回该证明；多证明时返回首个已发布证明
  const first=entry.releasedCertificates[0]??null;
  const certificate=first?present(state.certificates,first).source:null;
  const releasedKg=sum(entry.releasedCertificates.map(id=>present(state.certificates,id).source.coveredKg),'已发布覆盖份额');
  const freeKg=sum(entry.releasedCertificates.map(id=>certificateBalance(state,id).freeKg),'可分配余量');
  requireValue(freeKg>=0,'balance-negative','批次权益账为负',500);
  return {
    certificate,
    acceptedKg:physical.acceptedKg,
    heldKg:physical.heldKg,
    releasedKg,
    reservedKg:physical.reservedKg,
    claimedKg:physical.claimedKg,
    freeKg
  };
}

/** 供分配校验：确认某证明在某批次上仍有指定可用量。 */
export function assertCertificateCapacity(state:State,batch:string,certificateId:string,kg:number){
  const entry=present(state.batches,batch);
  requireValue(entry.releasedCertificates.includes(certificateId),'supply-capacity',
    '证明尚未发布，不能用于分配',409);
  const balance=certificateBalance(state,certificateId);
  requireValue(kg<=balance.freeKg,'supply-capacity','该证明可用份额不足',409);
  // 共享实物份额兜底：即使跨多份证明，也不能超签收
  const physical=physicalShareBalance(state,batch);
  requireValue(kg<=physical.freePhysicalKg,'share-capacity','批次共享实物份额不足',409);
  return balance;
}
