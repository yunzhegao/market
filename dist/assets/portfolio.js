"use strict";
// Account selection is a read projection. The portfolio, journal edits and backups
// always retain all accounts. Each page owns its selection, not its own risk limits.
const policyKey="market-dd-policy-v1";
const policyDefault={warning:10,stop:12,reduce:13,reduceUpper:14,limit:15};
const policyFields=Object.keys(policyDefault);
function validPolicy(p){
  return policyFields.every((key,i)=>Number.isFinite(p?.[key]) && p[key]>(i?p[policyFields[i-1]]:0) && p[key]<100 && Math.abs(p[key]*100-Math.round(p[key]*100))<1e-8);
}
function policyRead(){
  const p=localRead(policyKey,null);
  return validPolicy(p)?p:{...policyDefault};
}
let drawPolicy=policyRead();
function policyRates(){return Object.fromEntries(policyFields.map(k=>[k,drawPolicy[k]/100]));}
function scopePageKey(){
  return "market-account-view-v1:"+JSON.stringify([portfolio.name,portfolioSimulationPage?"simulation":simulationRequested?"simulation-preview":portfolioRiskPage?"risk":"portfolio"]);
}
let scopeSelected=[], scopeNames=[], scopeStorage="", scopeSuffix="", scopeView, scopeBook, scopeFailure="";
const scopedPortfolio=()=>scopeView??portfolio;
const scopedJournal=()=>scopeBook??readPrivateJournal();
const scopeLabel=()=>scopeSelected.length?scopeSelected.join(" + "):"全部账户";
const scopeHas=row=>!scopeSelected.length || scopeSelected.includes(row.account);
function scopeId(){return scopeSelected.length?"::"+JSON.stringify(scopeSelected):"";}
function validAccountValues(values,amount){
  if(!values || typeof values!=="object" || Array.isArray(values) || !Number.isFinite(amount))return false;
  const entries=Object.entries(values);
  return entries.length>0 && entries.length<=400 && entries.every(([name,value])=>name.trim() && name.length<=90 && Number.isFinite(value)) &&
    Math.abs(entries.reduce((n,[,v])=>n+v,0)-amount)<.005001;
}
function importAccountValues(file){
  if(demo || !portfolio.journalId)throw Error("请先恢复含流水的组合备份。");
  if(file.version!==1 || !currencyValid(file.currency) || !Array.isArray(file.rows) || !file.rows.length || file.rows.length>10000)throw Error("分账户估值格式有误。");
  const map=new Map(file.rows.map(x=>[x?.id,x]));
  if(map.size!==file.rows.length)throw Error("估值编号重复。");
  const book=readPrivateJournal();
  const entries=book.entries.map(e=>{
    if(!map.has(e.id))return e;
    const row=map.get(e.id);
    if(e.kind!=="equity" || row.date!==e.date || e.currency!==file.currency || !validAccountValues(row.values,e.amount))
      throw Error(e.date+" 的估值与原记录不符，未写入。");
    if(e.accountValues && [...new Set([...Object.keys(e.accountValues),...Object.keys(row.values)])].some(k=>e.accountValues[k]!==row.values[k]))
      throw Error(e.date+" 已有不同的分账户估值，未覆盖。");
    map.delete(e.id);
    return {...e,accountValues:row.values};
  });
  if(map.size)throw Error("有 "+map.size+" 条估值找不到对应原记录，请核对组合备份。未写入。");
  if(!localWrite(portfolioJournalPrefix+portfolio.journalId,{...book,entries}))throw Error("浏览器空间不足，未保存。");
  return "已核对 "+file.rows.length+" 个估值日，原流水和持仓未改动";
}
function scopedHistory(history){
  if(!history)return null;
  function project(s){
    if(!s)return null;
    const accounts=(s.accounts??[]).filter(scopeHas);
    return {...s,id:s.id+scopeSuffix,accounts,holdings:navHoldings(accounts)};
  }
  return {reference:project(history.reference),snapshots:history.snapshots.map(project)};
}
function scopeReadBook(book){
  if(!scopeSelected.length)return book;
  const entries=[], closing=book.closingMark;
  let closingMark, missing=0;
  for(const e of book.entries){
    if(e.kind!=="equity"){
      if(e.kind==="transfer" && e.toAccount){
        const sent=scopeHas(e), received=scopeSelected.includes(e.toAccount);
        if(sent!==received)entries.push({...e,account:received?e.toAccount:e.account,kind:received?"deposit":"withdrawal",note:"内部划转 · "+e.account+" → "+e.toAccount});
        else if(sent)entries.push(e);
      }else if(scopeHas(e))entries.push(e);
      continue;
    }
    const last=closing?.date===e.date && closing.base===e.currency && Math.abs(closing.nav-e.amount)<.005;
    const positions=last?closing.positions.filter(scopeHas):[];
    let amount;
    if(validAccountValues(e.accountValues,e.amount)){
      amount=scopeSelected.reduce((s,n)=>s+(Object.hasOwn(e.accountValues,n)?e.accountValues[n]:0),0);
    }else if(last){
      const value=x=>x.quantity*x.price*(closing.rates[closing.base]??(closing.base==="USD"?1:NaN))/(closing.rates[x.currency]??(x.currency==="USD"?1:NaN));
      const total=closing.positions.reduce((a,r)=>a+value(r),0);
      if(Math.abs(total-e.amount)<.011)amount=positions.reduce((a,r)=>a+value(r),0);
    }
    if(!Number.isFinite(amount)){
      if(!e.pending && e.date>=book.coverage?.from && e.date<=book.coverage?.to)missing++;
      continue;
    }
    amount=Math.round(amount*100)/100;
    if(last)closingMark={...closing,positions,nav:amount};
    const {accountValues,...point}=e;
    entries.push({...point,amount,holdings:e.holdings?.filter(scopeHas),note:"重建估值 · "+scopeLabel()});
  }
  // A new account starts just before its first funding, not on the portfolio's opening day.
  const points=entries.filter(r=>r.kind==="equity"&&!r.pending&&r.date>=book.coverage?.from&&r.date<=book.coverage?.to)
    .sort((a,b)=>a.date.localeCompare(b.date));
  const first=points.findIndex(p=>p.amount>0);
  const from=first>0?points[first-1].date:book.coverage?.from;
  let coverage=book.coverage?{...book.coverage,from}:null;
  if(missing){
    coverage=null;
    scopeFailure="有 "+missing+" 条历史估值缺少账户明细。请用「导入」补充分账户估值，当前不计算该范围的历史收益和回撤。";
  }
  const history=book.brokerHistory;
  const matchScope=name=>scopeSelected.includes(name) || (name==="嘉信"&&scopeSelected.includes("Schwab"));
  return {entries:entries.filter(e=>e.kind!=="equity" || !from || e.date>=from),coverage,closingMark,
    flowConvention:book.flowConvention,brokerHistory:history?{periods:history.periods.filter(r=>matchScope(r.scope)),
      archivedEntries:history.archivedEntries.filter(scopeHas)}:null,
    rawLedger:book.rawLedger?.filter(r=>scopeHas(r)||(scopeSelected.includes("IBKR")&&/^IBKR \d+$/.test(r.account))),
    signedSnapshots:book.signedSnapshots?.map(s=>({...s,accounts:s.accounts.filter(scopeHas)}))};
}
function refreshScope(){
  const book=demo?emptyJournal():readPrivateJournal();
  const names=new Set(portfolio.positions.map(x=>x.account));
  for(const row of book.entries){
    if(row.account)names.add(row.account);
    if(row.toAccount)names.add(row.toAccount);
    for(const k of Object.keys(row.accountValues??{}))names.add(k);
  }
  for(const row of portfolio.navHistory?.snapshots??[])for(const a of row.accounts??[])names.add(a.account);
  scopeNames=[...names].filter(Boolean).sort((a,b)=>a.localeCompare(b,"zh-CN"));
  const key=scopePageKey(), bookChanged=scopeStorage!==key;
  if(bookChanged){
    const saved=simulationRequested?localRead("market-account-view-v1:"+JSON.stringify([portfolio.name,"simulation"]),[]):localRead(key,[]);
    scopeSelected=Array.isArray(saved)?saved:[];
    scopeStorage=key;
  }
  const desired=scopeNames.filter(n=>scopeSelected.includes(n));
  scopeSelected=desired.length===scopeNames.length?[]:desired;
  const suffix=scopeId(), changed=suffix!==scopeSuffix || bookChanged || scopeView?.journalId!==portfolio.journalId;
  scopeFailure="";
  scopeSuffix=suffix;
  scopeView=!suffix?portfolio:{...portfolio,positions:portfolio.positions.filter(scopeHas),navHistory:scopedHistory(portfolio.navHistory)};
  scopeBook=scopeReadBook(book);
  if(changed){
    simulationOrdersKey=allOrdersKey+suffix;
    simulationExchangesKey=allExchangesKey+suffix;
    orders=demo?[]:readPlanRows(simulationOrdersKey).filter(scopeHas);
    exchanges=demo?[]:readPlanRows(simulationExchangesKey).filter(scopeHas);
    realRiskView.selected=navView.selected=performanceView.selected=null;
    realRiskView.result=realRiskView.window=realRiskView.settingsKey=null;
    resetRollingSelections();
    for(const id of ["funding-account","allocation-account"])if(by(id))by(id).selectedIndex=0;
    if(by("target-form")){
      const form=by("target-form");form.reset();
      form.elements.unit.dispatchEvent(new Event("change"));
      by("target-status").textContent="";
      if(by("simulation-plan-status"))by("simulation-plan-status").textContent="";
    }
    drawOrders();
    if(portfolioSimulationPage)drawExchanges();
  }
  const list=by("scope-list");
  const markup=["全部账户",...scopeNames].map((n,i)=>'<button type="button" data-account-index="'+i+'" aria-pressed="'+(i?scopeSelected.includes(n):!suffix)+'">'+esc(n)+'</button>').join("");
  if(list.dataset.markup!==markup){list.innerHTML=markup;list.dataset.markup=markup;}
  by("scope-count").textContent=scopeNames.length>1?(suffix?"已选 "+scopeSelected.length+" / "+scopeNames.length:"可多选"):"";
  const note=by("scope-note");
  note.textContent=[scopeFailure,suffix&&!scopeView.positions.length?"所选账户当前无持仓或现金，仍可查看已有的历史记录。":"",portfolioSimulationPage&&suffix?"当前范围的模拟草稿单独保存。":""].filter(Boolean).join(" ");
  note.hidden=!note.textContent;
  if(by("edit-portfolio") && by("edit-portfolio").tagName==="BUTTON")by("edit-portfolio").textContent=suffix?"编辑全部持仓":"编辑持仓";
  if(by("journal-checkpoint")){
    by("journal-checkpoint").hidden=!!suffix;
    by("journal-kind").querySelector('option[value="equity"]')?.toggleAttribute("disabled",!!suffix);
  }
  const field=by("real-budget-limit");
  if(field)field.value=drawPolicy.limit;
}
function initScope(){
  by("scope-list").addEventListener("click",e=>{
    const b=e.target.closest("[data-account-index]");
    if(!b)return;
    const index=+b.dataset.accountIndex, name=scopeNames[index-1];
    const selected=new Set(scopeSelected);
    if(!index)selected.clear();
    else if(selected.has(name))selected.delete(name);
    else selected.add(name);
    scopeSelected=scopeNames.filter(n=>selected.has(n));
    if(scopeSelected.length===scopeNames.length)scopeSelected=[];
    const ok=localWrite(scopePageKey(),scopeSelected);
    draw();
    by("scope-list").querySelector('[data-account-index="'+index+'"]')?.focus({preventScroll:true});
    if(!ok)by("scope-count").textContent="仅本次有效";
    refreshNavHistory(portfolio,livePortfolio,demo,true);
    refreshPerformance();
    if(!demo&&livePortfolio){loadRates();refreshPortfolioQuotes();}
  });
  const modal=by("policy-editor"), fields=by("policy-inputs");
  fields.innerHTML=["警戒","停买","减仓起点","减仓终点","回撤上限"].map((label,i)=>'<label>'+label+'<input id="pol-'+policyFields[i]+'" type="number" min="0.01" max="99.99" step="0.01" required>%</label>').join("");
  function fill(p){
    by("policy-error").textContent="";
    for(const k of policyFields)by("pol-"+k).value=p[k];
  }
  function open(){fill(drawPolicy);modal.showModal();}
  by("scope-policy").onclick=open;
  by("policy-cancel").onclick=()=>modal.close();
  by("policy-reset").onclick=()=>fill(policyDefault);
  by("real-budget-limit")?.addEventListener("click",open);
  by("policy-form").onsubmit=e=>{
    e.preventDefault();
    const p=Object.fromEntries(policyFields.map(k=>[k,by("pol-"+k).valueAsNumber]));
    if(!validPolicy(p)){by("policy-error").textContent="请按警戒、停买、减仓起点、减仓终点、上限的顺序逐项提高。";return;}
    if(!localWrite(policyKey,p)){by("policy-error").textContent="浏览器无法保存，请检查可用空间。";return;}
    drawPolicy=p;
    modal.close();
    draw();
  };
  window.addEventListener("storage",e=>{if(e.key===policyKey){drawPolicy=policyRead();draw();}});
  refreshScope();
}

"use strict";

// Display currency is a browser preference, independent of imports and trade currencies.
const displayKey="market-display-currency";
function displayCurrency(){
  const code=localRead(displayKey,"USD");
  return currencyValid(code)?code:"USD";
}
function applyDisplayCurrency(code){
  if(!currencyValid(code))return;
  portfolio={...portfolio,base:code};
  by("base-currency").value=code;
  draw();
  refreshNavHistory(portfolio,livePortfolio,demo,true);
  refreshPerformance(true);
  loadRates();
}
// A display change cannot change the denomination of the source journal.
// Translate its amounts at one common factor. Never write this view back to storage.
function monetaryView(book,base){
  const v=valuationMode,source=v.native,scale=v.scale;
  if(book.displayBase===base || base!==portfolio.base || !source || source===base || !(scale>0))return book;
  const entries=book.entries.map(e=>{
    if(e.kind==="equity" && e.currency===source)
      return {...e,currency:base,amount:e.amount*scale};
    if(!journalKinds[e.kind]?.external)return e;
    const original=e.currency===source?e.amount:e.conversion?.currency===source?e.conversion.amount:null;
    if(!fnum(original))return e;
    return {...e,original:e,currency:base,amount:original*scale};
  });
  return {...book,entries,displayBase:base};
}

const savedPortfolio = readPortfolioBook();
let portfolio;
try { portfolio = savedPortfolio ? normalizePortfolio(savedPortfolio) : blankPortfolio(); }
catch { portfolio = blankPortfolio(); }
portfolio.base=displayCurrency();
const portfolioFxKey = "market-portfolio-fx-cache-v1";
const portfolioQuoteKey = "market-portfolio-quote-cache-v1";
const savedFx = localRead(portfolioFxKey,{});
let autoRates = savedFx.rates ?? {};
let fxInfo = savedFx.label ?? "";
let fxRequest = 0;
let activeFxDate = savedFx.date;
const portfolioRiskPage = Boolean(by("risk-title"));
const portfolioSimulationPage = Boolean(by("simulation-title"));
const portfolioHoldingsPage = !portfolioRiskPage && !portfolioSimulationPage;
const simulationRequested = portfolioRiskPage && new URLSearchParams(location.search).get("simulation")==="1";
const allOrdersKey = "market-portfolio-simulation-v1";
const allExchangesKey = "market-portfolio-exchanges-v1";
let simulationOrdersKey=allOrdersKey, simulationExchangesKey=allExchangesKey;
function readPlanRows(key) {
  const saved = localRead(key,[]);
  return Array.isArray(saved) ? saved.filter(row => row && typeof row === "object") : [];
}
let orders = readPlanRows(simulationOrdersKey);
let exchanges = readPlanRows(simulationExchangesKey);
const saveSimulationOrders = () => demo || localWrite(simulationOrdersKey,orders);
const saveSimulationExchanges = () => demo || localWrite(simulationExchangesKey,exchanges);
function resetSimulationTransactions() {
  orders = [];
  exchanges = [];
  saveSimulationOrders();
  saveSimulationExchanges();
  if (portfolioSimulationPage) drawExchanges();
}
let editor;
let demo = false;
let persistenceWarning = "";
let databaseVersion = null;
let pendingSave = false;
let portfolioQuotes = localRead(portfolioQuoteKey,{});
let quotesLoading = false;
let livePortfolio = localRead("market-observation-live-prices",true);
const formatter = new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Shanghai",year:"numeric",month:"2-digit",day:"2-digit"});
const editorDialog = by("portfolio-dialog");

const sampleAccount = "演示账户";
const sample = {
  name:"演示组合", base:"USD", date:"", rates:{}, scenarios:defaultScenarios,
  positions:[
    {account:sampleAccount,symbol:"SPY",name:"标普 500 ETF",kind:"etf",currency:"USD",quantity:12,price:550,previous:544,cost:515,bucket:"core",role:"美股大盘底仓"},
    {account:sampleAccount,symbol:"AAPL",name:"苹果",kind:"stock",currency:"USD",quantity:8,price:190,previous:192,cost:175,bucket:"tech",role:"大型科技股敞口"},
    {account:sampleAccount,symbol:"NVDA",name:"英伟达",kind:"stock",currency:"USD",quantity:10,price:135,previous:131,cost:120,bucket:"tech",role:"半导体成长敞口"},
    {account:sampleAccount,symbol:"TLT",name:"美国长期国债 ETF",kind:"etf",currency:"USD",quantity:15,price:88,previous:87.5,cost:90,bucket:"duration",role:"长久期国债敞口"},
    {account:sampleAccount,symbol:"GLD",name:"黄金 ETF",kind:"etf",currency:"USD",quantity:5,price:235,previous:236,cost:220,bucket:"gold",role:"黄金敞口"},
    {account:sampleAccount,symbol:"USD",kind:"cash",currency:"USD",quantity:1500},
  ],
  weights:[
    {fund:"SPY",member:"AAPL",weight:6,date:"",source:"演示用权重"},
    {fund:"SPY",member:"NVDA",weight:5,date:"",source:"演示用权重"},
  ],
};

const options = (map,value)=>Object.entries(map).map(([key,label])=>'<option value="'+esc(key)+'"'+(key===value?' selected':'')+'>'+esc(label)+'</option>').join("");
const currencyOptions = value => options(Object.fromEntries(currencyList.map(x=>[x,x])),value);
const money = value => fmt(value);
const signedMoney = value => '<span class="'+tone(value)+'">'+plus(value)+'</span>';
const ratio = value => fnum(value) ? fmt(value)+"%" : "—";
const sectorOptions = value => options({"":"自动／未分类",...equitySectorNames}, value);
const navWeight = (value,nav) => fnum(value) && nav > 0 ? 100*value/nav : null;
const td = (value, cls = "") => '<td'+(cls?' class="'+cls+'"':'')+'>'+value+'</td>';

function table(element, headers, rows, empty = "暂无数据") {
  const head = '<thead><tr>'+headers.map(title=>'<th scope="col">'+esc(title)+'</th>').join("")+'</tr></thead>';
  const body = rows.length ? rows.map(cells=>'<tr>'+cells.join("")+'</tr>').join("") :
    '<tr><td colspan="'+headers.length+'">'+esc(empty)+'</td></tr>';
  by(element).innerHTML = head+'<tbody>'+body+'</tbody>';
}

async function updateDatabase(mode, fields = {}) {
  if (pendingSave) throw new Error("上一项修改正在保存");
  pendingSave = true;
  try {
    const response = await fetch("./api/portfolio",{
      method:"PUT",headers:{"Content-Type":"application/json"},cache:"no-store",
      body:JSON.stringify({mode,version:databaseVersion,...fields}),signal:AbortSignal.timeout(12000),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "数据库保存失败");
    databaseVersion = data.version;
    return data;
  } finally {pendingSave=false;}
}

async function writePortfolio(next, restoredHistory = null) {
  const savedHistory = databaseVersion === null ? normalizeNavHistory(readPortfolioBook()?.navHistory) : null;
  const previous = restoredHistory ?? savedHistory
    ?? portfolio.navHistory ?? migrateNavHistory();
  next = recordNavHoldings(next,previous);
  if (databaseVersion !== null && !cryptoLocalBook(next)) {
    const {journalId,...databasePortfolio} = next;
    await updateDatabase("save",{portfolio:databasePortfolio});
  }
  const saved = localWrite(storageKeys.portfolio,next);
  if (!saved && cryptoLocalBook(next)) throw new Error("浏览器未允许保存本机组合，请保留组合备份。");
  portfolio = {...next,base:displayCurrency()};
  if (cryptoLocalBook(next)) databaseVersion = null;
  demo = false;
  navStorageError = !saved;
  persistenceWarning = saved || databaseVersion !== null ? "" : "浏览器未允许本地保存。可用「导出备份」保留修改。";
  if (saved) window.dispatchEvent(new Event(portfolioEvent));
  if (navInitialized) {
    refreshNavHistory(portfolio,livePortfolio,demo,Boolean(restoredHistory));
    refreshPerformance();
  }
}

// Keep ledger marks, tradable quotes and simulations on explicit valuation bases.
const fxMaxAge = 72*3600000;
let valuationMode = {fixed:false,rates:{},warn:[],aligned:false,asOf:null};
function fxDateTime(rate) {
  if (fnum(rate?.time)) return rate.time;
  return rate?.date && validNavDate(rate.date) ? Date.parse(rate.date+"T00:00:00Z") : NaN;
}
function timelyMark(t,now=Date.now()){
  return fnum(t) && t>0 && now-t<=fxMaxAge && t<=now+300000;
}
function requiredRates(){
  const set=new Set();
  for (const p of scopedPortfolio().positions) if(p.quantity>0 && p.currency!==portfolio.base){
    set.add(p.currency);set.add(portfolio.base);
  }
  set.delete("USD");
  return [...set].filter(c=>!fnum(portfolio.rates[c]?.now));
}
function validCloseRecord(m){
  return m && validNavDate(m.date) && currencyValid(m.base) && fnum(m.nav) && m.nav>0 &&
    m.rates && Object.entries(m.rates).every(([c,v])=>currencyValid(c)&&fnum(v)&&v>0) &&
    Array.isArray(m.positions) && m.positions.length<=400 &&
    m.positions.every(x=>x && typeof x.account==="string" && typeof x.symbol==="string" && currencyValid(x.currency) && fnum(x.quantity) && fnum(x.price));
}
function sameMarkedBook(m,latest){
  if(!validCloseRecord(m) || !latest || m.date!==latest.date || m.base!==latest.currency ||
    m.date!==portfolio.date || Math.abs(m.nav-latest.amount)>.005 || navCutoff(m.date)>Date.now())return false;
  const signature=rows=>JSON.stringify(rows.filter(x=>x.quantity>0).map(x=>JSON.stringify([x.account,x.kind,x.symbol,x.currency,x.quantity,x.price])).sort());
  return signature(m.positions)===signature(scopedPortfolio().positions);
}
function prepareValuation(){
  const book=demo?emptyJournal():scopedJournal();
  const marks=book.entries.filter(r=>r.kind==="equity" && !r.pending && r.date===book.coverage?.to);
  const latest=marks.find(r=>r.currency===portfolio.base)??marks.find(r=>r.currency===book.closingMark?.base)??marks[0];
  const native=latest?.currency??portfolio.base;
  const m=book.closingMark,required=requiredRates(),now=Date.now(),warn=[];
  if(native!==portfolio.base)for(const c of [native,portfolio.base]){
    if(c!=="USD" && !required.includes(c) && !fnum(portfolio.rates[c]?.now))required.push(c);
  }
  const saved=sameMarkedBook(m,latest) && required.every(c=>m.rates[c]>0) && !Object.keys(portfolio.rates).some(c=>fnum(portfolio.rates[c]?.now));
  const historical=!livePortfolio && portfolio.date;
  const usable=Object.fromEntries(Object.entries(autoRates).filter(([c,r])=>r?.now>0 &&
    (historical ? r.date===portfolio.date : timelyMark(fxDateTime(r),now))));
  const missing=required.filter(c=>!usable[c]);
  const stocks=scopedPortfolio().positions.filter(x=>x.quantity>0&&x.kind!=="cash");
  const outdated=stocks.filter(x=>{
    const q=portfolioQuotes[x.symbol];
    return !q || q.currency!==x.currency || !(q.price>0) || !timelyMark(q.time,now);
  });
  const fixed=!!saved && (!livePortfolio || missing.length>0 || outdated.length>0);
  if(missing.length && !demo && (!fixed||livePortfolio))warn.push(missing.join("、")+" 汇率过期或缺失");
  if(livePortfolio&&!demo&&outdated.length)warn.push(outdated.length+" 项报价过期或缺失");
  if(!fixed && !demo && Object.values(portfolio.rates).some(r=>fnum(r.now)))warn.push("手动汇率未验证时间");
  const rates=fixed?Object.fromEntries(Object.entries(m.rates).map(([k,v])=>[k,{now:v,prev:null,date:m.date}])):usable;
  const scale=fxFactor(effectiveRates(rates,portfolio.rates),portfolio.base,native,"now");
  valuationMode={fixed,rates,warn,native,scale,latest,aligned:false,asOf:latest?.date??null,saved:!!saved};
}
function activeRates(){return effectiveRates(valuationMode.rates,portfolio.rates)}
// The current mark belongs to this render, never to the imported journal.
function valuationInfo(report){
  const v=valuationMode;
  const complete=report.nav>0 && report.validCount===report.values.length;
  const live=livePortfolio && !v.fixed && !v.warn.length && !demo && complete;
  v.mark=live && v.scale>0 ? {date:navDate(Date.now()),amount:Math.round(report.nav/v.scale*100)/100*v.scale,
    exposure:report.nav-cashTotal(report.cashAssets),source:"live"} : null;
  v.aligned=!!v.mark || (!livePortfolio && v.fixed && complete && Math.abs(report.nav-v.latest.amount*v.scale)<.011*Math.max(1,v.scale));
  const panel=by("mark-status");
  if(!panel)return;
  panel.hidden=demo || !report.values.length || !v.warn.length;
  panel.dataset.warn="true";
  panel.textContent=panel.hidden?"":v.warn.join("，")+(v.fixed?"，暂用历史估值":"");
}
function matchingValuation(report,series){
  return !!(valuationMode.aligned && !demo && series?.state==="ready" &&
    report?.nav>0 && report.validCount===report.values.length &&
    Math.abs(report.nav-series.latest.nav)<.011*Math.max(1,valuationMode.scale) &&
    (valuationMode.mark ? series.latest.source==="live" && series.to===valuationMode.mark.date :
      series.to===valuationMode.asOf));
}
// Join only prices for the correct holdings snapshot. Never add daily P&L to
// a NAV which already incorporates that day's changes. One point per SG date.
function extendValuations(checkpoints,base){
  const mark=valuationMode.mark;
  const last=checkpoints.at(-1);
  if(!mark || !last || base!==portfolio.base || mark.date<last.date)return;
  const history=scopedPortfolio().navHistory;
  if(history && last.date<mark.date){
    const cached=localRead(navPointsKey+scopeSuffix,{})[valuationMode.native];
    const days=new Map();
    for(const p of Array.isArray(cached)?cached:[]){
      if(!p || !(p.date>last.date && p.date<mark.date) || !validNavDate(p.date) || !fnum(p.value) || p.value<=0)continue;
      const snap=navDay(history,p.date);
      if(snap && !snap.estimated && snap.basis===p.basis)
        days.set(p.date,{date:p.date,amount:Math.round(p.value*100)/100*valuationMode.scale,source:"market"});
    }
    checkpoints.push(...[...days.values()].sort((a,b)=>a.date.localeCompare(b.date)));
  }
  if(mark.date===last.date)checkpoints.pop();
  checkpoints.push(mark);
}
function valuationMeta(){
  const {fixed,warn,aligned,asOf}=valuationMode;
  return {mode:fixed?"statement":livePortfolio?"market":"manual",warnings:warn,aligned,ledgerDate:asOf,
    estimateDate:valuationMode.mark?.date??null,returnCurrency:valuationMode.native,displayFactor:valuationMode.scale,rates:valuationMode.rates,zone:"Asia/Singapore",cutoff:"06:00",fxMaxAgeHours:72};
}

function portfolioQuote(row) {
  if (valuationMode.fixed || !livePortfolio || demo || row.kind === "cash") return null;
  const quote = portfolioQuotes[row.symbol];
  return quote?.price > 0 && quote.currency === row.currency && timelyMark(quote.time) ? quote : null;
}

function portfolioRowsNow() {
  return scopedPortfolio().positions.map(row=>{
    const quote = portfolioQuote(row);
    return quote ? {...row,price:quote.price,previous:quote.previous > 0 ? quote.previous : null} : row;
  });
}

function analyzePortfolio(positions,rates) {
  const weights=effectiveEtfWeights(portfolio.weights,demo?{}:etfDisclosures);
  return analyze(positions,portfolio,rates,weights,valuationMode.fixed?(valuationMode.scale||1):false);
}

async function refreshPortfolioQuotes() {
  if (quotesLoading || !livePortfolio || demo) return;
  const symbols = [...new Set([
    ...portfolio.positions.filter(row => row.quantity > 0 && row.kind !== "cash").map(row => row.symbol),
    ...(portfolioSimulationPage || simulationRequested ? [
      ...targetPlan().map(row => row.symbol),
      ...orders.map(row => orderSymbol(row.symbol,row.currency,row.classification).symbol),
    ] : []),
  ])];
  if (!symbols.length) return;
  quotesLoading = true;
  try {
    const quotes = await latestMarketQuotes(symbols);
    for (const [key,quote] of Object.entries(quotes)) {
      if (!(portfolioQuotes[key]?.time > quote.time)) portfolioQuotes[key] = quote;
    }
    if (Object.keys(quotes).length) {
      localWrite(portfolioQuoteKey,Object.fromEntries(symbols.filter(symbol=>portfolioQuotes[symbol]).map(symbol=>[symbol,portfolioQuotes[symbol]])));
    }
    draw();
  } finally {quotesLoading=false;}
}

function compactJsonBlob(data) {
  // Keep the original schema and numerical precision, omit formatting whitespace.
  return new Blob([JSON.stringify(data)],{type:"application/json;charset=utf-8"});
}

function downloadJson(filename, data) {
  const url=URL.createObjectURL(compactJsonBlob(data));
  const link=document.createElement("a");
  link.download=filename;
  link.href=url;
  link.hidden=true;
  document.body.append(link);
  try { link.click(); }
  finally {
    link.remove();
    setTimeout(()=>URL.revokeObjectURL(url),60000);
  }
}

function exportSize(bytes) {
  return bytes>=1000000 ? fmt(bytes/1000000)+" MB" : fmt(bytes/1000,1)+" KB";
}

// Keep a real, user-clickable link inside the modal in case automatic download
// is blocked. Defer revocation so closing the dialog does not cancel a save.
const exportUrls=new Map();
function clearDownload(host) {
  if (!host) return;
  const url=exportUrls.get(host);
  if (url) {
    exportUrls.delete(host);
    setTimeout(()=>URL.revokeObjectURL(url),60000);
  }
  host.replaceChildren();
}

function offerDownload(host,filename,blob,note="") {
  clearDownload(host);
  const url=URL.createObjectURL(blob);
  exportUrls.set(host,url);
  const link=document.createElement("a");
  link.href=url;
  link.download=filename;
  link.className="text-button";
  link.style.textDecoration="underline";
  link.textContent="点击保存文件";
  host.append("已生成 "+filename+"（"+exportSize(blob.size)+"）。"+note+"未自动下载时，",link,"。");
  try { link.click(); } catch { /* The saved link remains available. */ }
}

function publicPositions() {
  if (cryptoLocalBook(portfolio)) return [];
  const rates = activeRates();
  const report = analyzePortfolio(portfolioRowsNow(),rates);
  if (!report.nav || report.validCount!==report.values.length) return [];
  return mergeAssets(report.values).filter(row=>row.kind!=="cash" && row.marketValue>=0).map(row=>({
    symbol:row.symbol,kind:row.kind,name:row.name,weight:Number(navWeight(row.marketValue,report.nav).toFixed(2)),
  })).sort((a,b)=>b.weight-a.weight);
}

function displayPublicRows(tableId, rows) {
  table(tableId,["证券","类别","占组合"],rows.map(row=>[
    td("<strong>"+esc(row.symbol)+"</strong> "+esc(row.name)),td(esc(assetKinds[row.kind])),td(ratio(row.weight)),
  ]),"暂无可展示的持仓。请检查价格或汇率是否齐全。");
}

async function publicSnapshot() {
  const options = {cache:"no-store",signal:AbortSignal.timeout(8000)};
  for (const url of ["./api/portfolio/public","./portfolio-public.json"]) {
    try {
      const response = await fetch(url,options);
      if (!response.ok) continue;
      const data = await response.json();
      if (!Array.isArray(data.positions)) continue;
      by("portfolio-public-view").hidden = !data.positions.length;
      if (data.positions.length) {
        displayPublicRows("public-holdings",data.positions);
        by("published-time").textContent = data.publishedAt ? "发布 "+timeAt(Date.parse(data.publishedAt),"Asia/Shanghai",true)+" 北京" : "";
      }
      return;
    } catch {}
  }
}

async function openDatabase() {
  if (cryptoLocalBook(portfolio)) return;
  try {
    const data = await requestSavedPortfolio();
    if (!data || cryptoLocalBook(portfolio) || cryptoLocalBook(readPortfolioBook())) return;
    if (data.portfolio) {
      const state = normalizePortfolio({...data.portfolio,journalId:undefined});
      const local = readPortfolioBook();
      if (local?.name===state.name && journalIdValid(local.journalId)) state.journalId = local.journalId;
      const stored = recordNavHoldings(state,state.navHistory ?? portfolio.navHistory ?? migrateNavHistory());
      navStorageError = !localWrite(storageKeys.portfolio,stored);
      if (!demo) {
        portfolio = {...stored,base:displayCurrency()};
        by("base-currency").value = portfolio.base;
        refreshPortfolioQuotes();
      }
    }
    databaseVersion = data.version;
    drawOrders();
    draw();
  } catch {}
}

const cashTotal = cash => cash ? cash.book+cash.equivalent : null;
const cashBreakdown = cash => cash ? "账面现金 "+money(cash.book)+" · 现金替代 "+money(cash.equivalent) : "—";
const usableCash = cash => cash ? "可直接用 "+money(cash.available)+" · 可出售 "+money(cash.saleable) : "";

function attributionTimes(report, valuedOnly = false) {
  const markets = new Map();
  const fxCurrencies = new Set();
  let manualPrices = false;
  for (const row of report.values.filter(row=>valuedOnly ? fnum(row.marketValue) : attributionAsset(row) && fnum(row.totalImpact))) {
    if (row.kind !== "cash") {
      const quote = portfolioQuote(row);
      if (quote) {
        const zone = quote.timezone || "UTC";
        if (!markets.has(zone)) markets.set(zone,[]);
        markets.get(zone).push(quote);
      } else manualPrices = true;
    }
    if (row.currency !== portfolio.base) {
      fxCurrencies.add(portfolio.base);
      fxCurrencies.add(row.currency);
    }
  }
  const labels = [...markets].map(([zone,quotes])=>{
    const times = quotes.map(quote=>quote.time);
    const first = timeAt(Math.min(...times),zone);
    const last = timeAt(Math.max(...times),zone);
    const sessions = new Set(quotes.map(quoteSessionLabel).filter(Boolean));
    const session = [...sessions].join("、");
    return marketZoneLabel(zone)+" "+first+(last===first?"":"–"+last)+(session?" "+session:"");
  });
  if (manualPrices) labels.push(demo?"示例价格":portfolio.date?(valuationMode.fixed?"历史 ":"录入价 ")+portfolio.date:"手动价 · 日期未填写");

  const fxTimes = new Map();
  for (const currency of fxCurrencies) {
    if (currency === "USD") continue;
    const manual = portfolio.rates[currency];
    const rate = valuationMode.rates[currency];
    const autoStamp = fnum(rate?.time) ? timeAt(rate.time)+" 北京" : rate?.date || "时间未知";
    const stamp = fnum(manual?.now) ? "手动" : autoStamp;
    if (!fxTimes.has(stamp)) fxTimes.set(stamp,[]);
    fxTimes.get(stamp).push(currency);
  }
  for (const [stamp,currencies] of fxTimes) {
    labels.push("汇率 USD/"+currencies.join("、USD/")+" · "+stamp);
  }
  return labels;
}

function showStats(report) {
  const amount = (title, value, detail, sign = false) =>
    '<div class="panel portfolio-kpi"><span>'+esc(title)+'</span><strong class="'+(sign?tone(value):"")+'">'+(sign?plus(value):money(value))
      +'</strong><small>'+esc(detail)+'</small></div>';
  const ret = report.prior > 0 && fnum(report.daily) ? report.daily/report.prior*100 : null;
  const timing = attributionTimes(report).map(label=>'<li>'+esc(label)+'</li>').join("");
  const cash = report.cashAssets;
  by("portfolio-kpis").innerHTML = [
    amount((report.validCount<report.values.length?"已计价小计":valuationMode.fixed?"历史市值":"组合市值")+" · "+portfolio.base,report.nav,"已计价 "+report.validCount+"/"+report.values.length+" 项"),
    '<div class="panel portfolio-kpi portfolio-market-kpi"><div><span>可归因行情变动</span><strong class="'+tone(report.daily)+'">'+plus(report.daily)
      +'</strong><small>'+(fnum(ret)?pctText(ret)+" · ":"")+"已归因 "+report.accountedCount+" 项</small></div>"
      +(timing?'<ul class="portfolio-quote-times" aria-label="各市场与汇率截至时间">'+timing+'</ul>':"")+'</div>',
    amount("汇率影响",valuationMode.fixed?null:report.fxImpact,valuationMode.fixed?"历史缺少上期汇率":"基于已完成归因的持仓",true),
    amount("未实现盈亏",report.unrealized,"有成本 "+report.unrealizedCount+" 项",true),
    '<div class="panel portfolio-kpi portfolio-cash-kpi"><dl class="portfolio-cash-values">'
      +'<div><dt>现金及现金替代</dt><dd><strong>'+money(cashTotal(cash))+'</strong></dd></div>'
      +'<div class="portfolio-cash-detail"><dt>账面现金</dt><dd>'+money(cash?.book)+'</dd></div>'
      +'<div class="portfolio-cash-detail"><dt>现金替代</dt><dd>'+money(cash?.equivalent)+'</dd></div></dl></div>',
  ].join("");
}

function showHoldings(report) {
  const rows = mergeAssets(report.values);
  const key = by("holdings-sort").value === "impact" ? "totalImpact" : "marketValue";
  rows.sort((a,b)=>(b[key] ?? -Infinity)-(a[key] ?? -Infinity));
  const cells = rows.map(row=>{
    const quote = portfolioQuote(row);
    const regular = quote?.regular;
    const closeReference = quote?.session === "post" && regular?.price > 0 && regular.session === "close"
      ? '<small>正式收盘 ' + money(regular.price) + ' · ' + esc(quoteStamp({...quote,...regular,observationDate:null},"")) + '</small>' : "";
    return [
      td('<strong>'+esc(row.kind==="cash"?row.currency+" 现金":row.symbol)+'</strong>'+(row.name?'<small>'+esc(row.name)+'</small>':"")+'<small>'+esc((cashClass(row)==="equivalent"?"现金替代 · ":cashClass(row)==="book"?"账面现金 · ":"")+row.accounts.join(" / "))+'</small>'),
      td('<span class="holding-role" title="'+esc(row.roles.join(" / "))+'">'+esc(row.roles.join(" / "))+'</span>'),
      td(fmt(row.quantity,4)+" "+esc(row.kind==="cash"?row.currency:"")),
      td(row.kind==="cash" ? "—" : money(row.price) + '<small>'+esc(quote?quoteStamp(quote):demo?"示例价":valuationMode.fixed?"历史":"录入价")+'</small>'+closeReference),
      td(money(row.marketValue)+(row.incomplete?'<small>有待补数据</small>':"")),
      td(ratio(navWeight(row.marketValue,report.nav))),
      ...[row.totalImpact,row.priceImpact,row.fxImpact].map(value=>td(attributionAsset(row) ? signedMoney(value) : "—")),
    ];
  });
  table("holdings-table",["持仓","组合角色","数量","本币估值价","市值","占比","变动贡献","价格","汇率"],cells,"请添加持仓");
  by("account-total").innerHTML = [...report.accounts].map(([name,total])=>'<span>'+esc(name)+' <strong>'+money(total)+'</strong></span>').join("");
}

function showAttribution(report) {
  const rows = mergeAssets(report.values.filter(attributionAsset)).filter(row=>fnum(row.totalImpact) && Math.abs(row.totalImpact)>=.005)
    .sort((a,b)=>b.totalImpact-a.totalImpact);
  const gain = rows.filter(row=>row.totalImpact>0).slice(0,4);
  const loss = rows.filter(row=>row.totalImpact<0).slice(-4);
  const entries = [...gain,...loss].map(row=>[row.symbol,row.totalImpact]);
  by("pnl-label").textContent = portfolio.base;
  by("portfolio-attribution-totals").innerHTML = [["价格贡献",report.priceImpact],["汇率影响",valuationMode.fixed?null:report.fxImpact]].map(([label,value])=>
    '<div><dt>'+label+'</dt><dd class="'+tone(value)+'">'+plus(value)+'</dd></div>').join("");
  by("portfolio-attribution").innerHTML = signedBars(entries,value=>plus(value),"暂无可计算的持仓行情贡献");
  table("attribution-account-table",["账户","市值","占已计价市值"],[...report.accounts].sort((a,b)=>b[1]-a[1]).map(([name,value])=>[
    td(esc(name)),td(money(value)),td(ratio(navWeight(value,report.nav))),
  ]));
}

function showExposure(report,sectors) {
  const rows = report.underlying.filter((row,index)=>index<15 || row.direct>0);
  table("lookthrough-table",["标的","直接持有","ETF 间接持有","合计敞口","间接来源"],rows.map(row=>[
    td(esc(row.symbol)),td(ratio(navWeight(row.direct,report.nav))),
    td(row.indirect>0?ratio(navWeight(row.indirect,report.nav)):'<small>已录入成分未发现</small>'),
    td('<strong>'+ratio(navWeight(row.total,report.nav))+'</strong>'),td(esc([...row.funds.keys()].join(", ")||"—")),
  ]),"暂无可计算的个股或 ETF 成分");
  const funds = [...new Set(report.values.filter(isEquityFund).map(row=>row.symbol))].sort();
  const disclosures = demo ? {} : etfDisclosures;
  const references = funds.flatMap(fund=>{
    const source = etfWeightSource(fund,portfolio.weights,disclosures);
    return source.useAutomatic && source.reference ? [fund+" 参考 "+source.reference] : [];
  });
  by("lookthrough-coverage").textContent = "ETF 成分覆盖 "+ratio(report.coverage);
  by("lookthrough-note").textContent = "表中列出敞口排名前 15 项以及其他已计价的直接持股。"+(fnum(report.coverage)
    ? "覆盖率按已计价股票型 ETF 市值加权。其余成分敞口未知，表中合计为已知值。"
      +(references.length ? " 同指数参考权重为估算（"+references.join("、")+"）。" : "")
    : "暂无可计价的股票型 ETF。");
  renderEtfDisclosures(funds,portfolio.weights,disclosures);
  renderSectorExposure(report,sectors);
  const crypto = cryptoExposure(report.values,report.nav);
  const section = by("portfolio-crypto-exposure");
  if (section) {
    section.hidden = !crypto.entries.length;
    by("portfolio-crypto-weights").textContent = "加密相关 "+ratio(crypto.weight)+" · BTC 现货及 ETF "+ratio(crypto.btcWeight)
      +" · ETH 现货及 ETF "+ratio(crypto.ethWeight)+" · "+crypto.pricedCount+"/"+crypto.entries.length+" 项已计价";
    table("portfolio-crypto-table",["持仓","资产形式","底层风险","组合占比"],crypto.entries
      .sort((a,b)=>(b.marketValue??-1)-(a.marketValue??-1)).map(row=>[
        td(esc(row.code)),td(esc(row.form)),td(esc(row.risk)),td(ratio(navWeight(row.marketValue,report.nav))),
      ]));
  }
}

function compare(before, after, beforeConcentration, afterConcentration, sectors, afterSectors, funding) {
  const industry = by("simulation-sector").value;
  const industryWeights = (report, exposure) => {
    if (!report || report.validCount !== report.values.length) return [];
    const [direct, through] = exposure.entries.find(([key]) => key === industry)?.[1] ?? [0, 0];
    return [navWeight(direct,report.nav), navWeight(through,report.nav), navWeight(direct+through,report.nav)];
  };
  const sectorBefore = industryWeights(before,sectors), sectorAfter = industryWeights(after,afterSectors);
  const cashWeight = report => report && report.validCount === report.values.length
    ? navWeight(cashTotal(report.cashAssets),report.nav) : null;
  const rows = [
    ["组合市值",before.nav,after?.nav,money],
    ["现金及现金替代比例",cashWeight(before),cashWeight(after),ratio],
    [sectorNames[industry] + " · 直接持有",sectorBefore[0],sectorAfter[0],ratio],
    [sectorNames[industry] + " · ETF 穿透",sectorBefore[1],sectorAfter[1],ratio],
    [sectorNames[industry] + " · 已知合计",sectorBefore[2],sectorAfter[2],ratio],
    ["最大直接个股权重",before.concentration,after?.concentration,ratio,before.largest,after?.largest],
    ["前五大直接个股",before.topFive,after?.topFive,ratio],
    ["重叠敞口（已知）",before.overlap,after?.overlap,ratio],
  ];
  const metrics = rows.map(([label,a,b,format,left,right])=>[
    td(esc(label)),td((left?'<small>'+esc(left)+'</small>':"")+format(a)),
    td((right?'<small>'+esc(right)+'</small>':"")+format(b)),
    td(fnum(a)&&fnum(b)?(format===ratio?plus(b-a)+" pp":signedMoney(b-a)):"—"),
  ]);
  for (const [key,{label}] of Object.entries(concentrationFields)) {
    const first = beforeConcentration[key], last = afterConcentration?.[key];
    const limit = analysisLimits[key];
    const cell = item=>{
      if (!item) return td("—");
      const status = concentrationStatus(item,limit);
      const notes = [item.names.join("、"),status].filter(Boolean).join(" · ");
      const content = ratio(item.value)+'<small>'+esc(notes)+'</small>';
      return td(status==="已超上限" ? '<span class="down">'+content+'</span>' : content);
    };
    metrics.push([td(esc(label)+'<small>上限 '+ratio(limit)+'</small>'),cell(first),cell(last),
      td(fnum(first.value)&&fnum(last?.value) ? plus(last.value-first.value)+" pp" : "—")]);
  }
  const beforeCash = before.cashAssets, afterCash = after?.cashAssets;
  const cashCell = cash => td(money(cashTotal(cash))+(cash
    ? '<small>'+esc(cashBreakdown(cash))+'</small><small>'+esc(usableCash(cash))+'</small>' : ""));
  metrics.push([td("现金"),cashCell(beforeCash),cashCell(afterCash),
    td(beforeCash&&afterCash ? signedMoney(cashTotal(afterCash)-cashTotal(beforeCash)) : "—")]);
  table("simulation-concentration-detail",["比较指标","当前","模拟","变化"],metrics);
  const reserve = simulationConstraintSettings().reserve;
  const row = (title,a,b,limit,format=ratio,direction=1) => [
    td(esc(title)),td(format(a)),td(format(b),fnum(b) && fnum(limit) && (b-limit)*direction>0 ? "down" : ""),td(direction<0 && !fnum(limit) ? "未设下限" : format(limit)),
  ];
  const name = sectorNames[industry] || "关注行业";
  table("simulation-table",["指标","当前","模拟","约束"],[
    row("现金及现金替代",cashWeight(before),cashWeight(after),reserve,ratio,-1),
    row("最大个股穿透敞口",beforeConcentration.largest.value,afterConcentration?.largest.value,analysisLimits.largest),
    row("前三大个股敞口",beforeConcentration.topThree.value,afterConcentration?.topThree.value,analysisLimits.topThree),
    row(name+"敞口 · 已知",sectorBefore[2],sectorAfter[2],analysisLimits.largestIndustry),
    row("重叠敞口 · 已知",before.overlap,after?.overlap,null),
    row("资金缺口",0,funding.total,0,money),
  ]);
}

function compareExposure(before,after) {
  by("simulation-overlap").hidden = !after;
  if (!after) return;
  const exposures = new Map();
  for (const [side,report] of [["before",before],["after",after]]) {
    for (const row of report.underlying) {
      if (!exposures.has(row.symbol)) exposures.set(row.symbol,{});
      exposures.get(row.symbol)[side] = row;
    }
  }
  const rows = [...exposures.entries()].filter(([,pair])=>[pair.before,pair.after].some(row=>row?.direct>0&&row?.indirect>0));
  table("simulation-exposure",["标的","直接前 / 后","间接前 / 后","合计权重变化"],rows.map(([symbol,pair])=>{
    const a = pair.before, b = pair.after;
    const beforePct = navWeight(a?.total??0,before.nav), afterPct = navWeight(b?.total??0,after.nav);
    return [td(esc(symbol)),
      td(ratio(navWeight(a?.direct??0,before.nav))+" / "+ratio(navWeight(b?.direct??0,after.nav))),
      td(ratio(navWeight(a?.indirect??0,before.nav))+" / "+ratio(navWeight(b?.indirect??0,after.nav))),
      td(fnum(beforePct)&&fnum(afterPct)?plus(afterPct-beforePct)+" pp":"—")];
  }),"已录入的 ETF 成分中暂无重叠");
}

function showSimulation(report,rates,sectors=sectorExposure(report,portfolio,demo)) {
  const assets = portfolioRowsNow();
  const pricedOrders = orders.map(order => {
    const {symbol} = orderSymbol(order.symbol,order.currency,order.classification);
    const referencePrice = portfolioQuote({symbol,currency:order.currency})?.price;
    return {...order,referencePrice};
  });
  const outcome = simulate(assets,pricedOrders,exchanges,rates);
  const after = outcome.executed && outcome.positions ? analyzePortfolio(outcome.positions,rates) : null;
  const error = outcome?.errors.join(" ");
  if (by("simulation-error")) by("simulation-error").textContent = error || "";
  const beforeConcentration = concentrationSnapshot(report,sectors);
  const noTrades = !orders.length && !exchanges.length;
  const comparisonAfter = noTrades && portfolioSimulationPage ? report : after;
  const afterSectors = comparisonAfter === report ? sectors : after ? sectorExposure(after,portfolio,demo) : null;
  const afterConcentration = comparisonAfter ? concentrationSnapshot(comparisonAfter,afterSectors) : null;
  const funding = targetFunding(outcome,rates);
  if (by("simulation-table")) {
    compare(report,comparisonAfter,beforeConcentration,afterConcentration,sectors,afterSectors,funding);
    renderTargetPlan(report, comparisonAfter, outcome, rates);
    renderTargetFunding(outcome, rates);
    compareExposure(report,comparisonAfter);
  }
  const stressImpact = (view, scenario) => view && view.validCount === view.values.length
    ? stressResult(view,scenario,portfolio.base) : null;
  const stress = portfolio.scenarios.map(scenario => ({name:scenario.name, assumptions:scenario,
    before:stressImpact(report,scenario), after:stressImpact(comparisonAfter,scenario)}));
  updateSimulationAnalysis(report,after,beforeConcentration,afterConcentration,stress,outcome.errors,funding);
  Object.assign(simulationAnalysis,{rates,noTrades,comparisonAfter,activeSectors:after ? afterSectors : sectors});
  if (by("stress-table")) {
    table("stress-table",["情景","假设单次损益","占估值比例"],stress.map(row => [
      td(esc(row.name)),td(signedMoney(row.before)),td(pctText(fnum(row.before) && report.nav>0 ? row.before/report.nav*100 : null)),
    ]),"暂无压力情景");
  }
  if (portfolioSimulationPage) {
    renderSimulationAllocation(report,comparisonAfter,sectors,afterSectors);
  }
}

function draw() {
  refreshScope();
  prepareValuation();
  const rates = activeRates();
  const report = analyzePortfolio(portfolioRowsNow(),rates);
  valuationInfo(report);
  by("portfolio-empty").hidden = !!scopeSuffix || Boolean(report.values.length);
  by("portfolio-results").hidden = !report.values.length && (portfolioSimulationPage || (portfolioRiskPage && !!scopeSuffix) || demo || !portfolio.navHistory);
  if (portfolioHoldingsPage) {
    by("portfolio-kpis").hidden = !report.values.length;
    by("portfolio-details").hidden = !report.values.length;
    by("exit-demo").hidden = !demo;
  }
  const status = [
    demo ? "演示数据" : databaseVersion !== null ? "持仓已接入数据库" : "本机持仓",
    livePortfolio && !valuationMode.fixed && !demo && report.values.some(row=>row.kind!=="cash")
      ? report.values.filter(portfolioQuote).length+" 项使用在线报价"
      : portfolio.date ? (valuationMode.fixed?"历史 ":"录入价格日期 ")+portfolio.date : "",
    valuationMode.fixed ? "历史汇率" : (requiredRates().length ? (valuationMode.warn.some(t=>t.includes("汇率过期"))?"等待有效汇率":fxInfo || "正在获取汇率") : ""),
    valuationMode.native!==portfolio.base && valuationMode.scale>0 ? "历史金额按显示汇率折算，实盘收益率与回撤按 "+valuationMode.native+" 计算" : "",
    persistenceWarning,
  ];
  if (report.validCount < report.values.length) status.push((report.values.length-report.validCount)+" 项缺少价格或汇率，其市值未纳入合计");
  const overrides = Object.keys(portfolio.rates).length;
  if (overrides) status.push(overrides+" 个币种使用手动汇率");
  by("portfolio-status").textContent = status.filter(Boolean).join(" · ");
  if (by("public-portfolio")) by("public-portfolio").hidden = !!scopeSuffix || demo || !report.values.length || cryptoLocalBook(portfolio);
  if (by("export-analysis")) by("export-analysis").hidden = !report.values.length && !portfolio.navHistory;
  if (report.values.length) {
    const sectors = sectorExposure(report,portfolio,demo);
    if (portfolioHoldingsPage) {
      showStats(report); renderAllocation(report,portfolio.base); showHoldings(report); showAttribution(report); showExposure(report,sectors);
    }
    showSimulation(report,rates,sectors);
  } else simulationAnalysis = null;
  renderNavHistory(portfolio.base,demo);
  renderPerformance();
  renderSimulationRisk();
  renderPortfolioJournal();
  if (portfolioRiskPage || portfolioSimulationPage) renderRealRisk(demo ? emptyJournal() : scopedJournal());
}

function orderClassification(value) {
  const classes = {"":"自动识别"};
  for (const [bucket,label] of Object.entries(buckets)) {
    if (["cash","btc","eth","crypto","stable"].includes(bucket)) continue;
    classes[(["core","gold","duration","reserve"].includes(bucket)?"etf":"stock")+"/"+bucket] = label;
  }
  classes["etf/tech"]="科技 ETF";
  classes["etf/bank"]="金融 ETF";
  classes["etf/equity"]="其他股票 ETF";
  classes["crypto/crypto"]="加密现货";
  classes["stable/stable"]="稳定币";
  return options(classes,value);
}

function drawOrders() {
  if (!by("trade-list")) return;
  const accounts = [...new Set(scopedPortfolio().positions.filter(row=>row.quantity>0).map(row=>row.account))];
  const draft = {account:accounts[0],side:"sell",symbol:"",quantity:"",price:"",fee:"0",currency:portfolio.base};
  by("trade-list").innerHTML = [...orders,draft].map((order,index)=>{
    const isDraft = index === orders.length;
    const field = (text,control)=>'<label>'+text+control+'</label>';
    const select = (name,content)=>'<select data-order-field="'+name+'">'+content+'</select>';
    const entry = (name,value,numeric=false)=>'<input data-order-field="'+name+'" '+(numeric?'type="number" step="any" min="0"':'type="text" placeholder="如 SPYM"')+' value="'+esc(value)+'">';
    return '<div class="trade-entry" data-order="'+(isDraft ? "draft" : index)+'"><div class="trade-fields">'
      + field("账户",select("account",options(Object.fromEntries(accounts.map(x=>[x,x])),order.account)))
      + field("方向",select("side",options({sell:"卖出",buy:"买入"},order.side)))
      + field("证券代码",entry("symbol",order.symbol))
      + field("数量",entry("quantity",order.quantity,true))
      + field("假设成交价",entry("price",order.price,true))
      + field("费用",entry("fee",order.fee,true))
      + (isDraft ? '<button type="button" class="compact-button" data-add-order>加入方案</button>'
        : '<button type="button" class="compact-button" aria-label="移除此操作" data-remove-order>×</button>')+'</div>'
      + '<div class="trade-options">'+field("币种",select("currency",currencyOptions(order.currency)))+
      field("新标的分类",select("classification",orderClassification(order.classification)))
      + field("个股行业",select("sector",sectorOptions(order.sector)))
      +(order.source==="target" ? '<small>由目标生成</small>' : "")+'</div></div>';
  }).join("");
}

by("trade-list")?.addEventListener("click",event=>{
  const button = event.target.closest("[data-add-order],[data-remove-order]");
  if (!button) return;
  const entry = button.closest("[data-order]");
  if (button.hasAttribute("data-add-order")) {
    const order = Object.fromEntries([...entry.querySelectorAll("[data-order-field]")].map(field=>[field.dataset.orderField,field.value]));
    const {symbol} = orderSymbol(order.symbol,order.currency,order.classification);
    if (!symbol || !symbolValid(symbol) || !(Number(order.quantity)>0) || !(Number(order.price)>0) || Number(order.fee)<0) {
      by("simulation-error").textContent = "请填写有效的证券代码、数量和成交价。";
      return;
    }
    orders.push(order);
  } else orders.splice(Number(entry.dataset.order),1);
  saveSimulationOrders();
  drawOrders();
  draw();
  if (button.hasAttribute("data-add-order")) {
    by("trade-list").querySelector('[data-order="draft"] [data-order-field="symbol"]')?.focus();
    refreshPortfolioQuotes();
    requestSimulationHistory();
  }
});
by("trade-list")?.addEventListener("keydown",event=>{
  if (event.key!=="Enter" || event.target.tagName!=="INPUT") return;
  const button = event.target.closest('[data-order="draft"]')?.querySelector("[data-add-order]");
  if (!button) return;
  event.preventDefault();
  button.click();
});
by("trade-list")?.addEventListener("input",event=>{
  const name = event.target.dataset.orderField;
  const index = event.target.closest("[data-order]")?.dataset.order;
  if (!name || index === "draft") return;
  orders[Number(index)][name] = event.target.value;
  saveSimulationOrders();
  const rates = activeRates();
  showSimulation(analyzePortfolio(portfolioRowsNow(),rates),rates);
  renderSimulationRisk();
  requestSimulationHistory();
});
const positionsFields = [
  ["account","账户","text"],["symbol","代码","text"],["name","名称","text"],["kind","类别","kind"],
  ["currency","币种","currency"],["quantity","数量 / 现金","number"],["price","现价","number"],
  ["previous","前收","number"],["cost","平均成本","number"],["bucket","压力分类","bucket"],["sector","个股行业","sector"],
  ["role","组合角色","text"],["available","可动用","check"],
];
const privateCoinFields = [
  ["platform","平台","text"],["walletLabel","钱包别名","text"],["network","网络","text"],
  ["custody","托管方式","text"],["availableQuantity","可用数量","number"],["staked","质押数量","number"],
];
const weightsFields = [["fund","ETF","text"],["member","成分代码","text"],["weight","基金内权重 %","number"],["date","日期","date"],["source","来源","text"]];
const stressFields = [["name","情景","text"],...Object.entries(buckets).map(([key,label])=>[key,label,"number"]),["fx","外币均变动 %","number"]];
const rateFields = [["currency","每 1 USD 兑换","readonly"],["now","当期汇率","number"],["prev","前期汇率","number"]];
const modes = {
  positions:{title:"编辑账户与持仓",fields:positionsFields,prompt:"买卖或入出金后，请更新证券数量及现金余额并保存。每日 06:00（新加坡时间）估值使用当时已保存的持仓。"},
  weights:{title:"ETF 成分权重",fields:weightsFields,prompt:"输入有来源的基金成分权重，例如 SPYM、NVDA、5.09。可只填关心的重叠标的。"},
  scenarios:{title:"压力情景设置",fields:stressFields,prompt:"输入百分比变化。负数表示下跌，外币冲击统一相对显示币种。"},
  rates:{title:"汇率设置",fields:rateFields,prompt:"每 1 USD 可兑换多少单位外币。市值按原币金额 ÷ 原币汇率 × 显示币种汇率计算。手动填写优先，留空使用自动数据。前期汇率缺失时无法拆分该币种的汇率贡献。"},
};
const defaultRow = {
  positions:()=>({account:portfolio.positions[0]?.account||"",symbol:"",name:"",kind:"stock",currency:portfolio.base,quantity:"",price:"",previous:"",cost:"",bucket:"equity",role:"",available:true}),
  weights:()=>({fund:"",member:"",weight:"",date:"",source:""}),
  scenarios:()=>({name:"",...Object.fromEntries(Object.keys(buckets).map(key=>[key,0])),fx:0}),
};

function edit(mode) {
  const rows = mode==="rates" ? currencyList.filter(x=>x!=="USD").map(currency=>({currency,...portfolio.rates[currency]}))
    : structuredClone(portfolio[mode]);
  if (mode==="positions" && !rows.length) rows.push(defaultRow.positions());
  editor = {mode, rows, date:portfolio.date, name:portfolio.name};
  by("editor-title").textContent = modes[mode].title;
  by("editor-error").textContent = "";
  by("editor-add").hidden = mode==="rates";
  by("editor-example").hidden = mode!=="positions";
  by("editor-export").hidden = mode!=="positions";
  renderEditor();
  editorDialog.showModal();
}

function editorField(row, key, label, kind) {
  const value = row[key];
  const attrs = 'data-field="'+key+'" aria-label="'+esc(label)+'"';
  if (kind==="readonly") return esc(value);
  if (kind==="sector") return row.kind === "stock" ? '<select '+attrs+'>'+sectorOptions(value)+'</select>' : "—";
  if (kind==="check") return '<input type="checkbox" '+attrs+(value!==false?' checked':'')+'>';
  if (["kind","currency","bucket"].includes(kind)) return '<select '+attrs+'>'+ (kind==="kind"?options(assetKinds,value):kind==="bucket"?options(buckets,value):currencyOptions(value))+'</select>';
  const hint = editor.mode==="rates" && valuationMode.rates[row.currency]?.[key] ? ' placeholder="'+fmt(valuationMode.rates[row.currency][key],6).replace(/,/g,"")+'"' : "";
  return '<input type="'+kind+'" '+attrs+(kind==="number"?' step="any"':'')+hint+' value="'+esc(value)+'">';
}

function renderEditor() {
  const {mode,rows,date,name} = editor;
  const {prompt,fields} = modes[mode];
  const contents = rows.map((row,i)=>{
    const cells = fields.map(([key,label,kind])=>td(editorField(row,key,label,kind))).join("");
    const remove = mode==="rates" ? "" : td('<button type="button" class="compact-button" aria-label="删除这一行" data-delete-row>×</button>');
    const details = mode==="positions" && privateCoin(row) ? '<tr data-edit-row="'+i+'"><td colspan="'+(fields.length+1)
      +'"><details class="work-method"><summary>平台、钱包与质押（本机）</summary><div class="editor-fields">'
      +privateCoinFields.map(([key,label,kind])=>'<label>'+esc(label)+editorField(row,key,label,kind)+'</label>').join("")
      +'</div></details></td></tr>' : "";
    return '<tr data-edit-row="'+i+'">'+cells+remove+'</tr>'+details;
  }).join("");
  by("editor-content").innerHTML = '<p class="work-note">'+esc(prompt)+'</p>'
    +(mode==="positions"?'<div class="editor-fields"><label>组合名称<input type="text" id="portfolio-name" maxlength="'+portfolioNameLimit+'" value="'+esc(name)+'"></label>'
      +'<label>价格日期（留空用最新汇率）<input type="date" id="portfolio-date" value="'+esc(date)+'"></label></div>':"")
    +'<div class="work-table-wrap"><table class="work-table editor-table"><thead><tr>'+fields.map(([,label])=>'<th scope="col">'+esc(label)+'</th>').join("")
    +(mode==="rates"?"":'<th scope="col"><span class="visually-hidden">操作</span></th>')+'</tr></thead><tbody>'+contents+'</tbody></table></div>';
}

by("editor-content").addEventListener("input",event=>{
  const input = event.target;
  if (input.id==="portfolio-date") {editor.date=input.value;return;}
  if (input.id==="portfolio-name") {editor.name=input.value;return;}
  const field = input.dataset.field;
  if (!field) return;
  const row = editor.rows[Number(input.closest("[data-edit-row]").dataset.editRow)];
  row[field] = input.type==="checkbox" ? input.checked : input.value;
  if (editor.mode==="positions" && field==="kind") {
    if (privateCoin(row)) row.currency = "USD";
    renderEditor();
    by("editor-content").querySelector('[data-edit-row="'+editor.rows.indexOf(row)+'"] [data-field="kind"]')?.focus();
  }
});
by("editor-content").addEventListener("click",event=>{
  if (!event.target.closest("[data-delete-row]")) return;
  editor.rows.splice(Number(event.target.closest("[data-edit-row]").dataset.editRow),1);
  renderEditor();
});
by("editor-add").addEventListener("click",()=>{
  editor.rows.push(defaultRow[editor.mode]());
  renderEditor();
  by("editor-content").querySelector("tbody tr:last-child input")?.focus();
});
by("editor-form").addEventListener("submit",async event=>{
  event.preventDefault();
  try {
    const {mode,rows,date,name} = editor;
    const draft = {...portfolio};
    draft[mode] = mode==="rates" ? Object.fromEntries(rows.map(row=>[row.currency,row])) : rows;
    if (mode==="positions") {
      draft.date=date;
      draft.name=name;
    }
    const next = normalizePortfolio(draft);
    if (demo) portfolio = next;
    else await writePortfolio(next);
    if (mode==="positions") resetSimulationTransactions();
    editorDialog.close();
    drawOrders();
    draw();
    if (mode==="positions") {loadRates();refreshPortfolioQuotes();}
  } catch (error) {by("editor-error").textContent = error.message;}
});

function makePortfolioFile(prefix,rawName,data) {
  const name = normalizePortfolioName(rawName);
  const filenameName = name.replace(/[<>:"/\\|?*]+/g,"-").replace(/^[.\s-]+|[.\s-]+$/g,"") || defaultPortfolioName;
  const formatter = new Intl.DateTimeFormat("en-CA",{year:"numeric",month:"2-digit",day:"2-digit",
    hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"});
  const {year,month,day,hour,minute,second} = Object.fromEntries(formatter.formatToParts(new Date()).map(({type,value})=>[type,value]));
  const date = [year,month,day].join("-");
  const time = [hour,minute,second];
  const exportedAt = date+"T"+time.join(":");
  const filename=prefix+"-"+filenameName+"-"+date+"_"+time.join("-")+".json";
  return {filename,data:{name,exportedAt,...data}};
}

function downloadPortfolioFile(prefix,rawName,data) {
  const report=makePortfolioFile(prefix,rawName,data);
  downloadJson(report.filename,report.data);
}

function makeBackupFile() {
  const {name:savedName,journalId,...data} = portfolio;
  const localJournal = !demo && journalId ? readPrivateJournal(journalId) : null;
  return makePortfolioFile("组合备份",editor?.mode==="positions" ? editor.name : savedName,{...data,...(localJournal?{localJournal}:{})});
}

function exportPortfolio() {
  const host=by("editor-download");
  clearDownload(host);
  try {
    const report=makeBackupFile();
    offerDownload(host,report.filename,compactJsonBlob(report.data));
  } catch(error) {
    host.textContent="备份失败 · "+error.message+"。请保留本机数据。";
  }
}

async function restorePortfolioBackup(raw) {
  const imported = normalizePortfolio({...raw,journalId:undefined});
  if (raw.navHistory != null && !imported.navHistory) throw new Error("备份中的估值持仓记录格式有误");
  if (raw.localJournal != null) {
    const journal = normalizeJournal(raw.localJournal);
    imported.journalId = newJournalId();
    if (!localWrite(portfolioJournalPrefix+imported.journalId,journal)) throw new Error("浏览器无法恢复流水备份。");
  } else if (imported.name===portfolio.name && portfolio.journalId) {
    imported.journalId = portfolio.journalId;
  }
  try {await writePortfolio(imported,imported.navHistory);}
  catch (error) {
    if (raw.localJournal != null) {
      try {localStorage.removeItem(portfolioJournalPrefix+imported.journalId);} catch {}
    }
    throw error;
  }
  return "已恢复「"+portfolio.name+"」";
}

async function importPortfolioPositions(raw,positions) {
  const saved = readPortfolioBook();
  const current = demo ? (saved ? normalizePortfolio(saved) : blankPortfolio()) : portfolio;
  const defaults = !saved && !current.positions.length ? {name:raw.name,base:raw.base} : {};
  const next = normalizePortfolio({...current,...defaults,positions,date:raw.date ?? ""});
  await writePortfolio(next);
  return "已导入 "+next.positions.length+" 项持仓";
}

function mergePortfolioJournal(source) {
  if (demo) throw new Error("请退出演示后再合并流水。");
  const incoming = normalizeJournal(source);
  const current = readPrivateJournal();
  const ids = new Set(current.entries.map(row=>row.id));
  const checkpoints = new Set(current.entries.filter(row=>row.kind==="equity").map(row=>row.date+"/"+row.currency));
  let skipped = 0;
  const added = incoming.entries.filter(row=>{
    if (ids.has(row.id)) return false;
    if (row.kind==="equity" && checkpoints.has(row.date+"/"+row.currency)) {
      skipped++;
      return false;
    }
    return true;
  });
  if (added.length) savePrivateJournal(book=>({...book,entries:[...book.entries,...added]}));
  const repeated = incoming.entries.length-added.length-skipped;
  return "已追加 "+added.length+" 条流水"+(repeated?" · 跳过 "+repeated+" 条相同编号":"")
    +(skipped?" · 保留 "+skipped+" 条同日同币种的本机净值":"");
}

const importButton = by("import-backup");
const importInput = by("import-portfolio");
const importFeedback = by("portfolio-import-status");
importButton.addEventListener("click",()=>importInput.click());
importInput.addEventListener("change",async ()=>{
  const [file] = importInput.files;
  if (!file) return;
  importButton.disabled = true;
  try {
    if (file.size>50*1024*1024) throw new Error("JSON 文件不能超过 50 MB。");
    if (/\.zip$/i.test(file.name??"")) throw new Error("请先解压 ZIP，再导入其中的 JSON。恢复流水请使用组合备份。");
    const raw = JSON.parse(await file.text());
    await portfolioDatabaseReady;
    const journal = raw?.localJournal ?? raw;
    let type, result;
    if(raw?.type==="market-account-values"){
      type="分账户估值";result=importAccountValues(raw);
    } else if (Array.isArray(raw?.positions)) {
      const backup = ["navHistory","localJournal","rates","weights","scenarios"].some(key=>Object.hasOwn(raw,key));
      type = backup ? "组合备份" : "持仓";
      result = await (backup ? restorePortfolioBackup(raw) : importPortfolioPositions(raw,raw.positions));
    } else if (Array.isArray(raw?.history?.currentPositions)) {
      type = "完整历史分析";
      result = await importPortfolioPositions(raw,raw.history.currentPositions);
    } else if (Array.isArray(journal?.entries)) {
      type = "流水";
      result = mergePortfolioJournal(journal);
    } else if (Array.isArray(raw?.holdings)) {
      throw new Error("识别为分析报表。请使用组合备份或「导出完整历史数据」的 JSON 导入持仓。");
    } else if (raw?.sourcePeriods && raw?.firstradeJournal) {
      const companion = raw.localImportPortfolio;
      const filename = typeof companion==="string" && /^组合备份-[^/\\\r\n]{1,180}\.json$/u.test(companion)
        ? companion : "以「组合备份-」开头的配套 JSON";
      throw new Error("识别为券商对账归档。要恢复持仓和流水，请导入 "+filename+"。");
    } else {
      throw new Error("无法识别。请选择组合备份、持仓、完整历史分析或流水 JSON。");
    }
    if (type!=="流水" && type!=="分账户估值") {
      refreshScope();
      resetSimulationTransactions();
      by("base-currency").value = portfolio.base;
      drawOrders();
      loadRates();
      refreshPortfolioQuotes();
    }
    draw();
    importFeedback.textContent = "导入成功 · 识别为"+type+" · "+result;
  } catch(error) {
    const message = error instanceof SyntaxError ? "文件无法读取为 JSON。" : error.message;
    importFeedback.textContent = "导入失败 · "+message;
  } finally {
    importFeedback.hidden = false;
    importInput.value = "";
    importButton.disabled = false;
  }
});

async function referenceRates(date) {
  const end = date || formatter.format(Date.now());
  const start = new Date(Date.parse(end)-9*86400000).toISOString().slice(0,10);
  const query = new URLSearchParams({base:"USD",symbols:currencyList.filter(x=>!["USD","TWD","CNH"].includes(x)).join(",")});
  const request = await fetch("https://api.frankfurter.dev/v1/"+start+".."+end+"?"+query,{signal:AbortSignal.timeout(9000)});
  if (!request.ok) throw new Error("参考汇率不可用");
  const values = await request.json();
  const dates = Object.keys(values.rates || {}).filter(value=>value<=end).sort();
  const currentDate = dates.at(-1);
  const previousDate = dates.at(-2);
  if (!currentDate) throw new Error("参考汇率日期缺失");
  return {rates:Object.fromEntries(Object.entries(values.rates[currentDate]).map(([key,value])=>[key,{now:value,prev:values.rates[previousDate]?.[key],date:currentDate}])),
    label:"Frankfurter 日度汇率 "+currentDate+(previousDate?" / "+previousDate:"")};
}

async function loadRates() {
  const request = ++fxRequest;
  const date = !livePortfolio && portfolio.date && portfolio.date<formatter.format(Date.now()) ? portfolio.date : "";
  if (activeFxDate!==date) autoRates={};
  activeFxDate=date;
  by("refresh").disabled = true;
  try {
    let values;
    if (!date) {
      values = await requestMarket("fx").then(({rates})=>{
        const newest = Math.max(...Object.entries(rates).filter(([key])=>key!=="USD").map(([,row])=>row.time).filter(fnum));
        if (!timelyMark(newest) || requiredRates().some(k=>!timelyMark(fxDateTime(rates[k])) || !(rates[k]?.now>0))) throw new Error("缺少有效汇率");
        return {rates,label:"Yahoo 最新汇率 "+timeAt(newest)+" 北京"};
      }).catch(()=>null);
    }
    values ??= await referenceRates(date);
    if (request !== fxRequest) return;
    autoRates = values.rates;
    fxInfo = values.label;
    localWrite(portfolioFxKey,{date,rates:autoRates,label:fxInfo});
    markRequest();
  } catch {
    if (request!==fxRequest) return;
    // Never substitute the undated site bundle or an expired cached rate.
    fxInfo = requiredRates().length ? "汇率更新失败" : "";
  } finally {
    if (request===fxRequest) {
      draw();
      by("refresh").disabled = false;
    }
  }
}

for (const [button,mode] of [["edit-portfolio","positions"],["enter-first","positions"],["edit-exposure","weights"],["edit-rates","rates"],["edit-stress","scenarios"]]) {
  by(button)?.addEventListener("click",()=>edit(mode));
}
by("editor-export").addEventListener("click",exportPortfolio);
editorDialog.addEventListener("close",()=>clearDownload(by("editor-download")));
for (const id of ["download-example","editor-example"]) {
  by(id)?.addEventListener("click",()=>downloadJson("Market-Portfolio-Example.json",{base:sample.base,positions:sample.positions}));
}
by("exit-demo")?.addEventListener("click",()=>location.reload());
by("base-currency").innerHTML = currencyOptions(portfolio.base);
by("base-currency").addEventListener("change",event=>{
  const code=event.target.value;
  if(!currencyValid(code))return;
  if(!localWrite(displayKey,code))persistenceWarning="浏览器未允许保存显示偏好。";
  applyDisplayCurrency(code);
});
function syncDisplayPreference(){
  const code=displayCurrency();
  if(code!==portfolio.base)applyDisplayCurrency(code);
}
window.addEventListener("storage",event=>{if(event.key===displayKey || event.key===null)syncDisplayPreference()});
window.addEventListener("pageshow",e=>{if(e.persisted)syncDisplayPreference()});
by("sample-portfolio")?.addEventListener("click",()=>{
  portfolio = {...normalizePortfolio(sample),base:displayCurrency()};
  demo = true;
  orders = [];
  exchanges = [];
  by("base-currency").value = portfolio.base;
  drawOrders();
  draw();
  loadRates();
});
by("holdings-sort")?.addEventListener("change",draw);
by("live-portfolio").checked = livePortfolio;
by("live-portfolio").addEventListener("change",event=>{
  livePortfolio = event.target.checked;
  localWrite("market-observation-live-prices",livePortfolio);
  draw();
  loadRates();
  refreshPortfolioQuotes();
  refreshNavHistory(portfolio,livePortfolio,demo,true);
  refreshPerformance();
});
const publicDialog = by("public-dialog");
by("public-portfolio")?.addEventListener("click",()=>{
  const rows = publicPositions();
  displayPublicRows("public-draft",rows);
  by("public-error").textContent = "";
  by("publish-portfolio").hidden = databaseVersion===null;
  by("unpublish-portfolio").hidden = databaseVersion===null;
  by("publish-portfolio").disabled = !rows.length;
  by("export-public").disabled = !rows.length;
  publicDialog.showModal();
});
by("export-public")?.addEventListener("click",()=>{
  const positions = publicPositions();
  if (positions.length) downloadJson("portfolio-public.json",{positions,publishedAt:new Date().toISOString()});
});
for (const [id,mode] of [["publish-portfolio","publish"],["unpublish-portfolio","unpublish"]]) {
  by(id)?.addEventListener("click",async()=>{
    try {
      if (mode==="publish" && cryptoLocalBook(portfolio)) throw new Error("含加密现货的组合仅在本机保存。");
      await updateDatabase(mode,{positions:mode==="publish"?publicPositions():[]});
      await publicSnapshot();
      publicDialog.close();
    } catch(error) {by("public-error").textContent=error.message;}
  });
}
let navInitialized = false;
const refreshLivePortfolio = (force = false)=>{
  loadRates();
  refreshPortfolioQuotes();
  refreshEtfDisclosures(force).then(changed=>{if(changed)draw();});
  refreshEtfSectors(force).then(changed=>{if(changed)draw();});
  if (navInitialized) {
    refreshNavHistory(portfolio,livePortfolio,demo,force);
    refreshPerformance(force);
  }
};
by("refresh").addEventListener("click",()=>refreshLivePortfolio(true));
initScope();
initPortfolioAnalysis();
initNavChart();
initPerformance();
initPortfolioJournal();
if (portfolioRiskPage || portfolioSimulationPage) initRealRisk();
initTargetPlan();
if (portfolioSimulationPage) initSimulationPage();
const simulationSector = by("simulation-sector");
if (simulationSector) {
  const selected = analysisPreferences.simulationSector;
  simulationSector.innerHTML = options(equitySectorNames,Object.hasOwn(equitySectorNames,selected) ? selected : "financials");
  simulationSector.addEventListener("change",() => {
    saveAnalysisPreference("simulationSector",simulationSector.value);
    draw();
  });
}
drawOrders();
draw();
refreshLivePortfolio();
const portfolioDatabaseReady = openDatabase().finally(()=>{
  if (!demo && !portfolio.navHistory) {
    const initial = recordNavHoldings(portfolio,migrateNavHistory());
    if (initial !== portfolio) {
      portfolio = initial;
      navStorageError = !localWrite(storageKeys.portfolio,portfolio);
    }
  }
  navInitialized = true;
  refreshScope();
  refreshNavHistory(portfolio,livePortfolio,demo);
  refreshPerformance();
});
if (portfolioHoldingsPage) {
  publicSnapshot();
  if (location.hash==="#edit-positions") edit("positions");
  if (location.hash==="#simulation-title") location.replace("./simulation.html#simulation-title");
}
window.addEventListener("storage",event=>{
  if (portfolio.journalId && event.key===portfolioJournalPrefix+portfolio.journalId) draw();
  if (event.key===realRiskKey && portfolioSimulationPage) {
    syncRealBudgetFields(realRiskView.result,true);
    renderRealBudget();
  }
  if (event.key===simulationExchangesKey && !demo) {
    exchanges = readPlanRows(simulationExchangesKey);
    if (portfolioSimulationPage) drawExchanges();
    draw();
  }
  if (event.key===analysisRateKey) {
    for (const currency of Object.keys(analysisRates)) delete analysisRates[currency];
    Object.assign(analysisRates,localRead(analysisRateKey,{}));
    renderRiskAnalysis();
  }
  if (event.key==="market-observation-live-prices") {
    livePortfolio = localRead(event.key,true);
    by("live-portfolio").checked = livePortfolio;
    draw();
    refreshLivePortfolio();
  }
  if (event.key===analysisPreferencesKey) {
    Object.assign(analysisPreferences,localRead(analysisPreferencesKey,{}));
    syncAnalysisRanges();
    if (by("performance-benchmark")) by("performance-benchmark").value = performanceReference();
    if (by("risk-recorded")) by("risk-recorded").checked = Boolean(analysisPreferences.recordedOnly);
    if (by("drawdown-limit")) by("drawdown-limit").value = +(analysisDrawdownLimit()*100).toFixed(2);
    draw();
  }
  if (event.key===concentrationLimitsKey) {
    const limits = readConcentrationLimits();
    for (const key of Object.keys(concentrationFields)) {
      if (!fnum(limits[key])) continue;
      analysisLimits[key] = limits[key];
      if (by("concentration-"+key+"-limit")) by("concentration-"+key+"-limit").value = limits[key];
    }
    draw();
  }
  if (event.key===targetStorageKey && !demo) draw();
  if (event.key===simulationOrdersKey && !demo) {
    orders = readPlanRows(simulationOrdersKey);
    drawOrders();
    draw();
    refreshPerformance();
  }
  if (event.key===storageKeys.portfolio && !demo) {
    const fresh = readPortfolioBook();
    if (!fresh) return;
    try {portfolio = {...normalizePortfolio(fresh),base:displayCurrency()};}
    catch {return;}
    by("base-currency").value = portfolio.base;
    drawOrders();
    if (portfolioSimulationPage) drawExchanges();
    draw();
    refreshLivePortfolio();
  }
});
setInterval(()=>{if(!document.hidden)refreshLivePortfolio();},60000);
document.addEventListener("visibilitychange",()=>{if(!document.hidden)refreshLivePortfolio();});
