import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
const src = readFileSync(new URL('../assets/app/workload-viz-v1.js', import.meta.url), 'utf8');
const app = readFileSync(new URL('../assets/app/app-v7.9.js', import.meta.url), 'utf8');
const base = vm.createContext({}); vm.runInContext(src, base);
const api = base.BTWorkloadViz;

test('按检修批次聚合，未标明批次单列，同日多次测量保留，更换登记与自动事件不重计', () => {
  const a = { date:'2026-04', datePrecision:'月', batch:'2026年1号机C修', code:'1G-SLB-A', type:'测厚' };
  const b = { ...a, date:'2026/04/08', datePrecision:'日' };
  const c = { date:'2025-10', sourceId:'2025年2号机C修!R1#1', code:'2G-SLB-A', type:'硬度' };
  const d = { date:'2020', code:'1G-SLB-B', type:'测厚' };
  const rep = { date:'2026年4月8日', batch:'2026年1号机C修', oldCode:a.code, newCode:a.code };
  const events = [a, b, {...b}, {...a,type:'射线检测'}, c, d, {...a,type:'检修维护',desc:'计划项：检查'}, {...b,type:'报废更换'}, {...b,type:'安装投运'}];
  const m = api.batchData(events,[rep]);
  assert.deepEqual(Array.from(m.groups, g => g.key), ['2025年2号机C修','2026年1号机C修','未标明检修批次']);
  const c2026 = m.groups[1]; assert.equal(c2026.total,5);
  assert.equal(c2026.cells.get('测厚').length,3); assert.equal(c2026.cells.get('无损检测').length,1);
  assert.equal(c2026.cells.get('更换登记')[0],rep); assert.equal(c2026.cells.get('测厚')[0],a);
  assert.equal(m.groups[0].cells.get('硬度')[0],c);
  assert.equal(m.groups[2].cells.get('测厚')[0],d);
  assert.equal(a.date,'2026-04'); assert.equal(m.unbatched,1); assert.equal(m.excluded,3);
  assert.equal(api.batchData([],[]).total,0);
});

// 原页面的实际筛选、分页和缓存执行在同一个上下文，记录渲染挂钩收到的分页前数组。
test('图与表共用机组、受热面、管码、日期、事件类型，编辑后刷新且翻页不截断统计', () => {
  const code='1G-SLB-WB-F000-R015-Q';
  const row = { boiler:'1', code, date:'2026-04', type:'硬度', desc:'硬度复查' };
  const events = Array.from({length:132},(_,i)=>({...row,ts:i+1}));
  events.push({...row,boiler:'2',ts:140}, {...row,date:'2024-03',ts:141}, {...row,code:code.replace('015','016'),ts:142});
  const rep = {boiler:'1',oldCode:'1G-GGRQ-OLD',newCode:code,date:'2026-04-09',ts:143};
  const storage = new Map([['boiler_user_db',JSON.stringify({events,replacements:[rep]})]]);
  const elements=new Map();
  for (const [id,value] of Object.entries({'dm-batch-boiler':'1','dm-code-search':'015','dm-date-from':'2026-04-01','dm-date-to':'2026-04-30','dm-table-body':'','dm-rep-table-body':'','dm-type-search':'','clock':''})) {
    elements.set(id,{value,style:{},dataset:{},innerHTML:'',classList:{contains:()=>false}});
  }
  let args;
  const ctx=vm.createContext({ console, setInterval:()=>0,setTimeout:()=>0, URLSearchParams,
    location:{protocol:'file:',search:'',hash:''},window:{BTWorkloadViz:{renderMonthly:(...input)=>{args=input;}}},
    localStorage:{getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,v)},
    document:{getElementById:id=>elements.get(id),addEventListener(){},querySelector:s=>s==='.view.active'?{id:'view-datamgr'}:null,querySelectorAll:s=>s.includes(':checked')?[{value:'SLB'}]:[]}
  });
  vm.runInContext(app.slice(0,app.indexOf('// ========== INIT ==========')),ctx);
  ctx.renderDataManagerTables();
  assert.equal(args[0].length,132); assert.equal(args[1].length,1); assert.equal(args[2].boiler,'1');
  assert.equal(elements.get('dm-table-body').innerHTML.split('<tr').length-1,50);
  ctx.dmGoPage(1); assert.equal(api.monthlyData(args[0],args[1]).total,133);
  elements.get('dm-type-search').value='硬度';ctx.renderDataManagerTables();assert.equal(args[1].length,0);
  vm.runInContext("userDB.events[0].type='金相分析';invalidateTubeViews();renderDataManagerTables()",ctx);
  assert.equal(args[0].length,131);
});

test('年限采用原检修分层边界，每根管只入一格，未见记录与无效年限不混同', () => {
  const aging = vm.runInNewContext(`(${app.slice(app.indexOf('function classifyInspectionAging('), app.indexOf('function maintenanceOverdueAction(')).trim()})`);
  const rows = [null,0,5.99,6,7.99,8,9.99,10,11.99,12,19].map((yearsSince,i) => ({code:`A${i}`,sys:'SLB',hasRecord:yearsSince!==null,yearsSince, ...aging(yearsSince,yearsSince!==null)}));
  rows.push({code:'x',sys:'SLB',hasRecord:true,yearsSince:null,threshold:12},{code:'y',sys:'SMQ',hasRecord:false});
  const m=api.heatData(rows,'SLB');assert.equal(m.total,12);assert.deepEqual(Array.from(m.columns,c=>m.groups[0].cells.get(c).length),[1,2,2,2,2,2,1]);
  assert.equal(api.heatData(rows,'all').total,13);assert.equal(api.heatData(rows,'GZRQ').groups.length,0);
});

// 最小 DOM 驱动实际原生按钮监听器，不运行拼接的 HTML，也不依赖第三方浏览器包。
function domFixture({ explicit = false } = {}) {
  const ids=new Map(), opened=[], reports=[], inserted=[];
  class Node {
    constructor(tag){
      Object.assign(this,{tag,dataset:{},attrs:{},children:[],events:{},textContent:''});
      this.style={setProperty:(k,v)=>{this.style[k]=String(v);}};
      this.classList={add:c=>{this.className=[...new Set([...(this.className || '').split(' ').filter(Boolean), c])].join(' ');}};
    }
    set id(value){ids.set(value,this);}
    append(...nodes){for(const n of nodes) if(n instanceof Node) n.parentNode=this;this.children.push(...nodes);}
    replaceChildren(...nodes){for(const n of this.children) if(n instanceof Node) n.parentNode=null;this.children=[];this.append(...nodes);}
    before(node){inserted.push([this,node]);} closest(){return this;} focus(){this.focused=true;} scrollIntoView(){}
    setAttribute(k,v){this.attrs[k]=v;} addEventListener(k,fn){this.events[k]=fn;}
    click(){assert.ok(!this.disabled);this.events.click();}
    *tree(){yield this;for(const c of this.children)if(c instanceof Node)yield* c.tree();}
    querySelector(){return null;}
    find(fn){const result=[...this.tree()].find(fn);assert.ok(result,'目标存在');return result;}
  }
  if (explicit) ['dm-workload-viz','maintenance-overdue-heatmap'].forEach(id=>{new Node('section').id=id;});
  else ['dm-table-body','maintenanceOverdueBody'].forEach(id=>{new Node('tbody').id=id;});
  const ctx=vm.createContext({window:{addOperationalVizToReport:r=>reports.push(r),openTubeProfile:c=>opened.push(c)},document:{createElement:t=>new Node(t),getElementById:id=>ids.get(id)}});vm.runInContext(src,ctx);
  return {viz:ctx.window.BTWorkloadViz,ids,reports,opened,inserted};
}
const text=t=>n=>n.textContent===t;
const css=c=>n=>n.className?.split(' ').includes(c);
const exactRows=host=>host.find(css('wv-matrix')).find(n=>n.tag==='tbody').children;
test('检修图完整命中超过 120 根，可翻到末页开档案，重绘与模式切换保留明细，清除恢复完整报告',()=>{
  const {viz,ids,reports,opened,inserted}=domFixture();
  const rows=Array.from({length:131},(_,i)=>({boiler:'1',sys:'SLB',label:'水冷壁',code:`1G-SLB-${i}`,hasRecord:false}));
  const opts={boiler:'1',surface:'all',startYear:2026};viz.renderHeatmap(rows,opts);
  const host=ids.get('maintenance-overdue-heatmap');assert.deepEqual(inserted,[[ids.get('maintenanceOverdueBody'),host]]);
  host.find(n=>css('wv-segment')(n) && n.attrs['aria-label']==='SLB · 水冷壁，未见记录，131 / 131 根（100.0%），查看明细').click();
  for(let i=0;i<5;i++)host.find(text('下一页')).click();
  viz.renderHeatmap(rows,opts);host.find(text('显示 126–131，第 6/6 页'));
  host.find(text('按管数')).click();assert.equal(host.find(text('按管数')).focused,true);
  host.find(text('显示 126–131，第 6/6 页'));host.find(text('1G-SLB-130')).click();assert.deepEqual(opened,['1G-SLB-130']);
  host.find(text('加入报告')).click();assert.deepEqual(Array.from(reports[0].rows[0]).slice(2),['131','131','100.0%']);assert.match(reports[0].scope,/1号机组.*2026.*按管数.*未见记录/);
  host.find(text('清除图上选择')).click();assert.equal(host.find(css('wv-segment')).attrs['aria-pressed'],'false');
  host.find(text('加入报告')).click();assert.equal(reports[1].columns.length,8);assert.equal(reports[1].rows[0][1],'131');
  viz.renderHeatmap([],{...opts,boiler:'2'});host.find(text('当前范围内没有台账管位。'));assert.equal(host.find(text('加入报告')).disabled,true);
});
test('检修批次明细保留原始日期、旧新管码，图选不修改登记与批量筛选',()=>{
  const {viz,ids,reports,opened}=domFixture();
  const scope={boiler:'2',sys:['SLB'],typeFilter:'',codeQuery:'WB',dateRange:{from:'2025-01-01',to:''}};
  const r={boiler:'2',batch:'2025年2号机C修',oldCode:'2G-SLB-WB-OLD',newCode:'2G-SLB-WB-NEW',date:'2025-02',reason:'检修更换',ts:101};
  viz.renderMonthly([],Object.freeze([Object.freeze(r)]),scope);const host=ids.get('dm-workload-viz');
  host.find(n=>n.attrs['aria-label']==='2025年2号机C修，更换登记，1条，查看明细').click();host.find(text(r.reason));host.find(text(r.oldCode)).click();host.find(text(r.newCode)).click();assert.deepEqual(opened,[r.oldCode,r.newCode]);
  host.find(text('加入报告')).click();assert.deepEqual(Array.from(reports[0].rows[0]),['2025年2号机C修','更换登记','1']);assert.match(reports[0].scope,/2号机组.*SLB.*WB.*2025-01-01/);
  viz.renderMonthly([],[],scope);assert.equal(host.find(text('加入报告')).disabled,true);
});

test('显式检修批次容器先画分类堆叠图：按停炉批次对比，整柱和色块对应不同明细',()=>{
  const {viz,ids,reports,inserted}=domFixture({explicit:true});
  const scope={boiler:'all',sys:[],typeFilter:'',codeQuery:'',dateRange:{from:'',to:''}};
  const b24={date:'2024-04',batch:'2024年1号机C修',code:'1G-SLB-24',type:'硬度'};
  const b26={date:'2026-04-02',batch:'2026年1号机C修',code:'1G-SLB-26',type:'测厚'};
  const rep={date:'2026-04',batch:'2026年1号机C修',oldCode:'1G-SLB-OLD',newCode:'1G-SLB-NEW'};
  viz.renderMonthly([b26,b24,{...b26,code:'1G-SLB-26-2'}],[rep],scope);
  const host=ids.get('dm-workload-viz'), chart=host.find(css('wv-month-chart'));
  assert.deepEqual(inserted,[]);
  assert.deepEqual([...chart.tree()].filter(css('wv-month-label')).map(n=>n.textContent),['2024年1号机C修','2026年1号机C修']);
  const stacks=[...chart.tree()].filter(css('wv-month-stack'));
  assert.ok(Math.abs(parseFloat(stacks[0].style['--wv-size']) - 100/3) < 1e-9);
  assert.equal(stacks[1].style['--wv-size'],'100%');
  assert.deepEqual(stacks[1].children.map(n=>n.dataset.tone),['cyan','replacement']);
  assert.ok(Math.abs(stacks[1].children.reduce((total,n)=>total+parseFloat(n.style['--wv-size']),0) - 100) < 1e-9);
  assert.match(host.find(css('wv-insight')).textContent,/2026年1号机C修，3 条.*测厚（2 条）/);
  assert.equal(host.find(css('wv-breakdown')).open,false);
  stacks[1].children[1].click();host.find(text(rep.oldCode));
  assert.ok(![...host.tree()].some(text(b26.code)));
  assert.equal(stacks[1].children[1].attrs['aria-pressed'],'true');
  const batchHit=chart.find(n=>css('wv-month-hit')(n) && n.attrs['aria-label'].startsWith('2026年1号机C修'));
  batchHit.click();host.find(text(b26.code));host.find(text(rep.oldCode));
  assert.equal(stacks[1].children[1].attrs['aria-pressed'],'false');
  assert.equal(batchHit.attrs['aria-pressed'],'true');
  host.find(text('加入报告')).click();
  assert.deepEqual(Array.from(reports[0].rows[0]),['2026年1号机C修','合计','3']);
  host.find(text('清除图上选择')).click();host.find(text('加入报告')).click();
  assert.deepEqual(Array.from(reports[1].rows,r=>Array.from(r)),[['2024年1号机C修','0','1','0','1'],['2026年1号机C修','2','0','1','3']]);
});

test('检修比例以单一受热面为分母，管数模式共用数量轴，报告和精确值一致',()=>{
  const {viz,ids,reports}=domFixture({explicit:true});
  const known={sys:'SLB',hasRecord:true,yearsSince:8,threshold:8,lastDate:'2018-07',lastType:'测厚',lastSource:'历史台账'};
  const rows=[known, {...known,hasRecord:false}, ...Array.from({length:4},()=>({sys:'SMQ',hasRecord:false}))];
  const opts={boiler:'1',surface:'all',startYear:2026};
  const host=ids.get('maintenance-overdue-heatmap');
  const stacks=()=>[...host.find(css('wv-heat-chart')).tree()].filter(css('wv-heat-stack'));
  viz.renderHeatmap(rows,opts);
  assert.equal(host.find(text('按比例')).attrs['aria-pressed'],'true');
  assert.deepEqual(stacks().map(s=>s.style['--wv-size']),['100%','100%']);
  assert.deepEqual(stacks()[0].children.map(n=>n.style['--wv-size']),['50%','50%']);
  assert.equal(exactRows(host)[0].children[1].children[0].textContent,'50.0%（1 根）');
  host.find(text('加入报告')).click();assert.equal(reports[0].rows[0][1],'50.0%（1 根）');
  stacks()[0].children[1].click();host.find(text(known.lastDate));host.find(text(known.lastSource));
  host.find(text('按管数')).click();
  assert.deepEqual(stacks().map(s=>s.style['--wv-size']),['50%','100%']);
  assert.equal(stacks()[0].children[1].attrs['aria-pressed'],'true');
  assert.equal(exactRows(host)[0].children[1].children[0].textContent,'1');
  viz.renderHeatmap(rows,{...opts,surface:'SMQ'});
  assert.equal(stacks().length,1);assert.equal(host.find(text('按管数')).attrs['aria-pressed'],'true');
  assert.ok(![...host.tree()].some(text(known.lastSource)));
});

test('百分比舍入不把非空分档显示成零或百分之百',()=>{
  const {viz,ids,reports}=domFixture({explicit:true});
  const rows=Array.from({length:2001},(_,i)=>({sys:'SLB',hasRecord:i===0,yearsSince:0,threshold:0}));
  viz.renderHeatmap(rows,{boiler:'1',surface:'all',startYear:2026});
  const host=ids.get('maintenance-overdue-heatmap');
  host.find(text('加入报告')).click();
  assert.deepEqual(Array.from(reports[0].rows[0]).slice(1,3),['>99.9%（2000 根）','<0.1%（1 根）']);
});
