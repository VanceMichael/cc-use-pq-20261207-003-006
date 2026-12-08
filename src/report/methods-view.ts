import {ordered,present} from '../core/input.js';
import {permissions} from '../business/directory.js';
import type {Actor,State,Use} from '../business/model.js';
import {methodActiveFor} from '../business/methods.js';

/** 回读方法登记册：版本有效区间、用途适用与停用记录（停用只影响新业务）。 */
export function methodRegistryView(state:State,user:Actor,onDay:string){
  permissions(user,['administrator','planner','reviewer','finance','receiving','client']);
  const methods=[...state.methods.values()]
    .sort((a,b)=>ordered(a.id,b.id)||ordered(a.version,b.version))
    .map(method=>({
      id:method.id,
      version:method.version,
      basis:method.basis,
      validFrom:method.validFrom,
      validThrough:method.validThrough,
      uses:method.uses,
      retired:method.retired,
      activeByUse:Object.fromEntries(method.uses.map(use=>[use,methodActiveFor(method,use,onDay)])) as Record<Use,boolean>
    }));
  const conversions=[...state.conversionRules.values()]
    .sort((a,b)=>ordered(a.id,b.id))
    .map(rule=>({
      ...rule,
      active:rule.validFrom<=onDay&&onDay<=rule.validThrough
    }));
  return {asOf:onDay,methods,conversions};
}

export function methodView(state:State,user:Actor,id:string,version:string){
  permissions(user,['administrator','planner','reviewer','finance','receiving','client']);
  const method=present(state.methods,id+'@'+version);
  const conversions=[...state.conversionRules.values()].filter(rule=>
    (rule.fromMethod===id&&rule.fromVersion===version)||(rule.toMethod===id&&rule.toVersion===version))
    .sort((a,b)=>ordered(a.id,b.id));
  return {method,conversions};
}
