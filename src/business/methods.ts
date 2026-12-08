import {absent,day,distinct,fields,integer,label,pattern,present,ref,requireValue,selected,vector} from '../core/input.js';
import {permissions} from './directory.js';
import {uses,type AttestMethod,type Context,type ConversionRule,type ConversionTrace,type Event,type State,type Use} from './model.js';

const versionPattern=/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

export function methodKey(id:string,version:string){
  return id+'@'+version;
}

export function registerMethod(state:State,{actor}:Context,raw:unknown):Event[]{
  permissions(actor,['administrator']);
  const v=fields(raw,['id','version','basis','validFrom','validThrough','uses']);
  const id=ref(v.id,'核算方法');
  const version=pattern(v.version,versionPattern,'方法版本');
  const value:AttestMethod={
    id,
    version,
    basis:label(v.basis,'方法依据',240),
    validFrom:day(v.validFrom),
    validThrough:day(v.validThrough),
    uses:distinct(vector(v.uses,1,uses.length,x=>selected(x,uses,'适用用途')),x=>x),
    retired:[]
  };
  requireValue(value.validFrom<=value.validThrough,'method-period','方法有效期结束早于开始');
  absent(state.methods,methodKey(id,version));
  return [{type:'method-registered',value}];
}

export function registerConversion(state:State,{actor}:Context,raw:unknown):Event[]{
  permissions(actor,['administrator']);
  const v=fields(raw,['id','fromMethod','fromVersion','toMethod','toVersion','basis',
    'factorNumerator','factorDenominator','validFrom','validThrough']);
  const value:ConversionRule={
    id:ref(v.id,'转换规则'),
    fromMethod:ref(v.fromMethod,'来源方法'),
    fromVersion:pattern(v.fromVersion,versionPattern,'来源版本'),
    toMethod:ref(v.toMethod,'目标方法'),
    toVersion:pattern(v.toVersion,versionPattern,'目标版本'),
    basis:label(v.basis,'转换依据',240),
    factorNumerator:integer(v.factorNumerator,1,1_000_000_000,'折算分子'),
    factorDenominator:integer(v.factorDenominator,1,1_000_000_000,'折算分母'),
    validFrom:day(v.validFrom),
    validThrough:day(v.validThrough)
  };
  requireValue(value.validFrom<=value.validThrough,'conversion-period','转换规则有效期结束早于开始');
  requireValue(!(value.fromMethod===value.toMethod&&value.fromVersion===value.toVersion),
    'conversion-self','转换规则的来源与目标不能相同');
  absent(state.conversionRules,value.id);
  // 两端方法都必须已登记，保证转换依据可核对
  present(state.methods,methodKey(value.fromMethod,value.fromVersion));
  present(state.methods,methodKey(value.toMethod,value.toVersion));
  requireValue(!isReduced(value.factorNumerator,value.factorDenominator),
    'conversion-factor','折算系数应为最简整数比，尾数才能稳定解释');
  return [{type:'conversion-registered',value}];
}

function isReduced(numerator:number,denominator:number){
  let a=numerator;
  let b=denominator;
  while (b){[a,b]=[b,a%b];}
  return a>1;
}

export function retireMethodUse(state:State,{actor,at}:Context,raw:unknown):Event[]{
  permissions(actor,['administrator']);
  const v=fields(raw,['method','version','use','notice']);
  const id=ref(v.method,'核算方法');
  const version=pattern(v.version,versionPattern,'方法版本');
  const use=selected(v.use,uses,'用途');
  const entry=present(state.methods,methodKey(id,version));
  requireValue(entry.uses.includes(use),'method-use','该方法原本不适用于此用途',409);
  requireValue(!entry.retired.some(r=>r.use===use),'method-retired','该方法对此用途已停用',409);
  const notice=label(v.notice,'停用通知',240);
  return [{type:'method-retired',method:id,version:version,use,at:at.slice(0,10),notice}];
}

export function findMethod(state:State,id:string,version:string){
  return present(state.methods,methodKey(id,version));
}

/** 方法在指定用途、指定业务日是否仍可用于新业务（停用后只影响新申请）。 */
export function methodActiveFor(method:AttestMethod,use:Use,onDay:string){
  if (!method.uses.includes(use)) return false;
  if (!(method.validFrom<=onDay&&onDay<=method.validThrough)) return false;
  const retired=method.retired.find(r=>r.use===use);
  return !(retired&&onDay>=retired.retiredAt);
}

/** 找到在指定业务日有效、连接两个口径的转换规则。 */
export function conversionBetween(state:State,fromMethod:string,fromVersion:string,
  toMethod:string,toVersion:string,onDay:string){
  return [...state.conversionRules.values()].find(rule=>
    rule.fromMethod===fromMethod&&rule.fromVersion===fromVersion&&
    rule.toMethod===toMethod&&rule.toVersion===toVersion&&
    rule.validFrom<=onDay&&onDay<=rule.validThrough)??null;
}

/**
 * 按登记规则把来源口径的物理份额折算到目标口径。
 * 物理份额不被改变：convertedKg 只是核算视图，除不尽的尾数保留在原份额上并显式记录。
 */
export function convertShare(rule:ConversionRule,baseKg:number):ConversionTrace{
  requireValue(Number.isSafeInteger(baseKg)&&baseKg>0,'conversion-base','折算基础量须为正整数');
  const scaled=baseKg*rule.factorNumerator;
  requireValue(Number.isSafeInteger(scaled),'overflow','折算量超出表示上限');
  const convertedKg=Math.floor(scaled/rule.factorDenominator);
  const remainderKg=scaled-convertedKg*rule.factorDenominator;
  return {
    rule:rule.id,
    fromMethod:rule.fromMethod,
    fromVersion:rule.fromVersion,
    toMethod:rule.toMethod,
    toVersion:rule.toVersion,
    factorNumerator:rule.factorNumerator,
    factorDenominator:rule.factorDenominator,
    baseKg,
    convertedKg,
    remainderKg,
    basis:rule.basis
  };
}
