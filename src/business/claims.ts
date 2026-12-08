import {absent,distinct,fields,integer,label,period,present,product,ref,requireValue,sum,vector} from '../core/input.js';
import {agreementAccepts,agreementFor,ensureOpen,permissions} from './directory.js';
import {conversionBetween,convertShare,methodActiveFor} from './methods.js';
import type {Allocation,AllocationLine,Claim,Context,ConversionTrace,Demand,Event,State} from './model.js';
import {assertCertificateCapacity,physicalShareBalance,releasedCertificates} from './supply.js';

export function demandBalance(state:State,id:string){
  const {demand}=present(state.demands,id);
  let reservedKg=0;
  let claimedKg=0;
  for (const entry of state.allocations.values()){
    if (entry.allocation.demand!==id||entry.releasedNote) continue;
    if (entry.claim) claimedKg+=entry.allocation.kg;
    else reservedKg+=entry.allocation.kg;
  }
  const freeKg=demand.kg-reservedKg-claimedKg;
  requireValue(freeKg>=0,'demand-negative','需求剩余变为负数',500);
  return {reservedKg,claimedKg,freeKg};
}

export function placeDemand(state:State,{actor}:Context,raw:unknown):Event[]{
  const v=fields(raw,['id','agreement','station','month','kg','memo']);
  const value:Demand={
    id:ref(v.id,'需求号'),
    agreement:ref(v.agreement,'协议号'),
    station:ref(v.station,'作业站点'),
    month:period(v.month),
    kg:integer(v.kg,1,100_000_000,'申请量'),
    memo:label(v.memo,'用途说明',400)
  };
  const agreement=agreementFor(state,value.agreement,value.station,value.month);
  permissions(actor,['client','planner'],value.station,agreement.customer);
  ensureOpen(state,value.station,value.month);
  absent(state.demands,value.id);
  const prior=[...state.demands.values()].filter(({demand})=>demand.agreement===value.agreement&&demand.month===value.month);
  const used=sum(prior.map(x=>x.demand.kg),'协议申请量');
  requireValue(used+value.kg<=agreement.maxKilograms,'demand-quota','该协议月份申请量超过上限',409);
  return [{type:'demand-placed',value}];
}

interface RequestedLine {
  batch:string;
  certificate:string;
  kg:number;
  method:string;
  methodVersion:string;
  conversion:ConversionTrace|null;
}

export function reserve(state:State,{actor,at}:Context,raw:unknown):Event[]{
  const v=fields(raw,['id','demand','items'],['method','methodVersion']);
  const id=ref(v.id,'占用编号');
  absent(state.allocations,id);
  const {demand}=present(state.demands,ref(v.demand,'需求号'));
  permissions(actor,['planner'],demand.station);
  ensureOpen(state,demand.station,demand.month);
  const agreement=agreementFor(state,demand.agreement,demand.station,demand.month);
  const onDay=at.slice(0,10);

  const requested=distinct(vector(v.items,1,100,value=>{
    const item=fields(value,['batch','certificate','kg']);
    return {
      batch:ref(item.batch,'供给批次'),
      certificate:ref(item.certificate,'证明编号'),
      kg:integer(item.kg,1,100_000_000,'本次占用')
    };
  }),item=>item.batch+'|'+item.certificate);

  // 先解析每行证明，确定其方法口径；同一笔多批申请只能落在同一可比较口径上
  const resolved:RequestedLine[]=requested.map(line=>{
    const batchEntry=present(state.batches,line.batch);
    requireValue(batchEntry.batch.station===demand.station&&batchEntry.batch.month===demand.month,
      'supply-scope','批次须与需求在相同站点与月份');
    requireValue(agreement.pathways.includes(batchEntry.batch.pathway),'supply-path','协议不接受该来源路线');
    const proofEntry=present(state.certificates,line.certificate);
    requireValue(proofEntry.source.batch===line.batch,'supply-certificate','证明不属于该批次',409);
    requireValue(batchEntry.releasedCertificates.includes(line.certificate),'supply-capacity',
      '证明尚未发布，不能用于分配',409);
    requireValue(proofEntry.check?.outcome==='approve','supply-capacity','证明未经复核通过',409);
    requireValue(proofEntry.source.intensity<=agreement.maxIntensity,'supply-intensity',
      '该证明的强度超过协议阈值');
    return {
      ...line,
      method:proofEntry.source.method,
      methodVersion:proofEntry.source.methodVersion,
      conversion:null
    };
  });

  // 口径键：显式指定目标方法（折算场景）时以目标口径为准，否则以证明自身口径为准
  const hasMethod=Object.hasOwn(v,'method');
  const hasVersion=Object.hasOwn(v,'methodVersion');
  requireValue(hasMethod===hasVersion,'conversion-input','折算须同时给出目标方法与版本');
  const targetMethod=hasMethod?ref(v.method,'目标核算方法'):null;
  const targetVersion=hasVersion?ref(v.methodVersion,'目标方法版本'):null;

  let caliberMethod:string;
  let caliberVersion:string;
  if (targetMethod&&targetVersion){
    requireValue(agreement.conversionsAllowed,'conversion-forbidden','协议未明确允许口径折算',409);
    const target=present(state.methods,targetMethod+'@'+targetVersion);
    requireValue(methodActiveFor(target,agreement.purpose,onDay),'conversion-method',
      '目标方法版本对该用途当前不可用',409);
    requireValue(agreementAccepts(state,agreement,targetMethod,targetVersion,onDay),
      'conversion-method','协议不认可目标核算方法',409);
    caliberMethod=targetMethod;
    caliberVersion=targetVersion;
  } else {
    caliberMethod=resolved[0].method;
    caliberVersion=resolved[0].methodVersion;
    // 不折算：所有行必须是同一方法+版本，禁止逐行择优拼接不兼容候选
    requireValue(resolved.every(line=>line.method===caliberMethod&&line.methodVersion===caliberVersion),
      'mixed-caliber','多批申请只能使用同一可比较口径，不能拼接不同方法或版本的候选',409);
    requireValue(agreementAccepts(state,agreement,caliberMethod,caliberVersion,onDay),
      'agreement-method','协议不认可该核算方法或该版本当前已停用',409);
  }

  // 先做需求总量校验，避免用供给侧错误掩盖超额申请
  const requestedTotal=sum(resolved.map(line=>line.kg),'占用量');
  requireValue(requestedTotal<=demandBalance(state,demand.id).freeKg,
    'demand-covered','占用量超过该需求当前未分配量',409);

  const items:AllocationLine[]=resolved.map(line=>{
    let conversion:ConversionTrace|null=null;
    let physicalKg=line.kg;
    if (targetMethod&&targetVersion&&
      !(line.method===targetMethod&&line.methodVersion===targetVersion)){
      const rule=conversionBetween(state,line.method,line.methodVersion,targetMethod,targetVersion,onDay);
      requireValue(rule,'conversion-rule','找不到在当日有效、可核对的转换依据',409);
      conversion=convertShare(rule,line.kg);
      physicalKg=line.kg; // 预留的底层物理份额始终是来源口径的实物 kg，折算不改变实物占用
    }
    // 协议期间签收窗口校验（沿用基础协议规则）
    const batchEntry=present(state.batches,line.batch);
    const weightInWindow=sum(batchEntry.intakes.filter(i=>i.day>=agreement.validFrom&&i.day<=agreement.validThrough)
      .map(i=>i.acceptedKg),'协议期间签收量');
    const accepted=sum(batchEntry.intakes.map(i=>i.acceptedKg),'签收量');
    requireValue(weightInWindow>=accepted,'supply-days',
      '本站基础协议只分配全部签收日在有效期内的批次');
    // 真正预留底层共享份额与该证明口径余量
    assertCertificateCapacity(state,line.batch,line.certificate,physicalKg);
    return {
      batch:line.batch,
      certificate:line.certificate,
      kg:physicalKg,
      method:caliberMethod,
      methodVersion:caliberVersion,
      conversion
    };
  });

  const kg=sum(items.map(line=>line.kg),'占用量');
  requireValue(kg<=demandBalance(state,demand.id).freeKg,'demand-covered','占用量超过该需求当前未分配量',409);
  // 共享实物份额最终兜底
  for (const batchId of new Set(items.map(i=>i.batch))){
    const need=sum(items.filter(i=>i.batch===batchId).map(i=>i.kg),'批次占用');
    requireValue(need<=physicalShareBalance(state,batchId).freePhysicalKg,
      'share-capacity','批次共享实物份额不足',409);
  }
  const value:Allocation={id,demand:demand.id,station:demand.station,kg,
    method:caliberMethod,methodVersion:caliberVersion,items};
  return [{type:'allocation-reserved',value}];
}

export function release(state:State,{actor}:Context,raw:unknown):Event[]{
  const v=fields(raw,['allocation','note']);
  const id=ref(v.allocation,'占用编号');
  const current=present(state.allocations,id);
  permissions(actor,['planner'],current.allocation.station);
  const {demand}=present(state.demands,current.allocation.demand);
  ensureOpen(state,demand.station,demand.month);
  requireValue(!current.claim&&current.releasedNote===null,'allocate-release',
    '已发放或已释放的占用不能再次释放',409);
  return [{type:'allocation-released',allocation:id,note:label(v.note,'释放原因',400)}];
}

export function issueClaim(state:State,{actor}:Context,raw:unknown):Event[]{
  const v=fields(raw,['id','allocation']);
  const id=ref(v.id,'凭证号');
  absent(state.claims,id);
  const hold=present(state.allocations,ref(v.allocation,'占用编号'));
  const {allocation}=hold;
  permissions(actor,['reviewer'],allocation.station);
  const {demand}=present(state.demands,allocation.demand);
  ensureOpen(state,demand.station,demand.month);
  const agreement=agreementFor(state,demand.agreement,demand.station,demand.month);
  requireValue(!hold.claim&&hold.releasedNote===null,'claim-state','待确认的有效占用才可发放',409);
  requireValue(hold.by!==actor.id,'claim-owner','发放与占用需要不同的经办角色',403);
  // 占用已锁定单一可比较口径，发放时再确认一次，避免账单条目口径含糊
  requireValue(allocation.items.every(item=>
    item.method===allocation.method&&item.methodVersion===allocation.methodVersion),
    'mixed-caliber','凭证明细必须使用同一可比较口径',500);
  const lines=allocation.items.map(item=>{
    const current=present(state.certificates,item.certificate);
    requireValue(current.check?.outcome==='approve','claim-proof','证明尚未复核',409);
    return {
      batch:item.batch,
      certificate:item.certificate,
      kg:item.kg,
      intensity:current.source.intensity,
      method:item.method,
      methodVersion:item.methodVersion,
      conversion:item.conversion,
      evidence:current.source.evidence
    };
  });
  const value:Claim={
    id,allocation:allocation.id,demand:demand.id,station:demand.station,month:demand.month,
    agreement:agreement.id,customer:agreement.customer,purpose:agreement.purpose,
    kg:allocation.kg,centsPerKilogram:agreement.centsPerKilogram,
    dueCents:product(allocation.kg,agreement.centsPerKilogram,'权益费用'),lines
  };
  return [{type:'claim-issued',value}];
}

/** 候选预览辅助：列出某需求下每个批次每份可用证明（方法+版本）及限制。 */
export function certificateCandidates(state:State,demandId:string,onDay:string){
  const {demand}=present(state.demands,demandId);
  const agreement=agreementFor(state,demand.agreement,demand.station,demand.month);
  const rows:Array<{
    batch:string;certificate:string;method:string;methodVersion:string;
    intensity:number;freeKg:number;acceptedByAgreement:boolean;active:boolean;reasons:string[];
  }>=[];
  for (const batchEntry of state.batches.values()){
    if (batchEntry.batch.station!==demand.station||batchEntry.batch.month!==demand.month) continue;
    const pathwayOk=agreement.pathways.includes(batchEntry.batch.pathway);
    const accepted=sum(batchEntry.intakes.map(i=>i.acceptedKg),'签收量');
    const within=sum(batchEntry.intakes.filter(i=>i.day>=agreement.validFrom&&i.day<=agreement.validThrough)
      .map(i=>i.acceptedKg),'协议期间签收量');
    const windowOk=within>=accepted;
    for (const {entry,balance} of releasedCertificates(state,batchEntry.batch.id)){
      const reasons:string[]=[];
      const proof=entry.source;
      if (!pathwayOk) reasons.push('pathway-not-in-agreement');
      if (proof.intensity>agreement.maxIntensity) reasons.push('intensity-above-limit');
      if (!windowOk) reasons.push('accepted-outside-agreement');
      const acceptedByAgreement=agreementAccepts(state,agreement,proof.method,proof.methodVersion,onDay);
      if (!acceptedByAgreement) reasons.push('method-not-accepted');
      const method=state.methods.get(proof.method+'@'+proof.methodVersion);
      const active=!!method&&methodActiveFor(method,agreement.purpose,onDay);
      if (!active) reasons.push('method-inactive');
      if (balance.freeKg===0) reasons.push('all-allocated');
      rows.push({
        batch:batchEntry.batch.id,
        certificate:proof.id,
        method:proof.method,
        methodVersion:proof.methodVersion,
        intensity:proof.intensity,
        freeKg:balance.freeKg,
        acceptedByAgreement,
        active,
        reasons
      });
    }
  }
  return rows;
}
