import type {Actor,Pathway,State,Use} from '../business/model.js';
import {permissions,stationOf,agreementAccepts} from '../business/directory.js';
import {demandBalance} from '../business/claims.js';
import {certificateBalance,physicalShareBalance} from '../business/supply.js';
import {ordered,present,sum} from '../core/input.js';

interface Need {
  id:string;
  agreement:string;
  free:number;
  pathways:Pathway[];
  limit:number;
  start:string;
  through:string;
  purpose:Use;
}
interface Source {
  id:string;
  certificate:string;
  pathway:Pathway;
  free:number;
  strength:number;
  method:string;
  methodVersion:string;
  services:string[];
}
interface Edge {
  to:number;
  reverse:number;
  capacity:number;
  initial:number;
}

function monthEnd(month:string){
  const [year,mm]=month.split('-').map(Number);
  return month+'-'+String(new Date(Date.UTC(year,mm,0)).getUTCDate()).padStart(2,'0');
}

class Capacity {
  readonly arcs:Edge[][];
  constructor(size:number){
    this.arcs=Array.from({length:size},()=>[]);
  }
  attach(from:number,to:number,amount:number){
    const next={to,reverse:this.arcs[to].length,capacity:amount,initial:amount};
    const back={to:from,reverse:this.arcs[from].length,capacity:0,initial:0};
    this.arcs[from].push(next);
    this.arcs[to].push(back);
    return next;
  }
  push(origin:number,sink:number):number{
    const parents:Array<{from:number;via:Edge}|undefined>=Array(this.arcs.length);
    const visited=new Set([origin]);
    const frontier=[origin];
    for (let i=0;i<frontier.length&&!visited.has(sink);i++){
      const from=frontier[i];
      for (const edge of this.arcs[from]){
        if (edge.capacity===0||visited.has(edge.to)) continue;
        visited.add(edge.to);
        parents[edge.to]={from,via:edge};
        frontier.push(edge.to);
      }
    }
    if (!visited.has(sink)) return 0;
    const path:Edge[]=[];
    for (let node=sink;node!==origin;){
      const {from,via}=parents[node]!;
      path.push(via);
      node=from;
    }
    const amount=Math.min(...path.map(edge=>edge.capacity));
    for (const edge of path){
      edge.capacity-=amount;
      this.arcs[edge.to][edge.reverse].capacity+=amount;
    }
    return amount;
  }
}

function cohorts(state:State,station:string,month:string){
  const needs:Need[]=[];
  for (const {demand} of state.demands.values()){
    if (demand.station!==station||demand.month!==month) continue;
    const amount=demandBalance(state,demand.id).freeKg;
    if (!amount) continue;
    const properties=present(state.agreements,demand.agreement);
    needs.push({
      id:demand.id,
      agreement:properties.id,
      free:amount,
      pathways:properties.pathways,
      limit:properties.maxIntensity,
      start:properties.validFrom,
      through:properties.validThrough,
      purpose:properties.purpose
    });
  }
  const sources:Source[]=[];
  for (const entry of state.batches.values()){
    if (entry.batch.station!==station||entry.batch.month!==month) continue;
    const physical=physicalShareBalance(state,entry.batch.id);
    if (!physical.freePhysicalKg) continue;
    for (const certId of entry.releasedCertificates){
      const cert=present(state.certificates,certId);
      if (cert.check?.outcome!=='approve') continue;
      const balance=certificateBalance(state,certId);
      if (!balance.freeKg) continue;
      sources.push({
        id:entry.batch.id,
        certificate:certId,
        pathway:entry.batch.pathway,
        free:balance.freeKg,
        strength:cert.source.intensity,
        method:cert.source.method,
        methodVersion:cert.source.methodVersion,
        services:entry.intakes.filter(r=>r.acceptedKg>0).map(r=>r.day)
      });
    }
  }
  return {needs:needs.sort((a,b)=>ordered(a.id,b.id)),sources:sources.sort((a,b)=>ordered(a.id,b.id))};
}

function usable(state:State,source:Source,need:Need,onDay:string){
  if (!(need.pathways.includes(source.pathway)&&need.limit>=source.strength&&
    source.services.every(date=>need.start<=date&&date<=need.through))) return false;
  const agreement=present(state.agreements,need.agreement);
  return agreementAccepts(state,agreement,source.method,source.methodVersion,onDay);
}

function optimum(state:State,needs:Need[],sources:Source[],onDay:string){
  const left=(i:number)=>i+1;
  const right=(j:number)=>sources.length+j+1;
  const sink=sources.length+needs.length+1;
  const graph=new Capacity(sink+1);
  const edges:Array<{batch:string;certificate:string;method:string;methodVersion:string;demand:string;edge:Edge}>=[];
  for (const [i,source] of sources.entries()){
    graph.attach(0,left(i),source.free);
    for (const [j,need] of needs.entries()){
      if (!usable(state,source,need,onDay)) continue;
      const edge=graph.attach(left(i),right(j),Math.min(source.free,need.free));
      edges.push({batch:source.id,certificate:source.certificate,method:source.method,
        methodVersion:source.methodVersion,demand:need.id,edge});
    }
  }
  for (const [j,need] of needs.entries()){
    graph.attach(right(j),sink,need.free);
  }
  let coverage=0;
  for (let amount=graph.push(0,sink);amount>0;amount=graph.push(0,sink)){
    coverage=sum([coverage,amount],'可覆盖的需求量');
  }
  const lines=edges.filter(({edge})=>edge.initial>edge.capacity)
    .map(({batch,certificate,method,methodVersion,demand,edge})=>(
      {batch,certificate,method,methodVersion,demand,kg:edge.initial-edge.capacity}));
  return {coverage,lines};
}

export function supplyGap(state:State,actor:Actor,station:string,month:string){
  permissions(actor,['administrator','planner','finance'],station);
  stationOf(state,station);
  const {needs,sources}=cohorts(state,station,month);
  const closed=[...state.statements.values()].some(s=>s.statement.station===station&&s.statement.month===month);
  const onDay=monthEnd(month);
  const {coverage,lines}=closed?{coverage:0,lines:[]}:optimum(state,needs,sources,onDay);
  const remaining=needs.map(need=>({
    demand:need.id,
    free:need.free,
    uncovered:need.free-sum(lines.filter(row=>row.demand===need.id).map(row=>row.kg),'需求可覆盖量'),
    eligible:sources.filter(source=>usable(state,source,need,onDay))
      .map(source=>({batch:source.id,certificate:source.certificate,method:source.method,methodVersion:source.methodVersion}))
  }));
  return {
    station,month,closed,coverage,
    requirements:sum(needs.map(need=>need.free),'待分配总量'),
    supply:sum(sources.map(source=>source.free),'候选余量'),
    plan:lines,remaining
  };
}
