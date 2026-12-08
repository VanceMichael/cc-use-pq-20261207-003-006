import {digest} from '../core/canonical.js';
import {ordered,present,product,requireValue,sum} from '../core/input.js';
import {permissions} from '../business/directory.js';
import {supplyBalance} from '../business/supply.js';
import type {Actor,Certificate,Intake,State} from '../business/model.js';

interface Copy {
  batch:string;
  station:string;
  lot:string;
  pathway:string;
  procurement:string;
  approvedBy:string;
  approvedAt:string;
  certificate:Certificate;
  intakes:Intake[];
  measured:{acceptedKg:number;heldKg:number;quantityOutsideCertificateKg:number};
}

function sourceCopy(state:State,batchId:string,certificateId:string):Copy{
  const entry=present(state.batches,batchId);
  const proof=present(state.certificates,certificateId);
  const balance=supplyBalance(state,batchId);
  requireValue(entry.releasedCertificates.includes(certificateId)&&proof.check?.outcome==='approve',
    'evidence-mismatch','发放记录的签收证明无法核对',500);
  return {
    batch:entry.batch.id,
    station:entry.batch.station,
    lot:entry.batch.supplierLot,
    pathway:entry.batch.pathway,
    procurement:entry.batch.sourceRef,
    approvedBy:proof.check.signer,
    approvedAt:proof.check.at,
    certificate:proof.source,
    measured:{
      acceptedKg:balance.acceptedKg,
      heldKg:balance.heldKg,
      quantityOutsideCertificateKg:balance.acceptedKg-proof.source.coveredKg
    },
    intakes:[...entry.intakes].sort((a,b)=>ordered(a.day,b.day)||ordered(a.id,b.id))
  };
}

function claimCopy(state:State,id:string,withBatch:(a:string,b:string)=>void){
  const claim=present(state.claims,id);
  for (const line of claim.lines) withBatch(line.batch,line.certificate);
  const intensities=new Map<string,number[]>();
  for (const line of claim.lines){
    const group=intensities.get(line.method+'@'+line.methodVersion)??[];
    group.push(product(line.kg,line.intensity,'凭证强度加权量'));
    intensities.set(line.method+'@'+line.methodVersion,group);
  }
  const methodBreakdown=[...intensities.entries()].sort(([a],[b])=>ordered(a,b)).map(([caliber,values])=>{
    const [method,methodVersion]=caliber.split('@');
    return {
      method,
      methodVersion,
      kilograms:sum(claim.lines.filter(line=>line.method+'@'+line.methodVersion===caliber).map(line=>line.kg),'口径分组权益量'),
      intensityWeight:sum(values,'口径分组加权强度')
    };
  });
  const weight=sum(claim.lines.map(row=>row.kg),'凭证明细量');
  requireValue(claim.kg===weight&&claim.dueCents===product(weight,claim.centsPerKilogram,'凭证明细金额'),
    'claim-proof','凭证金额与计量无法复算',500);
  const allocation=present(state.allocations,claim.allocation);
  requireValue(allocation.claim===id,'allocation-proof','占用记录不指向当前凭证',500);
  return {
    id,
    agreement:present(state.agreements,claim.agreement),
    demand:present(state.demands,claim.demand).demand,
    allocation:allocation.allocation,
    kg:weight,
    priceCents:claim.centsPerKilogram,
    dueCents:claim.dueCents,
    lines:claim.lines,
    methodBreakdown,
    fingerprint:digest(claim)
  };
}

export function packet(state:State,actor:Actor,id:string){
  const entry=present(state.statements,id);
  const {statement}=entry;
  permissions(actor,['administrator','finance','reviewer'],statement.station);
  // 同一批次可有多份不同口径证明，按“批次+证明”唯一索引，避免把不同证明混为一份
  const seen=new Map<string,Copy>();
  const index=(batch:string,certificate:string)=>{
    const key=batch+'|'+certificate;
    if (!seen.has(key)) seen.set(key,sourceCopy(state,batch,certificate));
  };
  const claims=statement.lines.map(line=>{
    const receipt=claimCopy(state,line.claim,index);
    requireValue(line.proof===receipt.fingerprint&&line.dueCents===receipt.dueCents,
      'line-proof','结算条目已偏离冻结凭证',500);
    return receipt;
  });
  const document={
    schema:2,
    statement,
    claims,
    sourceBatches:[...seen.values()].sort((a,b)=>ordered(a.batch,b.batch)||ordered(a.certificate.id,b.certificate.id))
  };
  return {document,fingerprint:digest(document)};
}
