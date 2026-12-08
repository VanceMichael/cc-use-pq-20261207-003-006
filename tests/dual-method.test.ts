import test from 'node:test';
import assert from 'node:assert/strict';
import {actors,closeDate,office,station} from './helpers.js';
import {physicalShareBalance,certificateBalance} from '../src/business/supply.js';
import {allocationCandidates} from '../src/report/planning.js';
import {settlementPreview} from '../src/business/settlement.js';
import {claimView} from '../src/report/accounts.js';
import {packet} from '../src/report/evidence-packet.js';
import {audit} from '../src/report/integrity.js';
import {methodRegistryView} from '../src/report/methods-view.js';
import {convertShare} from '../src/business/methods.js';

/**
 * 场景：同一合作站的一个批次，供给方就同一批实际签收量出具两种核算口径证明：
 *  - 方法 A（航空客户唯一接受）
 *  - 方法 B（物流客户在登记条件下可择一）
 * 批次先服务航空用途，再服务物流用途；方法 B 在月中换版（v1 停用、v2 启用）。
 * 验证：共享实物份额不双花、候选按口径给出限制、同口径约束、规则化折算、
 *       停用后旧凭证仍可回查、历史账单按口径分列不汇总不可比强度。
 */
function seed(db:ReturnType<typeof office>){
  db.write('admin','add-station',station);
  // 方法 A：两个用途都适用
  db.write('admin','register-method',{id:'method-a',version:'v1',basis:'航空口径核算规则 A',
    validFrom:'2026-01-01',validThrough:'2026-12-31',uses:['airline-program','freight-program']});
  // 方法 B v1：月初有效，将在月中对物流用途停用
  db.write('admin','register-method',{id:'method-b',version:'v1',basis:'物流口径核算规则 B 初版',
    validFrom:'2026-01-01',validThrough:'2026-12-31',uses:['freight-program']});
  // 方法 B v2：月中换版后启用
  db.write('admin','register-method',{id:'method-b',version:'v2',basis:'物流口径核算规则 B 换版',
    validFrom:'2026-04-16',validThrough:'2026-12-31',uses:['freight-program']});
  // A -> B 的可核对折算规则（2:1），仅在物流协议允许折算时使用
  db.write('admin','register-conversion',{id:'conv-a-to-b',fromMethod:'method-a',fromVersion:'v1',
    toMethod:'method-b',toVersion:'v2',basis:'两口径对照备案表 2026-04',factorNumerator:1,
    factorDenominator:2,validFrom:'2026-04-01',validThrough:'2026-12-31'});

  // 航空协议：只接受方法 A，且不允许折算
  db.write('admin','add-agreement',{id:'air-deal',customer:'air',station:'east',
    validFrom:'2026-04-01',validThrough:'2026-06-30',pathways:['waste-oil'],purpose:'airline-program',
    maxKilograms:1000,maxIntensity:300,centsPerKilogram:90,acceptedMethods:['method-a'],conversionsAllowed:false});
  // 物流协议：A、B 都登记认可，明确允许折算
  db.write('admin','add-agreement',{id:'cargo-deal',customer:'cargo',station:'east',
    validFrom:'2026-04-01',validThrough:'2026-06-30',pathways:['waste-oil'],purpose:'freight-program',
    maxKilograms:1000,maxIntensity:300,centsPerKilogram:80,
    acceptedMethods:['method-a','method-b'],conversionsAllowed:true});

  // 一个批次，实际签收 1000kg
  db.write('recv','instruct-batch',{id:'shared',station:'east',supplier:'vendor',supplierLot:'lot-shared',
    pathway:'waste-oil',sourceRef:'采购单 shared',expectedKg:1200,month:'2026-04'});
  db.write('recv','record-intake',{id:'int-shared',batch:'shared',day:'2026-04-10',
    acceptedKg:1000,heldKg:0,ticket:'磅单 shared'});

  // 两份证明覆盖同一批签收量的不同实物份额，合计不超过实际签收（A 600 + B 初版 300，留 100 给换版）
  db.write('recv','file-certificate',{id:'cert-a',batch:'shared',issuer:'cooperative',externalId:'ext-a',
    serial:'ser-a',acceptedKg:600,coveredKg:600,intensity:120,method:'method-a',methodVersion:'v1',evidence:'证明 A'});
  db.write('recv','file-certificate',{id:'cert-b1',batch:'shared',issuer:'cooperative',externalId:'ext-b1',
    serial:'ser-b1',acceptedKg:300,coveredKg:300,intensity:240,method:'method-b',methodVersion:'v1',evidence:'证明 B 初版'});
  db.write('review','check-certificate',{certificate:'cert-a',outcome:'approve',note:'核对 A 口径'});
  db.write('review','check-certificate',{certificate:'cert-b1',outcome:'approve',note:'核对 B 初版'});
  db.write('recv','release-batch',{batch:'shared',certificate:'cert-a'});
  db.write('recv','release-batch',{batch:'shared',certificate:'cert-b1'});
}

test('双口径共享份额：航空只认 A、物流可择一，月中 B 换版且不双花',async ()=>{
  const db=office();
  try {
    seed(db);

    // 登记册回读：方法与用途、转换规则均可核对
    const registry=db.journal.read(s=>methodRegistryView(s,actors.admin,'2026-04-30'));
    assert.equal(registry.methods.length,3);
    assert.equal(registry.conversions[0].active,true);

    // 共享实物份额初始 = 实际签收 1000；两份证明覆盖 600 + 400
    assert.equal(db.journal.read(s=>physicalShareBalance(s,'shared')).freePhysicalKg,1000);
    assert.equal(db.journal.read(s=>certificateBalance(s,'cert-a')).freeKg,600);
    assert.equal(db.journal.read(s=>certificateBalance(s,'cert-b1')).freeKg,300);

    // 航空需求：候选中 B 口径因协议不认可而不可用，只有 A 口径
    db.write('air','place-demand',{id:'air-need',agreement:'air-deal',station:'east',month:'2026-04',kg:500,memo:'航司权益'});
    const airCandidates=db.journal.read(s=>allocationCandidates(s,actors.planner,'air-need'));
    const airCalibers=airCandidates.calibers.map((c:{method:string})=>c.method);
    assert.deepEqual(airCalibers,['method-a']);
    const bRow=airCandidates.rows.find((r:{certificate:string})=>r.certificate==='cert-b1')!;
    assert.ok(bRow.reasons.includes('method-not-accepted'));
    assert.equal(airCandidates.maxCoverageKg,500);

    // 航空按 A 口径预留并发放 500kg
    db.write('planner','reserve-allocation',{id:'air-hold',demand:'air-need',
      items:[{batch:'shared',certificate:'cert-a',kg:500}]});
    db.write('review','issue-claim',{id:'air-claim',allocation:'air-hold'});
    assert.equal(db.journal.read(s=>certificateBalance(s,'cert-a')).freeKg,100);
    // A 用掉的实物份额不能再经 B 发给别人：物理池降到 500
    assert.equal(db.journal.read(s=>physicalShareBalance(s,'shared')).freePhysicalKg,500);

    // 月中 B 换版：v1 对物流用途停用，v2 已登记；旧证明 cert-b1 仍保留原版本
    db.timezone('2026-04-16T09:00:00.000Z');
    db.write('admin','retire-method-use',{method:'method-b',version:'v1',use:'freight-program',notice:'月中换版通知'});

    // 物流需求：月初登记，换版后办理
    db.write('buyer','place-demand',{id:'cargo-need',agreement:'cargo-deal',station:'east',month:'2026-04',kg:450,memo:'货主权益'});
    const cargoCandidates=db.journal.read(s=>allocationCandidates(s,actors.planner,'cargo-need'));
    // B v1 已停用：候选标记 method-inactive；A 仍可用
    const b1=cargoCandidates.rows.find((r:{certificate:string})=>r.certificate==='cert-b1')!;
    assert.ok(b1.reasons.includes('method-inactive'));
    const aRow=cargoCandidates.rows.find((r:{certificate:string})=>r.certificate==='cert-a')!;
    assert.equal(aRow.available,100);

    // 换版后为 B v2 追加一份证明，覆盖 B 口径剩余可声明的 100 份额（A 600 + B v1 300 + B v2 100 = 1000，不重叠）
    db.write('recv','file-certificate',{id:'cert-b2',batch:'shared',issuer:'cooperative',externalId:'ext-b2',
      serial:'ser-b2',acceptedKg:100,coveredKg:100,intensity:235,method:'method-b',methodVersion:'v2',evidence:'证明 B 换版'});
    db.write('review','check-certificate',{certificate:'cert-b2',outcome:'approve',note:'核对 B 换版'});
    db.write('recv','release-batch',{batch:'shared',certificate:'cert-b2'});

    // 不能把 A 与 B 两种不兼容口径逐行拼进同一笔申请
    assert.throws(()=>db.write('planner','reserve-allocation',{id:'mixed',demand:'cargo-need',items:[
      {batch:'shared',certificate:'cert-a',kg:100},
      {batch:'shared',certificate:'cert-b2',kg:200}
    ]}),/同一可比较口径/);

    // 物流直接按 B v2 口径预留 100kg（B v2 证明有 100，物理池剩 500，足够）
    db.write('planner','reserve-allocation',{id:'cargo-hold-b',demand:'cargo-need',
      items:[{batch:'shared',certificate:'cert-b2',kg:100}]});
    db.write('review','issue-claim',{id:'cargo-claim-b',allocation:'cargo-hold-b'});
    assert.equal(db.journal.read(s=>certificateBalance(s,'cert-b2')).freeKg,0);
    assert.equal(db.journal.read(s=>physicalShareBalance(s,'shared')).freePhysicalKg,400);

    // 规则化折算：物流再凭 A 证明折成 B v2 口径。协议允许且存在登记依据 conv-a-to-b（1:2）。
    // 预留 100 物理 kg（A 证明仅剩 100），折算后 B 口径 = floor(100/2)=50，尾数保留在原份额。
    db.write('planner','reserve-allocation',{id:'cargo-hold-conv',demand:'cargo-need',
      method:'method-b',methodVersion:'v2',
      items:[{batch:'shared',certificate:'cert-a',kg:100}]});
    const convHold=db.journal.read(s=>s.allocations.get('cargo-hold-conv')!.allocation);
    assert.equal(convHold.method,'method-b');
    assert.equal(convHold.items[0].conversion!.convertedKg,50);
    assert.equal(convHold.items[0].conversion!.remainderKg,0); // 100/2 整除
    db.write('review','issue-claim',{id:'cargo-claim-conv',allocation:'cargo-hold-conv'});

    // 航空 500 + 物流 B 100 + 折算占实物 100 = 700，物理池剩 300；证明 A 余量归零，杜绝双花
    assert.equal(db.journal.read(s=>physicalShareBalance(s,'shared')).freePhysicalKg,300);
    assert.equal(db.journal.read(s=>certificateBalance(s,'cert-a')).freeKg,0);
    // 新开需求验证证明口径余量兜底：B v2 账面已无份额
    db.write('buyer','place-demand',{id:'cargo-need2',agreement:'cargo-deal',station:'east',month:'2026-04',kg:200,memo:'货主追加'});
    assert.throws(()=>db.write('planner','reserve-allocation',{id:'over',demand:'cargo-need2',
      items:[{batch:'shared',certificate:'cert-b2',kg:50}]}),/可用份额不足/);

    // 折算尾数可解释：7kg A -> floor(7/2)=3 B，尾数 1 保留在原份额
    const rule=db.journal.read(s=>s.conversionRules.get('conv-a-to-b')!);
    const trace=convertShare(rule,7);
    assert.equal(trace.convertedKg,3);
    assert.equal(trace.remainderKg,1);
    assert.equal(trace.baseKg,7);

    // 发放证据：航空凭证固定 A v1；物流凭证分别带 B v2 与折算痕迹
    const airClaim=db.journal.read(s=>claimView(s,actors.air,'air-claim'));
    assert.equal(airClaim.lines[0].method,'method-a');
    assert.equal(airClaim.lines[0].methodVersion,'v1');
    const convClaim=db.journal.read(s=>claimView(s,actors.buyer,'cargo-claim-conv'));
    assert.equal(convClaim.lines[0].method,'method-b');
    assert.equal(convClaim.lines[0].conversion!.rule,'conv-a-to-b');

    // 历史账单：按方法+版本分列，不汇总不可比强度
    db.timezone(closeDate);
    const preview=db.journal.read(s=>settlementPreview(s,'east','2026-04'));
    const calibers=preview.methodBreakdown.map((g:{method:string;methodVersion:string})=>g.method+'@'+g.methodVersion).sort();
    assert.deepEqual(calibers,['method-a@v1','method-b@v2']);
    db.write('finance','issue-statement',{id:'apr',station:'east',month:'2026-04',proof:preview.proof});
    const doc=db.journal.read(s=>packet(s,actors.finance,'apr'));
    // 实际发放引用到的不同口径证明都在证据包中（B v1 已停用且未发放，故不在账单内）
    const batchCerts=doc.document.sourceBatches.filter(c=>c.batch==='shared').map(c=>c.certificate.id).sort();
    assert.deepEqual(batchCerts,['cert-a','cert-b2']);
    // 审计无差错：共享份额、口径一致性全部平衡
    const finding=db.journal.read(s=>audit(s,actors.finance,'east','2026-04'));
    assert.deepEqual(finding.errors,[]);
    assert.equal(finding.balanced,true);

    // 停用后旧证明仍可按当时版本回查
    const retired=db.journal.read(s=>s.methods.get('method-b@v1')!);
    assert.ok(retired.retired.some(r=>r.use==='freight-program'));
    const oldProof=db.journal.read(s=>s.certificates.get('cert-b1')!.source);
    assert.equal(oldProof.methodVersion,'v1');
  } finally {db.journal.close();}
});

test('证明覆盖份额重叠或超签会被拒绝，从源头防止两口径双花',()=>{
  const db=office();
  try {
    seed(db);
    // 再声明一份证明：同方法版本已存在，且覆盖份额会使合计超过实际签收 1000
    assert.throws(()=>db.write('recv','file-certificate',{id:'cert-x',batch:'shared',issuer:'co-op2',
      externalId:'ext-x',serial:'ser-x',acceptedKg:10,coveredKg:10,intensity:100,
      method:'method-a',methodVersion:'v1',evidence:'重复口径'}),/方法版本|实物份额重叠/);
  } finally {db.journal.close();}
});

test('未在协议中允许折算时，跨口径占用被拒绝',()=>{
  const db=office();
  try {
    seed(db);
    db.write('air','place-demand',{id:'air-need2',agreement:'air-deal',station:'east',month:'2026-04',kg:100,memo:'航司'});
    // 航空协议 conversionsAllowed=false，且只认 A；尝试折成 B 被拒
    assert.throws(()=>db.write('planner','reserve-allocation',{id:'no-conv',demand:'air-need2',
      method:'method-b',methodVersion:'v2',
      items:[{batch:'shared',certificate:'cert-a',kg:100}]}),/折算|认可/);
  } finally {db.journal.close();}
});
