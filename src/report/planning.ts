import {ordered,present,product,sum} from '../core/input.js';
import {demandBalance} from '../business/claims.js';
import {agreementFor,permissions} from '../business/directory.js';
import type {Actor,State} from '../business/model.js';
import {physicalShareBalance,supplyBalance} from '../business/supply.js';

interface Row {
  batch:string;
  certificate:string;
  pathway:string;
  method:string;
  methodVersion:string;
  intensity:number;
  coveredKg:number;
  freeKg:number;
  freePhysicalKg:number;
  available:number;
  reasons:string[];
}

function monthEnd(month:string){
  const [year,mm]=month.split('-').map(Number);
  const last=new Date(Date.UTC(year,mm,0)).getUTCDate();
  return month+'-'+String(last).padStart(2,'0');
}

export function allocationCandidates(state:State,user:Actor,id:string){
  const {demand}=present(state.demands,id);
  permissions(user,['planner','administrator','reviewer'],demand.station);
  const agreement=agreementFor(state,demand.agreement,demand.station,demand.month);
  const current=demandBalance(state,id);
  const monthClosed=[...state.statements.values()].some(s=>s.statement.station===demand.station&&s.statement.month===demand.month);
  // 以月末判断方法在该业务月的有效性（月中换版/停用据此反映）
  const onDay=monthEnd(demand.month);

  const rows:Row[]=[];
  for (const entry of state.batches.values()){
    if (entry.batch.station!==demand.station||entry.batch.month!==demand.month) continue;
    const balance=supplyBalance(state,entry.batch.id);
    const physical=physicalShareBalance(state,entry.batch.id);
    const accepted=sum(entry.intakes.map(i=>i.acceptedKg),'签收量');
    const within=sum(entry.intakes.filter(i=>i.day>=agreement.validFrom&&i.day<=agreement.validThrough)
      .map(i=>i.acceptedKg),'协议期间签收量');
    for (const certId of entry.releasedCertificates){
      const certEntry=present(state.certificates,certId);
      const proof=certEntry.source;
      const reasons:string[]=[];
      if (!agreement.pathways.includes(entry.batch.pathway)) reasons.push('pathway-not-in-agreement');
      if (proof.intensity>agreement.maxIntensity) reasons.push('intensity-above-limit');
      if (accepted>within) reasons.push('accepted-outside-agreement');
      if (agreement.acceptedMethods.length&&!agreement.acceptedMethods.includes(proof.method))
        reasons.push('method-not-accepted');
      const method=state.methods.get(proof.method+'@'+proof.methodVersion);
      const active=!!method&&method.uses.includes(agreement.purpose)&&
        method.validFrom<=onDay&&onDay<=method.validThrough&&
        !method.retired.some(r=>r.use===agreement.purpose&&onDay>=r.retiredAt);
      if (!active) reasons.push('method-inactive');
      // 该证明口径余量
      let certFree=proof.coveredKg;
      for (const hold of state.allocations.values()){
        if (hold.releasedNote!==null) continue;
        for (const line of hold.allocation.items){
          if (line.certificate===certId) certFree-=line.kg;
        }
      }
      if (certFree<=0) reasons.push('all-allocated');
      const freeKg=Math.max(0,certFree);
      rows.push({
        batch:entry.batch.id,
        certificate:proof.id,
        pathway:entry.batch.pathway,
        method:proof.method,
        methodVersion:proof.methodVersion,
        intensity:proof.intensity,
        coveredKg:proof.coveredKg,
        freeKg,
        freePhysicalKg:physical.freePhysicalKg,
        available:reasons.length?0:Math.min(freeKg,physical.freePhysicalKg),
        reasons
      });
    }
  }
  rows.sort((a,b)=>Number(b.available>0)-Number(a.available>0)||
    ordered(a.method,b.method)||ordered(a.methodVersion,b.methodVersion)||ordered(a.batch,b.batch));

  // 按可比较口径（方法+版本）分组：同一口径内可跨批拼，不同口径不可混拼。
  // 只有对该协议真正可用的证明才进入口径分组；不可用证明仍保留在 rows 中并附原因。
  const caliberMap=new Map<string,{method:string;methodVersion:string;rows:Row[];availableKg:number}>();
  for (const row of rows){
    if (row.reasons.length) continue;
    const key=row.method+'@'+row.methodVersion;
    const group=caliberMap.get(key)??{method:row.method,methodVersion:row.methodVersion,rows:[],availableKg:0};
    group.rows.push(row);
    group.availableKg=sum([group.availableKg,row.available],'口径可用量');
    caliberMap.set(key,group);
  }
  const calibers=[...caliberMap.values()]
    .sort((a,b)=>ordered(a.method,b.method)||ordered(a.methodVersion,b.methodVersion))
    .map(group=>({
      method:group.method,
      methodVersion:group.methodVersion,
      conversionsAllowed:agreement.conversionsAllowed,
      availableKg:monthClosed?0:group.availableKg,
      maxCoverageKg:monthClosed?0:Math.min(group.availableKg,current.freeKg),
      batches:group.rows.map(r=>r.batch)
    }));

  const pool=monthClosed?0:sum(rows.map(row=>row.available),'所有可用供给');
  // 单一可比较口径下能覆盖的最大量（不能跨口径相加）
  const maxSingleCaliber=calibers.reduce((m,c)=>Math.max(m,c.maxCoverageKg),0);
  return {
    demand:id,
    agreement:agreement.id,
    station:demand.station,
    month:demand.month,
    monthClosed,
    totalRequestedKg:demand.kg,
    ...current,
    availableKg:pool,
    maxCoverageKg:maxSingleCaliber,
    estimatedCoverageCents:product(maxSingleCaliber,agreement.centsPerKilogram,'本次可能占用金额'),
    calibers,
    rows
  };
}
