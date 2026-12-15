import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
const read = p => readFileSync(new URL('../assets/app/'+p,import.meta.url),'utf8');
const app=read('app-v7.9.js'), viz=read('tube-viz-v1.js');
const A='1G-SLB-WB-F000-R003-Q', B='2G-SLB-WB-F000-R003-Q', C=A.replace('003','004'), D=A.replace('003','005');
const measurement=(code,date,thickness,extra={})=>({code,date,thickness,type:'测厚',spec:'Φ63.5×7.5',material:'SA-210C',pipeType:'straight',...extra});
function setup(events,replacements=[]) {
  let active=false, exported, focused;
  const el=()=>({innerHTML:'',value:'',style:{},querySelector:selector=>({focus(){focused=selector;}}),querySelectorAll:()=>[],scrollIntoView(){},addEventListener(){}});
  const els=Object.fromEntries(['tubeMarginRanking','tubeFindingsMatrix','lcCustomCode','lcContent','ai-custom-target','ai-pipe-type','ai-llm-report'].map(k=>[k,el()]));
  const document={querySelector:()=>active?{}:null,querySelectorAll:()=>[],getElementById:id=>els[id]||(els[id]=el()),addEventListener(){}};
  const store = { boiler_user_db: JSON.stringify({events,replacements}), 'blcms-demo-data': 'off' };
  const ctx=vm.createContext({document,window:{addOperationalVizToReport:x=>{exported=JSON.parse(JSON.stringify(x));}},console,location:{protocol:'file:',hash:'',search:''},URLSearchParams,localStorage:{getItem:k=>k==='boiler_user_db'?JSON.stringify(ctx.userDB||{events,replacements}):store[k]??null,setItem:(k,v)=>{store[k]=String(v);}},setTimeout(){},clearTimeout(){},setInterval(){},clearInterval(){}});
  vm.runInContext(app.split('// ========== INIT ==========')[0],ctx);
  let extracts=0,parses=0;
  const extract=ctx.extractThicknessData, classify=ctx.classifyInspectionFindings;
  ctx.extractThicknessData=(...args)=>{extracts++;return extract(...args);};
  ctx.classifyInspectionFindings=(...args)=>{parses++;return classify(...args);};
  vm.runInContext(viz,ctx);
  const click=(action,key='')=>els.tubeMarginRanking.onclick({target:{closest:()=>({dataset:{tv:action,key}})}});
  const filter=(name,value)=>els.tubeMarginRanking.onchange({target:{value,matches:selector=>selector===`[data-tv-${name}]`}});
  return {ctx,els,click,counts:()=>[extracts,parses],focus:()=>focused,report:()=>{click('report');return exported;},enter:()=>{active=true;ctx.window.BTTubeViz.refresh();},unit:value=>filter('unit',value),surface:value=>filter('surface',value)};
}

test('切换图表和机组复用原始分类，明细不重绘表头，数据失效后重新分类',()=>{
  const note=(code,desc)=>({code,date:'2025-02',type:'无损检测',desc,sourceId:'n'});
  const h=setup([measurement(A,'2025-01-01',7),note(A,'发现裂纹'),note(A,'未见裂纹'),note(B,'未见腐蚀')]);
  const rank=h.els.tubeMarginRanking, matrix=h.els.tubeFindingsMatrix;
  for (const host of [rank,matrix]) {
    host.writes=0;
    Object.defineProperty(host,'innerHTML',{set(html){this.writes++;this.firstChild=html?{}:null;this.html=html;},get(){return this.html;}});
  }
  h.enter();
  assert.equal(h.counts()[1],4);
  assert.match(h.report().rows[0][4],/确认缺陷 1 项/);
  assert.doesNotMatch(rank.innerHTML,/待进一步完善确认区/,'仅有否定记录的管段不进入待确认区');
  h.click('mode','quadrant');
  assert.equal(rank.writes,1);
  h.click('mode','hardness');
  assert.equal(matrix.writes,0);
  h.click('mode','findings');h.unit('1');
  assert.equal(h.counts()[1],4);
  assert.deepEqual(h.report().rows.map(r=>r.slice(1)),[['裂纹','0','2','0']]);
  const before=rank.writes;
  h.click('cell',JSON.stringify(['SLB','裂纹']));h.click('clear');
  assert.equal(rank.writes,before);
  vm.runInContext("userDB.events[2].desc='未见腐蚀';invalidateTubeDataCache()",h.ctx);
  h.enter();
  assert.equal(h.counts()[1],7);
  assert.match(matrix.innerHTML,/裂纹：确认 1，待核实 0，否定 0/);
  assert.match(matrix.innerHTML,/腐蚀：确认 0，待核实 0，否定 1/);
  h.click('mode','quadrant');
  assert.equal(matrix.innerHTML,'');
  assert.equal(h.counts()[1],7);
});

test('local latest daily minima are ranked once per active code; thresholds and service periods remain distinct',()=>{
  const h=setup([
    measurement(A,'2022-03-01',1),measurement(A+'001','2025-03-01',7.2,{sourceId:'sampleA'}),measurement(A,'2025-03-01',7.0,{sourceId:'sampleB'}),
    measurement(B,'2025-03-02',6.4),measurement(C,'2025-03-03',7,{material:'unmatched'}),measurement(D,'2021-01-01',1)
  ],[{oldCode:A,newCode:A,date:'2024-01-01'},{oldCode:D,newCode:C,date:'2022-01-01'}]);
  assert.deepEqual(h.counts(),[0,0]);
  h.enter(); h.click('mode','margin');
  const initial=h.counts(), r=h.report();
  assert.deepEqual(r.rows.map(row=>row[0]),[B,A]);
  assert.equal(r.rows[1][1],'2025-03-01'); assert.equal(r.rows[1][2],'7');
  assert.ok(Math.abs(Number(r.rows[1][5])-(7-Number(r.rows[1][4])))<1e-8);
  h.click('tube',A); assert.match(h.els.tubeMarginRanking.innerHTML,/sampleA/); assert.match(h.els.tubeMarginRanking.innerHTML,/sampleB/);
  h.click('profile',A); assert.equal(h.els.lcCustomCode.value,A); assert.match(h.els.lcContent.innerHTML,/tube-detail/);
  assert.ok(h.counts()[0]>=initial[0]);
  h.unit('1'); assert.deepEqual(h.report().rows.map(row=>row[0]),[A]);
  h.click('group','unknown'); assert.deepEqual(h.report().rows.map(row=>row[0]),[C]);
  vm.runInContext(`userDB.events=[{code:${JSON.stringify(C)},date:'2023-01-01',type:'测厚',thickness:7,datePrecision:'day'}];invalidateTubeDataCache()`,h.ctx);
  h.enter(); assert.deepEqual(h.report().rows.map(row=>row[0]),[C], '更换后的首个测厚事件也应纳入当前管段');
  assert.equal(h.report().rows[0][5],'—');
  vm.runInContext('userDB.events=[];invalidateTubeDataCache()',h.ctx); h.enter(); assert.deepEqual(h.report().rows,[]);
});

test('cells preserve distinct sources, contradictions and negative clauses; reports cover all drilldown pages',()=>{
  const note=(desc,sourceId,extra={})=>({code:A,date:'2025-03',datePrecision:'月',type:'无损检测',desc,sourceId,...extra});
  const neg=note('未见裂纹','r1');
  const h=setup([neg,{...neg,ts:4},note('发现裂纹','r2'),note('未见裂纹','r2'),note('疑似裂纹<script>','r3'),...Array.from({length:11},(_,i)=>note('发现裂纹','confirmed'+i)),note('未见裂纹','other',{code:B}),note('发现裂纹','auto',{type:'报废更换'})]);
  h.enter();h.click('mode','findings');h.unit('1');
  assert.deepEqual(h.report().rows.map(r=>r.slice(1)),[['裂纹','11','3','1']]);
  const before=h.counts();h.click('cell',JSON.stringify(['SLB','裂纹']));assert.match(h.els.tubeFindingsMatrix.innerHTML,/15 条证据/);
  h.click('detail-page','1');assert.match(h.els.tubeFindingsMatrix.innerHTML,/同源结论冲突/);assert.match(h.els.tubeFindingsMatrix.innerHTML,/&lt;script&gt;/);assert.match(h.els.tubeFindingsMatrix.innerHTML,/r1/);
  assert.deepEqual(h.counts(),before,'paging/export does not reclassify records');
  h.click('clear');assert.doesNotMatch(h.els.tubeFindingsMatrix.innerHTML,/同源结论冲突/);
});

test('surface and unit filters govern ranking, pagination, unknown group and full report scope',()=>{
  const E='1G-SMQ-SG-L001-U001-Q', F='2G-SMQ-SG-L001-U001-Q';
  const sameSurface=Array.from({length:12},(_,i)=>measurement(A.replace('003',String(i+10).padStart(3,'0')),'2025-01-01',6+i/10));
  const h=setup([...sameSurface,measurement(E,'2025-03-01',7,{spec:'Φ51×6'}),measurement(F,'2025-03-01',8,{spec:'Φ51×6'}),measurement(B,'2025-03-01',7),measurement(C,'2025-03-01',7,{material:'unmatched'})]);
  h.enter();h.click('mode','margin');h.unit('1');h.surface('SLB');
  const html=()=>h.els.tubeMarginRanking.innerHTML;
  assert.equal(h.focus(),'[data-tv-surface]');
  assert.match(html(),/可排序 12 根/);assert.match(html(),/不可判定 1 根/);
  assert.match(html(),/tv-axis-zero">0</);assert.match(html(),/tv-axis-near">\+0\.20</);
  assert.match(h.report().scope,/1号炉 · SLB/);
  assert.equal(h.report().rows.length,12);
  const before=h.counts(), axis=html().match(/--tv-zero:[^\"]+/)[0];
  h.click('page','1');assert.match(html(),/第 2 \/ 2 页/);assert.match(html(),/11\. 1G-SLB/);
  assert.equal(html().match(/--tv-zero:[^\"]+/)[0],axis);
  const code=h.report().rows[10][0];h.click('tube',code);assert.equal(h.focus(),'[data-tv-detail]');
  const afterDetail=h.counts();
  h.surface('SMQ');assert.equal(h.focus(),'[data-tv-surface]');assert.doesNotMatch(html(),/data-tv-detail/);
  assert.deepEqual(h.report().rows.map(r=>r[0]),[E]);assert.deepEqual(h.counts(),afterDetail,'surface filters reuse unit cache');
  h.click('group','unknown');assert.deepEqual(h.report().rows,[]);assert.doesNotMatch(html(),/class="tv-track"/);
  h.surface('SLB');assert.deepEqual(h.report().rows.map(r=>r[0]),[C]);assert.doesNotMatch(html(),/class="tv-track"|class="tv-axis"/);
});

test('zero baseline marks measured equality, negative and near-positive margins without reclassifying',()=>{
  const h=setup([measurement(A,'2025-01-01',6.39),measurement(B,'2025-01-01',6.49),measurement(C,'2025-01-01',6.69),measurement(D,'2025-01-01',6.7)]);
  h.enter();h.click('mode','margin');
  const html=h.els.tubeMarginRanking.innerHTML;
  assert.match(html,/≤ 0 mm：2 根/);assert.match(html,/不含 0）：1 根/);assert.match(html,/&gt; \+0\.20 mm：1 根/);
  assert.match(html,/class="tv-mark replace tv-mark-zero"/);
  assert.match(html,/class="tv-mark replace-soon"/);
  assert.deepEqual(h.report().rows.map(r=>r[5]),['-0.1','0','0.2','0.21']);
});

test('bubble matrix distinguishes mixed, negative-only and no evidence; counts and scope follow surface',()=>{
  const E=A.replace('SLB','SMQ');
  const note=(code,desc,sourceId)=>({code,date:'2025-03',datePrecision:'月',type:'无损检测',desc,sourceId});
  const h=setup([note(A,'发现裂纹','a1'),note(A,'发现裂纹','a2'),note(A,'疑似裂纹','a3'),note(A,'未见裂纹','a4'),note(E,'未见裂纹','e1'),note(E,'发现腐蚀','e2'),note(B,'发现裂纹','b1')]);
  h.enter();h.unit('1');h.click('mode','findings');
  const html=()=>h.els.tubeFindingsMatrix.innerHTML;
  assert.match(html(),/共 6 条观察/);assert.match(html(),/确认 2，待核实 1，否定 1/);
  assert.match(html(),/class="tv-bubble confirmed"><circle cx="22" cy="22" r="18\.00"/);
  assert.match(html(),/class="tv-bubble uncertain"><circle cx="22" cy="22" r="12\.73"/);
  assert.match(html(),/class="tv-no-evidence">—/);
  const negCell=html().match(/<button[^>]*aria-label="SMQ[^>]*裂纹：确认 0，待核实 0，否定 1"[^>]*>.*?<\/button>/)?.[0];
  assert.ok(negCell);assert.doesNotMatch(negCell,/<circle/);assert.match(negCell,/否定 1/);
  h.click('cell',JSON.stringify(['SMQ','裂纹']));assert.equal(h.focus(),'[data-tv-detail]');assert.match(html(),/e1/);
  const before=h.counts();h.surface('SLB');assert.doesNotMatch(html(),/data-tv-detail|SMQ/);assert.match(html(),/共 4 条观察/);
  assert.deepEqual(h.report().rows.map(r=>r.slice(1)),[['裂纹','2','1','1']]);assert.match(h.report().scope,/1号炉 · SLB/);
  assert.deepEqual(h.counts(),before);
  h.surface('RSH');assert.match(html(),/当前范围没有可分类/);assert.deepEqual(h.report().rows,[]);
});

test('hardness mode ranks active tubes against material reference bands and keeps unmatched materials separate',()=>{
  const E=A.replace('SLB','GGRQ');
  const hb=(code,date,hardness,material,extra={})=>({code,date,hardness,material,type:'硬度',datePrecision:'月',batch:'2026年1号机C修',...extra});
  const h=setup([
    hb(A,'2024-04',150,'SA-210C',{sourceId:'hb1'}),
    hb(A,'2026-04',110,'SA-210C',{sourceId:'hb2'}),
    hb(B,'2026-04',140,'SA-210C',{sourceId:'hb3'}),
    hb(E,'2026-04',275,'T91',{sourceId:'hb4'}),
    hb(C,'2026-04',190,'未知合金',{sourceId:'hb5'})
  ]);
  h.enter();h.click('mode','hardness');
  const html=()=>h.els.tubeMarginRanking.innerHTML;
  assert.match(html(),/有参考区间 3 根/);assert.match(html(),/无材质参考 1 根/);
  assert.match(html(),/超上限（硬化\/析出）：1 根/);assert.match(html(),/偏低（软化\/球化）：1 根/);
  const r=h.report();
  assert.equal(r.unit,'HB');
  assert.deepEqual(r.rows.map(row=>row[0]),[E,A,B]);
  assert.equal(r.rows[1][5],'-40');
  h.click('tube',A);assert.match(html(),/较首测变化 -40 HB/);assert.match(html(),/hb1/);assert.match(html(),/hb2/);
  h.click('group','unknown');assert.deepEqual(h.report().rows.map(row=>row[0]),[C]);
});

test('decision quadrant partitions tubes by thickness margin and multi-evidence pressure without fabricating scores',()=>{
  const h=setup([
    measurement(A,'2026-04-08',6.30),
    {code:A,date:'2026-04-08',datePrecision:'日',type:'无损检测',desc:'发现裂纹',sourceId:'q1'},
    measurement(B,'2026-04-08',6.95),
    {code:B,date:'2026-04-08',datePrecision:'日',type:'硬度',hardness:105,material:'SA-210C',sourceId:'q2'},
    measurement(C,'2026-04-08',7.25)
  ]);
  h.enter();h.click('mode','quadrant');
  const html=()=>h.els.tubeMarginRanking.innerHTML;
  assert.match(html(),/下次停炉必换区<\/span><strong>1 /);
  assert.match(html(),/安全运行区<\/span><strong>1 /);
  const r=h.report();
  assert.equal(r.title,'四维换管决策象限');
  assert.equal(r.rows[0][0],A);
  assert.equal(r.rows[0][1],'下次停炉必换区');
  assert.match(r.rows[2][4],/仅单维测厚依据/);
});

test('decision quadrant clusters dense overlapping tubes and supports zone/zoom filtering',()=>{
  const denseEvents = Array.from({length: 20}, (_, i) => measurement(`1G-SLB-WB-F000-R${String(i+1).padStart(3,'0')}-Q`, '2026-04-08', 7.20));
  denseEvents.push(measurement('1G-SLB-WB-F000-R050-Q', '2026-04-08', 6.30));
  const h = setup(denseEvents);
  h.enter(); h.click('mode', 'quadrant');
  const html = () => h.els.tubeMarginRanking.innerHTML;
  assert.match(html(), /tv-q-cluster/, '20 根同位密集安全管段应自动聚合成簇气泡');
  assert.match(html(), /含 1 个密集聚合簇/);
  h.click('qzone', 'risk');
  assert.match(html(), /当前显示 1 根/, '仅看风险/关注应过滤掉海量安全区绿点');
  h.click('qzone', 'all');
  const clKey = html().match(/data-tv="qcluster" data-key="([^"]+)"/)?.[1];
  assert.ok(clKey);
  h.click('qcluster', clKey);
  assert.match(html(), /聚合簇明细.*共 20 根密集管段/);
});

test('cockpit defaults to quadrant, renders panel profile, outage delta dumbbell, candidate basket and pending governance',()=>{
  const events = [
    // 多屏高过数据（测试屏间横向剖面 + 扩检相邻 ±2 屏建议 + 跨检修周期哑铃图）
    {code:'1G-GGRQ-GQ-L005-F003-Q',date:'2024-04',datePrecision:'月',spec:'Φ51×8',material:'SA-213T91',thickness:'6.10',hardness:'235',type:'测厚',batch:'2024年A修',sourceId:'p1'},
    {code:'1G-GGRQ-GQ-L005-F003-Q',date:'2026-04',datePrecision:'月',spec:'Φ51×8',material:'SA-213T91',thickness:'5.48',hardness:'268',type:'测厚',batch:'2026年C修',sourceId:'p2'},
    {code:'1G-GGRQ-GQ-L010-F002-Q',date:'2026-04',datePrecision:'月',spec:'Φ51×8',material:'SA-213T91',thickness:'6.45',type:'测厚',batch:'2026年C修',sourceId:'p3'},
    // 缺正式限值的 T91 ×11（测试待完善确认区按规格聚合治理卡片）
    {code:'1G-GGRQ-EXOUT-L005-B001-SQ-U',date:'2026-04',datePrecision:'月',spec:'Φ51×11',material:'SA-213T91',thickness:'9.80',type:'测厚',batch:'2026年C修',sourceId:'p4'}
  ];
  const h = setup(events);
  h.enter();
  const html = () => h.els.tubeMarginRanking.innerHTML;
  // 1. 默认首屏就是四维换管决策象限 + 待完善确认区闭环治理看板
  assert.match(html(), /四维换管决策象限图/);
  assert.match(html(), /按规格\/缺失根因闭环治理/);
  assert.match(html(), /Φ51×11 · SA-213T91/);
  assert.match(html(), /补录此规格限值/);

  // 2. 点击单管展开主从联动双栏诊断舱并测试停炉候选篮加入/推送报告
  h.click('tube', '1G-GGRQ-GQ-L005-F003-Q');
  assert.match(html(), /单管主从联动诊断舱/);
  h.click('basket-toggle', '1G-GGRQ-GQ-L005-F003-Q');
  assert.match(html(), /停炉候选篮 <strong>1<\/strong>/);
  h.click('basket-open');
  assert.match(html(), /下次停炉换管 \/ 割管重点候选篮（共 1 根）/);
  h.click('basket-report');

  // 3. 屏间横向风险剖面图 + 相邻 ±2 屏扩检识别
  h.click('mode', 'panel-profile');
  assert.match(html(), /屏间横向风险剖面图/);
  assert.match(html(), /对称扩检相邻 ±2 屏/);
  assert.equal(h.report().title, '屏间横向风险剖面');

  // 4. 跨检修周期劣化对比哑铃图（2024-04 -> 2026-04 减薄 -0.62mm）
  h.click('mode', 'outage-delta');
  assert.match(html(), /跨检修周期劣化对比/);
  assert.match(html(), /-0\.62 mm（6\.1→5\.48）/);
  assert.equal(h.report().title, '跨检修周期壁厚减薄对比');
  h.click('delta-kind', 'hardness');
  assert.match(html(), /\+33 HB（235→268）/);
});
