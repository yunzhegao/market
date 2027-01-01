"use strict";

const performanceCacheKey = "market-performance-prices-v1";
const performancePrices = new Map();
const performanceRequests = new Map();
for (const [symbol,record] of Object.entries(localRead(performanceCacheKey,{}))) {
  if (!symbolValid(symbol) || typeof record?.currency!=="string" || !Array.isArray(record.rows)) continue;
  const byDate = new Map(record.rows.filter(row=>validNavDate(row?.[0]) && fnum(row[1]?.price) && fnum(row[1]?.close)));
  if (!byDate.size) continue;
  performancePrices.set(symbol,{currency:record.currency,byDate});
  if (record.request) performanceRequests.set(symbol,record.request);
}

function storePerformancePrices() {
  const entries = {};
  let remaining = 1200000;
  for (const [symbol,quote] of [...performancePrices].reverse()) {
    const record = {currency:quote.currency,rows:[...quote.byDate],request:performanceRequests.get(symbol)};
    remaining -= JSON.stringify(record).length+symbol.length+6;
    if (remaining<0) break;
    entries[symbol] = record;
  }
  localWrite(performanceCacheKey,entries);
}
const performanceView = {range:"month",mode:"total",plot:null,selected:null,rows:[],comparisons:{},visible:new Set(Object.keys(performanceBenchmarks))};
const riskView = {range:"year",report:null};
const rollingRiskViews = [
  {prefix:"risk-rolling",format:performanceRollingPercent,plot:null,selected:null},
  {prefix:"risk-benchmark-rolling",format:performanceRollingRatio,plot:null,selected:null},
];
function performanceRollingPercent(value) {return performancePercent(value);}
function performanceRollingRatio(value) {return fmt(value,2);}
function resetRollingSelections() {
  for (const view of rollingRiskViews) view.selected = null;
}
let performanceLoading = false;
let performanceQueued = false;
let performanceForceQueued = false;
let performanceLastMessage = "";

const performanceRiskMetrics = [
  ["volatility","年化波动率",true,"每日收益的样本标准差乘以 √252。数值越高，收益起伏越大。"],
  ["maximum","模拟最大回撤",true,"区间内从累计收益高点到后续低点的最大跌幅。"],
  ["sharpe","夏普比率",false,"每期超额收益的均值除以其样本标准差，再乘以 √252。用当前显示币种的年化无风险率按实际日数折算。"],
  ["sortino","索提诺比率",false,"每期平均超额收益除以相对最低目标收益的下行偏差，再乘以 √252。最低目标沿用同币种无风险率。"],
  ["beta","Beta",false,"组合和所选基准每日收益的协方差，除以基准收益方差。1 表示对基准的平均敏感度为一倍。"],
  ["correlation","基准相关性",false,"对齐日期后的组合与基准日收益 Pearson 相关系数，范围 −1 至 +1。"],
  ["calmar","卡玛比率",false,"区间收益按日历天数几何年化，再除以最大回撤的绝对值。至少覆盖 90 个日历日。"],
  ["var","单期 VaR 95%",true,"把观察到的单期收益排序，取最差 5% 样本中最轻的损失。"],
  ["cvar","单期 CVaR 95%",true,"最差 5% 样本的平均损失。"],
  ["upside","上行捕获率",true,"只取基准上涨期，组合的几何年化收益除以基准收益。"],
  ["downside","下行捕获率",true,"只取基准下跌期，组合的几何年化收益除以基准收益。当两者都下跌时，低于 100% 表示组合跌得更少。"],
];
const performanceRiskDefinitions = [
  ...performanceRiskMetrics.map(([,label,,meaning])=>[label,meaning]),
  ["持仓波动风险贡献","单项持仓每期收益贡献与组合收益的协方差，除以组合收益方差。现金和 BOXX 的贡献省略，负值表示该项分散了部分波动。"],
  ["持仓相关性矩阵","按账户列出当前持仓，排除现金和 BOXX。采用所选区间内可对齐的复权收益和汇率计算 Pearson 相关系数，每对至少需 60 个日收益或 12 个完整周收益。"],
];
const performancePp = value => fnum(value) ? plus(value*100)+" pp" : "—";
const performancePercent = value => fnum(value) ? fmt(value*100)+"%" : "—";
const performanceSigned = value => fnum(value) ? '<span class="'+tone(value)+'">'+pctText(value*100)+'</span>' : "—";
const performanceScope = () => null;
const performanceReference = () => Object.hasOwn(performanceBenchmarks,analysisPreferences.benchmark) ? analysisPreferences.benchmark : "spyMix";

function performanceAccounts(state) {
  // The combined series always uses the full historical schedule, including closed accounts.
  const names = new Set(state.positions.filter(row=>row.quantity>0 && row.kind!=="cash").map(row=>row.account));
  return [...names].sort((a,b)=>a.localeCompare(b,"zh-CN"));
}

function updatePerformanceAccounts(accounts) {
  const select = by("performance-account");
  if (!select) return;
  const selected = performanceScope()===null ? "all" : "account:"+performanceScope();
  const markup = '<option value="all">全部账户</option>'+accounts.map(name=>'<option value="account:'+esc(name)+'">'+esc(name)+'</option>').join("");
  if (select.innerHTML!==markup) select.innerHTML = markup;
  select.value = [...select.options].some(option=>option.value===selected) ? selected : "all";
}

function performanceSymbols(state,from,to) {
  const symbols = new Set(performanceBenchmarkSymbols);
  if (state.base!=="USD") symbols.add(navFxSymbol(state.base));
  const simulated = simulationAnalysis?.after?.values ?? [];
  const positions = [...state.positions,...simulated,...performanceSchedule(state,from,to).flatMap(row=>row.holdings)];
  for (const row of positions) {
    if (!(row.quantity>0)) continue;
    if (row.kind!=="cash") symbols.add(row.symbol);
    if (row.currency!=="USD" && row.currency!==state.base) symbols.add(navFxSymbol(row.currency));
  }
  return [...symbols];
}

async function refreshPerformance(force=false) {
  if (!navInitialized || demo || !hasApi || !livePortfolio || (!scopedPortfolio().positions.length && !scopedPortfolio().navHistory)) return;
  if (performanceLoading) {
    performanceQueued = true;
    performanceForceQueued ||= force;
    return;
  }
  const now = Date.now();
  const {from,to} = navRangeDates("year",now);
  const symbols = performanceSymbols(scopedPortfolio(),from,to).filter(symbol=>{
    const request = performanceRequests.get(symbol);
    return force || request?.date!==to || (!request.full && now-request.time>=15*60000);
  });
  if (!symbols.length) return;
  performanceLoading = true;
  performanceLastMessage = "";
  renderPerformance();
  try {
    let unsupported = false, failed = false;
    for (let i=0;i<symbols.length && !unsupported;i+=12) {
      const batches = [i,i+4,i+8].map(start=>symbols.slice(start,start+4)).filter(batch=>batch.length);
      const results = await Promise.allSettled(batches.map(batch=>requestMarket("performance",{symbols:batch.join(","),from,to},35000)));
      for (const [index,result] of results.entries()) {
        const batch = batches[index];
        if (result.status==="rejected") {
          failed = true;
          unsupported ||= result.reason?.code==="scope" || result.reason?.status===404;
        }
        for (const symbol of batch) {
          const quote = result.status==="fulfilled" ? result.value.prices?.[symbol] : null;
          const byDate = new Map();
          if (typeof quote?.currency==="string" && Array.isArray(quote.rows)) {
            for (const row of quote.rows) {
              if (!Array.isArray(row) || !validNavDate(row[0]) || !(row[1]>0) || !fnum(row[1])) continue;
              const fx = /^USD[A-Z]{3}=X$/.test(symbol);
              const close = fx ? row[1] : row[3];
              if (fnum(close) && close>0) byDate.set(row[0],{price:row[1],close,splitClose:row[4],source:row[2]});
            }
            if (byDate.size) performancePrices.set(symbol,{currency:quote.currency,byDate});
          }
          const expected = (navCutoff(to)-navCutoff(from))/navDayMs+1;
          performanceRequests.set(symbol,{date:to,time:now,full:byDate.size>=expected-2});
        }
      }
      // Back off the entire request when the deployed Worker still serves the older API.
      if (unsupported) {
        for (const symbol of symbols) performanceRequests.set(symbol,{date:to,time:now,full:false});
      }
    }
    if (!unsupported) storePerformancePrices();
    performanceLastMessage = unsupported ? "历史收益需要部署新版行情 Worker。"
      : failed ? "部分历史行情请求失败，将在下次刷新时重试。" : "";
  } finally {
    performanceLoading = false;
    renderPerformance();
    renderSimulationRisk();
    if (performanceQueued) {
      const force = performanceForceQueued;
      performanceQueued = false;
      performanceForceQueued = false;
      refreshPerformance(force);
    }
  }
}

function showPerformancePoint() {
  const {rows,comparisons,visible,selected,plot,mode} = performanceView;
  const index = Math.min(selected ?? rows.length-1,rows.length-1);
  const point = rows[index];
  if (!point || !plot) return;
  const readings = [{label:"组合估算",color:"var(--chart-line)",value:point.value-1}];
  for (const [key,series] of Object.entries(comparisons)) {
    if ((mode==="excess" ? key===performanceReference() : visible.has(key)) && series) {
      readings.push({...performanceBenchmarks[key],value:series[index].value-1});
    }
  }
  const format = (value,relative) => relative ? performancePp(value) : pctText(value*100);
  if (mode==="excess") readings.push({label:"超额收益",color:"var(--chart-line)",value:readings[0].value-readings[1].value,relative:true});
  if (mode==="drawdown") {
    readings[0].value = plot.points[index][1]/100;
    for (const reading of readings.slice(1)) reading.value = performanceView.drawdownPaths[reading.label][index];
  }
  const active = selected!==null;
  const x = plot.x(index);
  const y = plot.y(plot.points[index][1]);
  plot.guide.setAttribute("x1",x);
  plot.guide.setAttribute("x2",x);
  plot.guide.setAttribute("y1",plot.top);
  plot.guide.setAttribute("y2",plot.bottom);
  plot.guide.style.opacity = active ? "1" : "0";
  plot.cursor.setAttribute("cx",x);
  plot.cursor.setAttribute("cy",y);
  plot.cursor.style.opacity = active ? "1" : "0";
  plot.tip.hidden = !active;
  if (active) {
    plot.tipTime.textContent = point.date + (mode==="drawdown" ? " · 回撤" : mode==="total" ? " · 累计收益" : "");
    plot.tipValue.innerHTML = readings.map(({label,color,value,relative})=>
      '<span class="performance-tip-row"><i style="--series-color:'+color+'"></i><span>'+esc(label)+'</span><b class="'+tone(value)+'">'+esc(format(value,relative))+'</b></span>'
    ).join("");
    placePlotTip(plot,x,y);
  }
  by("performance-readout").innerHTML = '<span>'+esc(point.date)+'</span>'
    +readings.map(({label,value,relative})=>'<span>'+esc(label)+' <strong class="'+tone(value)+'">'+esc(format(value,relative))+'</strong></span>').join("");
}

function drawPerformancePlot() {
  const {rows,comparisons,visible,mode} = performanceView;
  if (!rows.length) return;
  const target = by("performance-chart");
  const excess = mode==="excess", drawdown = mode==="drawdown", benchmark = comparisons[performanceReference()];
  by("performance-legend").hidden = excess;
  target.hidden = excess && !benchmark;
  by("performance-readout").hidden = target.hidden;
  by("performance-excess-note").hidden = !excess && !drawdown;
  by("performance-excess-note").textContent = target.hidden ? "所选基准缺少同区间行情，无法显示超额收益。"
    : drawdown ? "每条线自该区间内各自最高点计算回撤。" : "组合累计收益减去 "+performanceBenchmarks[performanceReference()].label+" 的累计收益，单位为百分点。";
  if (target.hidden) {performanceView.plot=null;return;}
  const primary = drawdown ? drawdownPath(rows) : rows.map((row,i)=>row.value-(excess?benchmark[i].value:1));
  const points = rows.map((row,i)=>[navCutoff(row.date),primary[i]*100]);
  performanceView.drawdownPaths = {};
  performanceView.plot = drawMarketPlot(target,points,{
    base:0,drawdown,quietCursor:true,axisWidth:60,axisFormat:value=>fmt(value,1)+(excess?" pp":"%"),
    axisLabel:row=>navDate(row[0]).slice(5).replace("-","/"),
    overlays:excess ? [] : Object.entries(comparisons).filter(([key,series])=>visible.has(key)&&series).map(([key,series])=>{
      const {label,color} = performanceBenchmarks[key];
      const values = drawdown ? drawdownPath(series) : series.map(row=>row.value-1);
      if (drawdown) performanceView.drawdownPaths[label] = values;
      return {color,values:values.map(value=>value*100)};
    }),
  });
  performanceView.plot.tip.classList.add("performance-tip");
  showPerformancePoint();
}

function renderPerformanceLegend() {
  const item = (key,label,color)=>'<label class="quote-switch performance-benchmark"><input type="checkbox" value="'+esc(key)+'"'
    +(performanceView.visible.has(key)?" checked":"")+(!performanceView.comparisons[key]?" disabled":"")
    +'><i style="--series-color:'+color+'"></i>'+esc(label)+'</label>';
  by("performance-legend").innerHTML = '<span class="performance-benchmark"><i style="--series-color:var(--chart-line)"></i>组合估算</span>'
    +Object.entries(performanceBenchmarks).map(([key,{label,color}])=>item(key,label,color)).join("");
}

function performanceProvenance(result) {
  if (!result.rows.length || !result.simulated) return "按历史持仓快照估算";
  return result.simulated===result.rows.length-1 ? "固定持仓模拟" : "含固定持仓模拟："+result.simulated+" 期";
}

function renderPerformanceAccounts(accounts,from,to,base) {
  const details = by("performance-accounts");
  details.hidden = accounts.length<2 || Boolean(simulationRequested && simulationAnalysis?.after);
  if (details.hidden || !details.open) return;
  const data = accounts.map(name=>({name,result:performanceSeries(performanceSchedule(scopedPortfolio(),from,to,name),base,performancePrices)}));
  const ready = data.filter(row=>row.result.rows.length>=2);
  const start = ready.map(row=>row.result.rows[0].date).sort().at(-1);
  const end = ready.map(row=>row.result.rows.at(-1).date).sort()[0];
  const comparable = ready.length>=2 && start<end;
  by("performance-account-data").hidden = !comparable;
  by("performance-account-status").textContent = comparable ? start+" – "+end+" · "+base+" · 仅对比当前有证券或其他非现金持仓的账户，历史总计包含已清仓账户。"
    : "至少两个账户需要有重合的有效估值区间。";
  if (!comparable) return;
  table("performance-account-table",["账户","模拟收益","模拟最大回撤","年化波动率","持仓依据"],data.map(({name,result})=>{
    const rows = result.rows.filter(row=>row.date>=start && row.date<=end);
    if (rows.length<2) return [td(esc(name)),td("—"),td("—"),td("—"),td("缺少有效区间")];
    const change = rows.at(-1).value/rows[0].value-1;
    const drawdown = performanceDrawdown(rows);
    const history = {rows,simulated:rows.slice(1).filter(row=>row.estimated).length};
    const volatility = performanceRisk(rows,null,drawdown)?.volatility;
    return [td(esc(name)),td(performanceSigned(change)),td(performancePercent(drawdown?.decline)),td(performancePercent(volatility)),td(esc(performanceProvenance(history)))];
  }));
}

function renderPerformanceAttribution(result,drawdown,benchmark,base) {
  const {rows} = result;
  const last = rows.at(-1);
  const available = drawdown?.decline<0;
  const summary = [];
  if (available) {
    const peak = rows[drawdown.start].date, trough = rows[drawdown.trough].date;
    const recovery = drawdown.recovery>=0 ? rows[drawdown.recovery].date : null;
    summary.push("模拟最大回撤 "+performancePercent(drawdown.decline)+"（"+peak+" → "+trough+"，"+performanceDaysBetween(peak,trough)+" 天）");
    summary.push(recovery ? "已于 "+recovery+" 恢复（共 "+performanceDaysBetween(peak,recovery)+" 天）"
      : "尚未恢复（"+performanceDaysBetween(peak,last.date)+" 天）· 已收复 "+performancePercent(drawdown.progress));
  } else summary.push("此区间未出现回撤");
  if (benchmark) summary.push("较 "+performanceBenchmarks[performanceReference()].label+" 超额 "+performancePp(last.value-benchmark.at(-1).value));
  const sectors = createSectorLookup(portfolio,demo);
  const total = performanceAttribution(rows,0,rows.length-1,sectors);
  const loss = available ? performanceAttribution(rows,drawdown.start,drawdown.trough,sectors) : null;
  by("performance-drawdown").textContent = summary.join(" · ")+" · "+base+" · "+performanceProvenance(result);
  const assetMap = new Map(total.assets.map(row=>[row.key,row]));
  for (const drop of loss?.assets ?? []) assetMap.set(drop.key,{...drop,...assetMap.get(drop.key),drop:drop.price+drop.fx});
  const items = [...assetMap.values()].sort((a,b)=>Math.abs(b.drop??b.price+b.fx)-Math.abs(a.drop??a.price+a.fx));
  table("performance-asset-attribution",["持仓","区间贡献","回撤贡献"],items.map(row=>[
    td(esc(row.label)),td(performancePp(row.price+row.fx)),td(performancePp(loss ? row.drop??0 : null)),
  ]));
  const group = new Map(loss?.industries);
  const totalByIndustry = new Map(total.industries);
  const sectorItems = [...new Set([...totalByIndustry.keys(),...group.keys()])].map(sector =>
    [sectorNames[sector] ?? sector,totalByIndustry.get(sector) ?? 0,loss ? group.get(sector) ?? 0 : null]);
  sectorItems.push(["汇率影响",total.fx,loss?.fx]);
  table("performance-sector-attribution",["行业／资产类别","区间贡献","回撤贡献"],sectorItems.map(([label,value,drop])=>[
    td(esc(label)),td(performancePp(value)),td(performancePp(drop)),
  ]));
  const top = rows => rows.filter(([,value])=>fnum(value) && Math.abs(value)>1e-8)
    .sort((a,b)=>Math.abs(b[1])-Math.abs(a[1])).slice(0,6);
  const empty = available ? "区间内没有可绘制的回撤贡献。" : "本区间没有回撤，下表列出收益贡献。";
  by("performance-asset-bars").innerHTML = signedBars(top(items.map(row=>[row.label,row.drop])),performancePp,empty);
  by("performance-sector-bars").innerHTML = signedBars(top(sectorItems.map(([label,,drop])=>[label,drop])),performancePp,empty);
  return {total,loss};
}

function riskMetricMissing(key,risk,bench,rate,rows) {
  const min = performanceMinimum;
  const required = key==="volatility" ? min.volatility : ["var","cvar"].includes(key) ? min.tail : min.ratios;
  if (risk.observations<required) return "至少 "+required+" 期";
  if (["sharpe","sortino"].includes(key) && rate===null) return "请填同币种无风险率";
  if (key==="calmar" && performanceDaysBetween(rows[0].date,rows.at(-1).date)<90) return "至少 90 个日历日";
  if (["beta","correlation","upside","downside"].includes(key) && !bench) return "缺少基准报价";
  const direction = key==="upside" ? 1 : key==="downside" ? -1 : 0;
  if (direction && bench.slice(1).filter(row=>row.change*direction>0).length<min.capture) {
    return "至少 "+min.capture+" 个基准"+(direction>0?"上涨":"下跌")+"期";
  }
  return "分母无有效波动或回撤";
}

function historicalAvailability() {
  return demo ? "演示持仓未载入历史行情。" : !hasApi ? "历史分析需要配置行情接口。"
    : !livePortfolio ? "开启自动行情后更新历史分析。" : performanceLoading ? "正在获取区间历史行情与汇率…"
    : performanceLastMessage || "此区间暂无连续的有效收益样本。";
}

function analysisDataset(range,now,{recordedOnly=false,account=performanceScope()}={}) {
  if (account!==null && !performanceAccounts(scopedPortfolio()).includes(account)) account = null;
  const requested = navRangeDates(range,now), base = portfolio.base;
  const {from,to} = requested;
  const scenario = simulationRequested ? simulationAnalysis?.after : null;
  const scope = account===null ? scenario : scenario && {
    values:scenario.values.filter(row=>row.account===account),nav:scenario.accounts.get(account)??0,
  };
  const schedule = scenario ? performanceFixedSchedule(scope,from,to) : performanceSchedule(scopedPortfolio(),from,to,account);
  const result = demo ? {rows:[]} : performanceSeries(schedule,base,performancePrices,{recordedOnly:recordedOnly&&!scenario});
  const {rows} = result;
  const comparisons = Object.fromEntries(Object.entries(performanceBenchmarks).map(([key,{mix}])=>
    [key,performanceBenchmark(rows.map(row=>row.date),base,performancePrices,mix)]));
  const bench = comparisons[performanceReference()];
  const drawdown = performanceDrawdown(rows);
  return {requested,account,recordedOnly:recordedOnly&&!scenario,result,comparisons,bench,drawdown,scenario:Boolean(scenario)};
}

function currentRiskAssets({account,scenario}) {
  const report = scenario ? simulationAnalysis?.after : simulationAnalysis?.before;
  const positions = (report?.values ?? scopedPortfolio().positions).filter(row=>row.quantity>0 && (account===null || row.account===account));
  const assets = mergeAssets(positions);
  const nav = sum(assets,"marketValue");
  return assets.filter(attributionAsset).map(row=>({...row,key:performanceKey(row),label:performanceLabel(row),
    currentWeight:nav>0 && fnum(row.marketValue) ? row.marketValue/nav : null}))
    .sort((a,b)=>(b.currentWeight??-1)-(a.currentWeight??-1) || a.label.localeCompare(b.label));
}

function riskContributionAssets(risk,assets) {
  const current = new Map(assets.map(row=>[row.key,row]));
  const historical = risk?.assets ?? [];
  const known = new Set(historical.map(row=>row.key));
  return [...historical.map(row=>({...row,currentWeight:current.has(row.key) ? current.get(row.key).currentWeight : 0})),
    ...assets.filter(row=>!known.has(row.key)).map(({key,label,currentWeight})=>({key,label,currentWeight,weight:null,risk:null}))];
}

function riskHoldingCorrelation(assets,requested,weekly=false) {
  return performanceHoldingCorrelation(assets,requested,portfolio.base,demo ? new Map() : performancePrices,weekly);
}

function renderRiskContribution(assets) {
  const usable = assets.filter(row=>fnum(row.weight) && fnum(row.risk));
  const leading = usable.slice().sort((a,b)=>Math.abs(b.risk)-Math.abs(a.risk)).slice(0,6);
  const heaviest = usable.reduce((max,row)=>!max || row.weight>max.weight ? row : max,null);
  if (heaviest && !leading.includes(heaviest)) leading.push(heaviest);
  const min = Math.min(0,...leading.map(row=>row.risk));
  const max = Math.max(.01,...leading.flatMap(row=>[row.risk,row.weight]));
  const zero = -min/(max-min)*100;
  const bars = row => [row.weight,row.risk].map((value,index) => {
    const end = (value-min)/(max-min)*100;
    const label = (index ? "波动风险贡献 " : "平均持仓权重 ")+performancePercent(value);
    return '<div class="contribution-track"><span aria-hidden="true"><i class="contribution-zero" style="left:'+zero+'%"></i>'
      +'<b class="'+(index && value<0 ? "contribution-negative" : index ? "contribution-risk" : "contribution-weight")
      +'" style="left:'+Math.min(zero,end)+'%;width:'+Math.abs(end-zero)+'%"></b></span>'
      +'<strong aria-label="'+esc(label)+'">'+performancePercent(value)+'</strong></div>';
  }).join("");
  by("risk-contribution-chart").innerHTML = leading.length ? '<div class="contribution-legend"><span>平均持仓权重</span><span>波动风险贡献</span></div>'
    +'<ul class="contribution-bars">'+leading.map(row=>'<li><strong>'+esc(row.label)+'</strong><div>'+bars(row)+'</div></li>').join("")+'</ul>'
    : '<p class="work-note">当前区间的波动风险贡献无法估算。</p>';
}

function renderRiskAnalysis() {
  if (!by("risk-title")) return;
  const base = portfolio.base, account = performanceScope();
  const scenario = Boolean(simulationRequested && simulationAnalysis?.after);
  const checkbox = by("risk-recorded");
  checkbox.disabled = scenario;
  const data = analysisDataset(riskView.range,Date.now(),{recordedOnly:checkbox.checked});
  const {result,bench,drawdown,recordedOnly} = data;
  const {rows} = result, benchmark = performanceBenchmarks[performanceReference()];
  const rateInput = by("risk-free-rate");
  const manual = fnum(analysisRates[base]);
  const asOf = rows.at(-1)?.date;
  if (asOf && !manual) refreshRiskReference();
  const rate = analysisAnnualRate(base,asOf);
  const reference = !manual && analysisRateReference(base,asOf);
  const rateSource = manual ? "手动无风险率 "+performancePercent(rate) : reference
    ? "美国 3 个月期国债 · "+reference[0]+" · "+performancePercent(rate)
    : "同币种无风险率待填";
  const risk = performanceRisk(rows,bench,drawdown,rate);
  const assets = currentRiskAssets(data);
  riskView.report = {...data,rate,risk,assets};
  renderRiskOverview(riskView.report);
  by("risk-account").textContent = account ?? scopeLabel();
  by("risk-rate-currency").textContent = base;
  if (document.activeElement!==rateInput || rateInput.dataset.currency!==base) {
    rateInput.value = manual ? analysisRates[base] : "";
    rateInput.dataset.currency = base;
  }
  rateInput.placeholder = reference ? fmt(reference[1],2)+"（自动）" : "未设置";
  const notes = risk ? [rows[0].date+" – "+rows.at(-1).date,base,risk.observations+" 期",performanceProvenance(result),
    bench?benchmark.label:"所选基准缺少报价",rateSource]
    : [recordedOnly && !performanceLoading && result.expected<2 ? "区间内基于持仓记录的估值点不足两个。" : historicalAvailability()];
  if (result.missing?.length) notes.push("缺少 "+result.missing.slice(0,5).join("、"));
  by("risk-status").textContent = notes.join(" · ");
  by("risk-data").hidden = !risk && !assets.length;
  by("risk-metrics").hidden = !risk;
  const contributions = riskContributionAssets(risk,assets);
  by("risk-contribution-wrap").hidden = !contributions.length;
  const observations = risk?.observations ?? 0, threshold = performanceMinimum.ratios;
  const frame = observations>=threshold ? "" : " 波动风险贡献至少需要 "+threshold+" 期，当前 "+observations+" 期。";
  by("risk-contribution-note").textContent = "现金和 BOXX 的贡献省略。资金权重以组合市值为基准，历史贡献沿用所选区间的持仓口径。"+frame;
  table("risk-contribution",["持仓","当前资金权重","区间平均权重","区间波动风险占比"],contributions.map(row=>[
    td(esc(row.label)),td(performancePercent(row.currentWeight)),td(performancePercent(row.weight)),td(performancePercent(row.risk)),
  ]));
  renderRiskContribution(contributions);
  renderRiskCorrelation();
  for (const view of rollingRiskViews) by(view.prefix).hidden = !risk;
  if (!risk) {
    for (const view of rollingRiskViews) view.plot = null;
    return;
  }
  by("risk-metrics").innerHTML = performanceRiskMetrics.filter(([key])=>!["maximum","volatility"].includes(key)).map(([key,label,pct])=>{
    const value = risk[key];
    const why = fnum(value) ? "" : '<small>'+esc(riskMetricMissing(key,risk,bench,rate,rows))+'</small>';
    return '<div><dt>'+esc(label)+'</dt><dd>'+(pct?performancePercent(value):fmt(value))+'</dd>'+why+'</div>';
  }).join("");
  for (const view of rollingRiskViews) renderRollingRisk(view);
}

function renderRiskCorrelation() {
  if (!riskView.report) return;
  const {assets,requested,scenario} = riskView.report;
  const weekly = by("risk-correlation-frequency").value==="week";
  const {labels,observations,minimum,values,sampleCounts} = riskHoldingCorrelation(assets,requested,weekly);
  by("risk-correlation-wrap").hidden = !labels.length;
  by("risk-correlation-note").textContent = labels.length ? (scenario ? "模拟持仓" : "当前持仓")+" "+labels.length+" 项 · 区间内 "+observations
    +(weekly ? " 个完整周，每对至少需 " : " 个日收益时点，每对至少需 ")+minimum+" 个共同样本。缺少样本或收益无波动时显示 —。"
    : "所选账户暂无现金和 BOXX 以外的持仓。";
  if (!labels.length) return;
  table("risk-correlation",["持仓",...labels],values.map((row,i)=>[
    '<th scope="row">'+esc(labels[i])+'</th>',...row.map((value,j)=>{
      const count = sampleCounts[i][j];
      const note = count+" 个共同样本"+(count<minimum ? "，样本不足" : fnum(value) ? "" : "，收益无有效波动");
      const attrs = ' title="'+esc(note)+'"';
      return fnum(value) ? '<td'+attrs+' class="correlation-cell '+(value<0 ? "correlation-negative" : "correlation-positive")
        +'" style="--correlation-intensity:'+Math.min(84,Math.abs(value)*84).toFixed(1)+'%">'+fmt(value)+'</td>' : '<td'+attrs+'>—</td>';
    }),
  ]));
}

function renderRollingRisk(view) {
  if (!riskView.report?.risk) return;
  const metric = by(view.prefix+"-metric").value;
  const target = by(view.prefix+"-chart");
  const {result,bench} = riskView.report;
  const values = performanceRolling(result.rows,bench,metric);
  target.hidden = !values.length;
  by(view.prefix+"-status").textContent = values.length ? "每 "+performanceMinimum.rolling+" 期"
    : !bench && ["beta","correlation"].includes(metric) ? "需要同区间基准报价。"
    : "需要 "+performanceMinimum.rolling+" 期有效样本与可计算波动。";
  view.plot = drawMarketPlot(target,values.map(row=>[navCutoff(row.date),row.value]),{
    quietCursor:true,axisWidth:55,axisFormat:view.format,
    pointLabel:row=>navDate(row[0]),axisLabel:row=>navDate(row[0]).slice(5).replace("-","/"),
  });
  showRollingRiskPoint(view);
}

function showRollingRiskPoint(view) {
  plotPoint(view,by(view.prefix+"-readout"),view.format);
}

function renderPerformance() {
  renderExportAvailability();
  if (!by("performance-chart")) return;
  const accounts = performanceAccounts(scopedPortfolio());
  if(by("performance-accounts"))by("performance-accounts").hidden=true;
  updatePerformanceAccounts(accounts);
  const base = portfolio.base;
  const {requested:range,result,comparisons,bench:benchmark,drawdown} = analysisDataset(performanceView.range,Date.now());
  const {from,to} = range;
  const {rows} = result;
  const benchmarkMissing = Object.entries(comparisons).filter(([,series])=>!series).map(([key])=>performanceBenchmarks[key].label);
  const requested = rows.length<result.expected ? " · 有效估值 "+rows.length+" / "+result.expected+" 个时点" : "";
  const missing = result.missing?.length ? " · 缺少 "+result.missing.slice(0,5).join("、")+(result.missing.length>5?" 等报价或汇率":" 的报价或汇率") : "";
  const status = rows.length<2 ? historicalAvailability()+missing
    : rows[0].date+" – "+rows.at(-1).date+" · "+base+" · "+performanceProvenance(result)+requested
      +(benchmarkMissing.length ? " · 基准缺项："+benchmarkMissing.join("、") : "")+missing
      +(performanceLastMessage ? " · "+performanceLastMessage : "");
  by("performance-status").textContent = status;
  by("performance-data").hidden = rows.length<2;
  renderRiskAnalysis();
  by("performance-attribution").hidden = rows.length<2;
  Object.assign(performanceView,{rows,comparisons,result,drawdown,attribution:null,requested:{from,to}});
  if (rows.length<2) {
    performanceView.rows = [];
    performanceView.plot = null;
    return;
  }
  renderPerformanceLegend();
  drawPerformancePlot();
  performanceView.attribution = renderPerformanceAttribution(result,drawdown,benchmark,base);
  renderPerformanceAccounts(accounts,from,to,base);
}

function initPerformance() {
  if (!by("performance-chart")) return;
  by("performance-benchmark").innerHTML = Object.entries(performanceBenchmarks).map(([key,row])=>'<option value="'+key+'">'+esc(row.label)+'</option>').join("");
  by("performance-benchmark").value = performanceReference();
  by("risk-recorded").checked = Boolean(analysisPreferences.recordedOnly);
  by("risk-correlation-frequency").addEventListener("change",renderRiskCorrelation);
  const choices = (attribute,view,field,render)=>{
    const buttons = [...document.querySelectorAll("["+attribute+"]")];
    for (const button of buttons) button.setAttribute("aria-pressed",String(button.getAttribute(attribute)===view[field]));
    for (const button of buttons) button.addEventListener("click",()=>{
      const value = button.getAttribute(attribute);
      if (value===view[field]) return;
      view[field] = value;
      for (const option of buttons) option.setAttribute("aria-pressed",String(option===button));
      render();
    });
  };
  choices("data-performance-range",performanceView,"range",()=>{
    saveAnalysisPreference("performanceRange",performanceView.range);
    performanceView.selected = null;
    renderPerformance();
  });
  choices("data-performance-mode",performanceView,"mode",()=>{
    performanceView.selected = null;
    drawPerformancePlot();
  });
  choices("data-risk-range",riskView,"range",()=>{
    saveAnalysisPreference("riskRange",riskView.range);
    resetRollingSelections();
    renderRiskAnalysis();
    renderSimulationRisk();
  });
  by("risk-recorded").addEventListener("change",()=>{
    saveAnalysisPreference("recordedOnly",by("risk-recorded").checked);
    resetRollingSelections();
    renderRiskAnalysis();
  });
  for (const view of rollingRiskViews) {
    by(view.prefix+"-metric").addEventListener("change",()=>{
      view.selected = null;
      renderRollingRisk(view);
    });
    const chart = by(view.prefix+"-chart");
    bindPlot(chart,view,()=>showRollingRiskPoint(view));
    new ResizeObserver(()=>{
      if (view.plot && (chart.clientWidth!==view.plot.width || chart.clientHeight!==view.plot.height)) renderRollingRisk(view);
    }).observe(chart);
  }
  for (const id of ["performance-account","performance-benchmark"]) by(id).addEventListener("change",event=>{
    const value = event.target.value;
    if (id==="performance-account") saveAnalysisPreference("account",value==="all"?null:value.slice(8));
    else saveAnalysisPreference("benchmark",value);
    performanceView.selected = null;
    resetRollingSelections();
    renderPerformance();
  });
  by("performance-accounts").addEventListener("toggle",()=>{
    if (by("performance-accounts").open) renderPerformance();
  });
  by("performance-legend").addEventListener("change",event=>{
    const {value,checked} = event.target;
    if (checked) performanceView.visible.add(value);
    else performanceView.visible.delete(value);
    drawPerformancePlot();
  });
  by("risk-method").innerHTML = performanceRiskDefinitions.map(([label,meaning])=>
    '<div><dt>'+esc(label)+'</dt><dd>'+esc(meaning)+'</dd></div>').join("")
    +'<div><dt>样本与年化</dt><dd>账户和基准沿用历史表现。风险区间单独选择。每年按 252 期折算，样本不足时每项会标注所需期数。</dd></div>';
  const chart = by("performance-chart");
  bindPlot(chart,performanceView,showPerformancePoint);
  new ResizeObserver(()=>{
    if (performanceView.plot && (chart.clientWidth!==performanceView.plot.width || chart.clientHeight!==performanceView.plot.height)) drawPerformancePlot();
  }).observe(chart);
}
