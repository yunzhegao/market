"use strict";

const concentrationLimitsKey = "market-concentration-limits-v1";
const analysisRateKey = "market-risk-reference-rates-v1";
const analysisPreferencesKey = "market-portfolio-analysis-preferences-v1";
const analysisPreferences = localRead(analysisPreferencesKey,{});
function saveAnalysisPreference(key,value) {
  analysisPreferences[key] = value;
  localWrite(analysisPreferencesKey,{...localRead(analysisPreferencesKey,{}),[key]:value});
}
const analysisRates = localRead(analysisRateKey,{});
const concentrationFields = {
  largest:{label:"最大个股敞口",defaultLimit:7},
  topThree:{label:"前三大个股敞口",defaultLimit:20},
  largestIndustry:{label:"最高单一行业敞口",defaultLimit:25},
};
function readConcentrationLimits() {
  const saved = localRead(concentrationLimitsKey,{});
  return {...saved,largestIndustry:saved.largestIndustry ?? saved.financial};
}
const analysisLimits = Object.fromEntries(Object.entries(concentrationFields).map(([key,{defaultLimit}])=>{
  const stored = readConcentrationLimits()[key];
  return [key,fnum(stored) && stored>=0 && stored<=100 ? stored : defaultLimit];
}));
let usdRiskReference = [];
let usdRiskReferenceRequest = null;

function analysisRateReference(base,date) {
  if (base!=="USD" || !date) return null;
  const row = usdRiskReference.findLast(([at])=>at<date);
  return row && performanceDaysBetween(row[0],date)<=10 ? row : null;
}

function analysisAnnualRate(base,date) {
  const value = analysisRates[base];
  if (fnum(value) && value>-100 && value<=100) return value/100;
  const reference = analysisRateReference(base,date);
  return reference ? reference[1]/100 : null;
}

function refreshRiskReference() {
  if (!hasApi || portfolio.base!=="USD" || usdRiskReferenceRequest) return;
  usdRiskReferenceRequest = requestMarket("risk-reference-rate",{},8000).then(({rates})=>{
    usdRiskReference = (Array.isArray(rates?.rows) ? rates.rows : [])
      .filter(row=>Array.isArray(row) && validNavDate(row[0]) && fnum(row[1]) && row[1]>-100 && row[1]<=100)
      .sort((a,b)=>a[0].localeCompare(b[0]));
    renderRiskAnalysis();
  }).catch(()=>{ usdRiskReferenceRequest = null; });
}

function concentrationSnapshot(report,sectors) {
  const valued = report.values.some(row=>row.quantity>0 && !fnum(row.marketValue));
  const top = report.underlying.filter(row=>row.total>0).slice(0,3);
  const industry = sectors.entries.filter(([key])=>Object.hasOwn(equitySectorNames,key))
    .map(([key,[direct,indirect]])=>({key,total:direct+indirect})).sort((a,b)=>b.total-a.total)[0];
  const unknown = sectors.entries.find(([key])=>key==="unknown")?.[1] ?? [];
  const hasUnknownStocks = valued || (fnum(report.coverage) && report.coverage<99.95);
  const hasUnknownSectors = valued || unknown.some(value=>value>0);
  return {
    largest:{value:navWeight(top[0]?.total ?? 0,report.nav),names:top.slice(0,1).map(row=>row.symbol),partial:hasUnknownStocks},
    topThree:{value:navWeight(sum(top,"total"),report.nav),names:top.map(row=>row.symbol),partial:hasUnknownStocks},
    largestIndustry:{value:!industry && hasUnknownSectors ? null : navWeight(industry?.total??0,report.nav),
      names:industry ? [equitySectorNames[industry.key]] : [],partial:hasUnknownSectors},
  };
}

function concentrationStatus(item,limit) {
  if (!fnum(item?.value)) return item?.partial ? "敞口待核对" : "缺少估值";
  if (item.value>limit) return "已超上限";
  return item.partial ? "已知值未超 · 有缺项" : "未超上限";
}

function renderConcentration(snapshot) {
  if (!snapshot || !by("concentration-largest")) return;
  for (const [key] of Object.entries(concentrationFields)) {
    const row = snapshot[key], status = concentrationStatus(row,analysisLimits[key]);
    by("concentration-"+key).textContent = ratio(row.value);
    by("concentration-"+key+"-status").textContent = [row.names.join("、"),status].filter(Boolean).join(" · ");
    by("concentration-"+key+"-status").classList.toggle("down",status==="已超上限");
  }
}

let simulationAnalysis = null;
let simulationRequestTimer;
const simulationRiskFields = [
  ["volatility","年化波动率",true],["maximum","模拟最大回撤",true],
  ["beta","Beta",false],["correlation","与基准相关性",false],
];

const analysisDrawdownLimit = () => {
  const value = analysisPreferences.drawdownLimit;
  return fnum(value) && value>=0 && value<=100 ? value/100 : .15;
};

function renderRiskOverview(data) {
  const {result,bench,risk,drawdown,scenario} = data;
  const last = result.rows.at(-1), budget = drawdownBudget(drawdown?.current,analysisDrawdownLimit());
  const excess = bench && last ? last.value-bench.at(-1).value : null;
  const metrics = [
    ["模拟区间收益",last?performanceSigned(last.value-1):"—"],
    ["基准超额收益",performancePp(excess)],
    ["模拟最大回撤",performancePercent(drawdown?.decline)],
    ["模拟期末回撤",performancePercent(drawdown?.current)],
    ["年化波动率",performancePercent(risk?.volatility)],
    ["距模拟参考上限",budget?performancePp(budget.remaining):"—"],
  ];
  by("risk-overview").innerHTML = metrics.map(([label,value])=>'<div><dt>'+esc(label)+'</dt><dd>'+value+'</dd></div>').join("");
  by("risk-overview-period").textContent = last ? result.rows[0].date+" – "+last.date+" · "+(scenario?"模拟换仓":performanceProvenance(result)) : "暂无可用历史区间";
  by("drawdown-distance").textContent = !budget ? "以所选风险区间内的收益高点为基准。"
    : budget.remaining<=0 ? "模拟回撤已触及或超过参考上限。" : "从当前估算净值再下跌约 "+performancePercent(budget.furtherLoss)+" 即触及模拟参考上限。";
  const bar = by("drawdown-progress"), limit = analysisDrawdownLimit();
  bar.hidden = !budget || limit===0;
  if (!bar.hidden) bar.value = Math.min(100,-drawdown.current/limit*100);
  renderJointStress();
}

function cryptoStressTargets(report) {
  const targets = new Map();
  for (const row of report?.values ?? []) {
    if (!(row.quantity>0)) continue;
    if (row.kind==="stable") targets.set("coin/"+row.symbol,coinCode(row.symbol)+" 脱锚");
    if (privateCoin(row) && row.platform) targets.set("platform/"+row.platform,row.platform+" · 平台或托管损失");
  }
  return targets;
}

function cryptoTargetLoss(report,target,drop,assumptions={}) {
  if (!(report?.nav>0) || !target) return null;
  let extraLoss = 0, missing = false;
  const [type] = target.split("/");
  const key = target.slice(type.length+1);
  for (const row of report.values) {
    if (!(row.quantity>0)) continue;
    const selected = type==="coin" ? row.kind==="stable" && row.symbol===key : privateCoin(row) && row.platform===key;
    if (!selected) continue;
    if (!fnum(row.marketValue)) {missing=true;continue;}
    const asset = 1+(assumptions[row.bucket] ?? 0)/100;
    const fx = row.currency===portfolio.base ? 1 : 1+(assumptions.fx ?? 0)/100;
    extraLoss -= row.marketValue*asset*fx*drop/100;
  }
  return missing ? null : extraLoss;
}

function renderCryptoStress(before=simulationAnalysis?.before,after=simulationAnalysis?.comparisonAfter) {
  const section = by("crypto-allocation-stress");
  if (!section || !before) return;
  const report = (portfolioSimulationPage || simulationRequested) && after ? after : before;
  const limit = analysisDrawdownLimit()*100;
  const weight = +by("crypto-stress-weight").value, drop = +by("crypto-stress-drop").value;
  by("crypto-stress-weight-label").textContent = fmt(weight,1)+"%";
  by("crypto-stress-drop-label").textContent = "−"+fmt(drop,0)+"%";
  const nav = report.validCount===report.values.length ? report.nav : null;
  const values = cryptoAllocationStress(nav,weight,drop,limit);
  const amount = value => fnum(value) ? fmt(value)+" "+portfolio.base : "—";
  by("crypto-stress-summary").innerHTML = [
    ["配置金额",amount(values.allocation)],["假设损失",amount(values.loss)],
    ["组合跌幅",pctText(values.impact)],["占 "+fmt(limit,0)+"% 模拟参考上限",fnum(values.budget)?fmt(values.budget,1)+"%":"—"]
  ].map(([label,value])=>'<div><dt>'+esc(label)+'</dt><dd>'+esc(value)+'</dd></div>').join("");

  const select = by("crypto-stress-target"), selected = select.value;
  const choices = new Map([...cryptoStressTargets(before),...cryptoStressTargets(after)]);
  const markup = '<option value="">请选择稳定币或平台</option>'+[...choices].map(([key,label])=>
    '<option value="'+esc(key)+'">'+esc(label)+'</option>').join("");
  if (select.dataset.choices!==markup) {
    select.innerHTML = markup;
    select.dataset.choices = markup;
    select.value = choices.has(selected) ? selected : "";
  }
  const input = by("crypto-stress-target-drop");
  const target = select.value, targetDrop = Number(input.value);
  const assumptions = jointStressScenario(selectedStressScenarios().map(i=>portfolio.scenarios[i]).filter(Boolean));
  const shocksOn = selectedStressScenarios().some(i=>portfolio.scenarios[i]);
  const formatted = (result,label)=>{
    if (!result) return "";
    const isolated = cryptoTargetLoss(result,target,targetDrop);
    const extra = cryptoTargetLoss(result,target,targetDrop,assumptions);
    const total = result.validCount===result.values.length && fnum(extra) ? stressResult(result,assumptions,portfolio.base)+extra : null;
    const lines = [label+"单独冲击 "+amount(isolated)];
    if (shocksOn) lines.push("含已勾选市场冲击 "+amount(total)+(fnum(total)?"（"+pctText(total/result.nav*100)+"）":""));
    else if (fnum(isolated)) lines.push("占组合 "+pctText(isolated/result.nav*100));
    return lines.join(" · ");
  };
  by("crypto-stress-target-result").textContent = !choices.size ? "有本机稳定币或已填平台的现货持仓后可计算。"
    : !target ? "选择要测试的稳定币或托管平台，可与下方勾选的市场情景叠加。"
    : input.value!=="" && targetDrop>=0 && targetDrop<=100 ? [formatted(before,"操作前"),formatted(after,"操作后")].filter(Boolean).join("　")
    : "损失比例请输入 0% 至 100%。";
}

function jointStressDataset(series) {
  const selected = selectedStressScenarios().filter(index=>Number.isInteger(index) && portfolio.scenarios[index]);
  if (!simulationAnalysis || !selected.length) return null;
  const {before,after} = simulationAnalysis;
  const scenarios = [...new Set(selected)].map(index=>portfolio.scenarios[index]);
  const assumptions = jointStressScenario(scenarios);
  const evaluate = report=>{
    if (!(report?.nav>0) || report.values.some(row=>row.quantity>0 && !fnum(row.marketValue))) return null;
    const impact = stressResult(report,assumptions,portfolio.base);
    return {impact,return:impact/report.nav,shockedNav:report.nav+impact};
  };
  const compared = simulationAnalysis.comparisonAfter ?? after;
  const initial = evaluate(before), simulated = evaluate(compared);
  return {scenarios:scenarios.map(row=>row.name),assumptions,before:initial,after:simulated,
    drawdown:stressScenarioDrawdowns({before:initial?.impact,after:simulated?.impact},before,compared,series)};
}

function selectedStressScenarios() {
  return Array.isArray(analysisPreferences.jointScenarios) ? analysisPreferences.jointScenarios : [];
}

function renderJointStress() {
  const container = by("joint-stress-choices");
  if (!container) return;
  const selected = selectedStressScenarios();
  if (by("joint-stress-count")) by("joint-stress-count").textContent = "已选择 " + new Set(selected.filter(i=>portfolio.scenarios[i])).size + " 项情景";
  const markup = portfolio.scenarios.map(({name},index)=>'<label class="quote-switch"><input type="checkbox" value="'+index+'"'
    +(selected.includes(index)?' checked':'')+'>'+esc(name)+'</label>').join("");
  if (container.innerHTML!==markup) container.innerHTML = markup;
  const result = jointStressDataset(realRiskView.result);
  const format = (label,side)=>side ? label+" "+plus(side.impact)+" "+portfolio.base+"（"+pctText(side.return*100)+"），冲击后市值 "+fmt(side.shockedNav) : "";
  const notes = result ? [format("操作前",result.before),format("操作后",result.after)].filter(Boolean) : [];
  if (fnum(result?.drawdown.before)) notes.push("当前持仓情景累计回撤 "+performancePercent(result.drawdown.before));
  if (!simulationAnalysis?.noTrades && fnum(result?.drawdown.after)) notes.push("模拟组合情景累计回撤 "+performancePercent(result.drawdown.after));
  renderCryptoStress();
  if (by("simulation-stress-chart")) renderSimulationStress(result);
  by("joint-stress-result").textContent = notes.length ? notes.join(" · ") + "。每个风险因子只应用一次。"
    : result ? "持仓估值不全，无法计算联合冲击。" : "每类资产和汇率各取最不利冲击。同一持仓的价格与汇率冲击按乘积合并。";
}

function updateSimulationAnalysis(before,after,beforeConcentration,afterConcentration,stress,errors,funding) {
  simulationAnalysis = {before,after,beforeConcentration,afterConcentration,stress,errors,funding};
  if (by("simulation-risk")) by("simulation-risk").hidden = !after;
  if (by("view-simulated-risk")) by("view-simulated-risk").hidden = !after || demo;
  if (by("risk-simulation-banner")) {
    by("risk-simulation-banner").hidden = !simulationRequested;
    by("risk-simulation-status").textContent = after ? "模拟持仓视图 · 历史表现按换仓后的参考权重回测。"
      : "没有可用的模拟持仓，当前展示实际持仓。";
  }
  renderConcentration(simulationRequested && after ? afterConcentration : beforeConcentration);
}

function simulationRiskDataset() {
  if (!simulationAnalysis?.after) return null;
  const {before,after} = simulationAnalysis;
  const {from,to} = navRangeDates(riskView.range,Date.now());
  const benchmark = performanceBenchmarks[performanceReference()];
  return demo ? {missing:[]} : performanceCompareTrades(before,after,from,to,portfolio.base,performancePrices,benchmark.mix);
}

function renderSimulationRisk() {
  if (!by("simulation-risk")?.open) return;
  const result = simulationRiskDataset();
  if (!result) return;
  const benchmark = performanceBenchmarks[performanceReference()];
  const show = value=>fnum(value) ? fmt(value) : "—";
  const observations = result.before?.observations ?? 0;
  const minimum = performanceMinimum;
  const sampleNote = observations<minimum.volatility ? " · 波动率至少需 "+minimum.volatility+" 期，Beta、相关性和风险贡献至少需 "+minimum.ratios+" 期"
    : observations<minimum.ratios ? " · Beta、相关性和风险贡献至少需 "+minimum.ratios+" 期" : "";
  by("simulation-risk-status").textContent = result.before
    ? result.from+" – "+result.to+" · "+result.before.observations+" 期 · "+(result.benchmarkAvailable?benchmark.label:"所选基准缺少报价")
      +sampleNote+(result.missing.length?" · 缺少 "+result.missing.slice(0,5).join("、"):"")
    : demo ? "演示持仓未载入历史行情。" : result.unpriced ? "换仓前后都需要可用市值，才能确定固定权重。"
      : performanceLoading ? "正在获取模拟所需的历史行情。"
      : "暂无共同的连续历史样本。"+(result.missing.length?" 缺少 "+result.missing.slice(0,5).join("、")+"。":"");
  table("simulation-risk-table",["指标","操作前","操作后","变化"],simulationRiskFields.map(([key,label,pct])=>{
    const left = result.before?.[key], right = result.after?.[key];
    const format = pct ? performancePercent : show;
    const delta = fnum(left) && fnum(right) ? (pct ? performancePp(right-left) : plus(right-left)) : "—";
    return [td(esc(label)),td(format(left)),td(format(right)),td(delta)];
  }));
  const left = new Map(result.before?.assets.map(item=>[item.key,item]));
  const right = new Map(result.after?.assets.map(item=>[item.key,item]));
  const keys = [...new Set([...left.keys(),...right.keys()])].sort((a,b)=>
    Math.max(Math.abs(right.get(b)?.risk??0),Math.abs(left.get(b)?.risk??0))-
    Math.max(Math.abs(right.get(a)?.risk??0),Math.abs(left.get(a)?.risk??0)));
  const validBefore = result.before?.assets.some(row=>fnum(row.risk));
  const validAfter = result.after?.assets.some(row=>fnum(row.risk));
  by("simulation-risk-assets").hidden = !validBefore && !validAfter;
  table("simulation-risk-contribution",["持仓","操作前占比","操作后占比","变化"],keys.map(key=>{
    const a = left.get(key), b = right.get(key);
    const first = validBefore ? a?.risk ?? 0 : null, second = validAfter ? b?.risk ?? 0 : null;
    return [td(esc((b??a).label)),td(performancePercent(first)),td(performancePercent(second)),
      td(fnum(first) && fnum(second) ? performancePp(second-first) : "—")];
  }));
  return result;
}

function requestSimulationHistory() {
  clearTimeout(simulationRequestTimer);
  if (simulationAnalysis?.after && by("simulation-risk")?.open) {
    simulationRequestTimer = setTimeout(()=>refreshPerformance(),400);
  }
}

function exportRiskMetrics(risk,positions,correlationMatrix) {
  if (!risk) return null;
  const {assets,...metrics} = risk;
  return {...metrics,assets:(positions ?? assets).map(({key,label,weight,risk:contribution,currentWeight})=>({key,label,weight,contribution,currentWeight})),
    ...(correlationMatrix ? {correlationMatrix} : {})};
}

function exportReturnRows(series,detailed=false) {
  return series?.map(row=>({
    date:row.date,cumulativeReturn:row.value-1,periodReturn:row.change??null,estimated:row.estimated??null,
    ...(detailed&&row.parts ? {contributions:row.parts.filter(part=>attributionAsset(part.row)).map(part=>({
      key:part.key,weight:part.weight,price:part.price,fx:part.fx,return:part.move,
    }))} : {}),
  })) ?? null;
}

function exportAttributedHoldings(report) {
  return report?.values.map(row=>attributionAsset(row) ? row : {...row,priceImpact:null,fxImpact:null,totalImpact:null}) ?? [];
}

function exportPerformanceWindow(range,data,detailed=false) {
  const {result,comparisons,bench,drawdown,requested} = data;
  const {rows} = result;
  const sectors = createSectorLookup(portfolio,demo);
  const attribution = rows.length>1 ? {
    total:performanceAttribution(rows,0,rows.length-1,sectors),
    loss:drawdown?.decline<0 ? performanceAttribution(rows,drawdown.start,drawdown.trough,sectors) : null,
  } : null;
  return {range,requested,recordedOnly:data.recordedOnly,points:exportReturnRows(rows,detailed),drawdown,missing:result.missing??[],
    simulatedPeriods:result.simulated??null,attribution,selectedBenchmark:performanceBenchmarks[performanceReference()].label,
    benchmarks:Object.fromEntries(Object.entries(comparisons).map(([key,series])=>{
      const {label,mix} = performanceBenchmarks[key];
      return [key,{label,mix,points:exportReturnRows(series)}];
    })),
    excess:bench?.map((point,i)=>({date:point.date,returnDifference:rows[i].value-point.value})) ?? [],
  };
}

function makeAnalysisFile(mode) { return exportAnalysis(mode,makePortfolioFile); }

function exportAnalysis(mode,emit=downloadPortfolioFile) {
  const now = Date.now(), base = portfolio.base, full = mode==="full";
  const account = performanceScope();
  const risk = analysisDataset(riskView.range,now,{recordedOnly:Boolean(analysisPreferences.recordedOnly)});
  const rate = analysisAnnualRate(base,risk.result.rows.at(-1)?.date);
  const riskMetrics = performanceRisk(risk.result.rows,risk.bench,risk.drawdown,rate);
  const riskAssets = currentRiskAssets(risk);
  const correlationMatrix = riskHoldingCorrelation(riskAssets,risk.requested);
  const {values:weeklyMatrix,...weeklySample} = riskHoldingCorrelation(riskAssets,risk.requested,true);
  const {before,after,beforeConcentration,afterConcentration,stress,errors,funding} = simulationAnalysis ?? {};
  const comparison = simulationRiskDataset();
  const sectors = before ? sectorExposure(before,portfolio,demo) : null;
  const afterSectors = after ? sectorExposure(after,portfolio,demo) : null;
  const describeExposures = report=>report?.underlying.map(({funds,...row})=>({...row,funds:Object.fromEntries(funds)}));
  const describeSectors = snapshot=>snapshot?.entries.map(([key,[direct,through]])=>({sector:sectorNames[key],direct,through})) ?? [];
  const journal = !demo ? scopedJournal() : emptyJournal();
  const realSeries = reconciledRiskSeries(journal,base);
  const exportNav = range=>{
    const {requested,expected,points,investment} = navFlowWindow(journal,realSeries,base,range,now);
    return {range,requested,expected,points,investment};
  };
  const performance = exportPerformanceWindow(performanceView.range,analysisDataset(performanceView.range,now));
  const riskAttribution = exportPerformanceWindow(riskView.range,risk);
  const rollingMetrics = ["volatility","maximum","beta","correlation"];
  const historical = full ? Object.fromEntries([...Object.keys(navRangeMonths),"mtd","ytd"].map(range=>{
    const data = analysisDataset(range,now);
    const metrics = performanceRisk(data.result.rows,data.bench,data.drawdown,rate);
    const correlation = range===riskView.range ? correlationMatrix : riskHoldingCorrelation(riskAssets,data.requested);
    return [range,{nav:exportNav(range),performance:exportPerformanceWindow(range,data,true),
      risk:{metrics:exportRiskMetrics(metrics,riskContributionAssets(metrics,riskAssets),correlation),
        ...(!metrics ? {correlationMatrix:correlation} : {}),drawdown:data.drawdown,
        rolling:Object.fromEntries(rollingMetrics.map(key=>[key,performanceRolling(data.result.rows,data.bench,key)]))}}];
  })) : null;
  const span = navRangeDates("year",now);
  const allNavDates = navDays(scopedPortfolio().navHistory,now,"year");
  const relevantSymbols = new Set(full ? performanceSymbols(scopedPortfolio(),span.from,span.to) : []);
  const loading=performanceLoading||navBusy;
  const title=full ? (loading?"组合分析已有历史":"组合分析完整历史") : "组合分析";
  return emit(title,portfolio.name,{
    schema:2,mode,base,account:scopeSelected.length===1?scopeSelected[0]:account,accounts:scopeSelected.length?scopeSelected:scopeNames,accountScope:scopeLabel(),drawdownSettings:{...drawPolicy},demo,simulatedView:risk.scenario,loading,valuation:valuationMeta(),
    units:{money:base,return:"小数（0.01 等于 1%）",concentration:"百分数（1 等于 1%）"},
    holdings:exportAttributedHoldings(before),
    cryptoExposure:before ? (() => {
      const {entries,...totals} = cryptoExposure(before.values,before.nav);
      return {...totals,entries:entries.map(({symbol,form,risk,marketValue})=>({symbol,form,risk,marketValue}))};
    })() : null,
    journalStatus:{coverage:journal.coverage,entries:journal.entries.length,pending:journal.entries.filter(row=>row.pending).length,
      ...(full && journal.brokerHistory ? {brokerHistory:{currency:"USD",periods:journal.brokerHistory.periods,
        ...(journal.brokerHistory.valuationChecks ? {valuationChecks:journal.brokerHistory.valuationChecks} : {})}} : {})},
    actualRisk:!demo ? (() => {
      const series = realSeries;
      const assumptions = realRiskAssumptions(series.to);
      if((series.latest?.source==="live" || !fnum(assumptions.exposure)) && fnum(series.exposureHint))assumptions.exposure=series.exposureHint;
      return {series, assumptions, budget:realRiskBudget(series,assumptions.limit,assumptions.shock,assumptions.exposure)};
    })() : null,
    nav:exportNav(navView.range),performance,
    risk:{range:riskView.range,requested:risk.requested,recordedOnly:risk.recordedOnly,annualRiskFreeRate:rate,
      minimumSamples:performanceMinimum,points:exportReturnRows(risk.result.rows,full),benchmarkPoints:exportReturnRows(risk.bench),
      missing:risk.result.missing ?? [],drawdown:risk.drawdown,
      metrics:exportRiskMetrics(riskMetrics,riskContributionAssets(riskMetrics,riskAssets),correlationMatrix),
      ...(!riskMetrics ? {correlationMatrix} : {}),
      attribution:riskAttribution.attribution,benchmarks:riskAttribution.benchmarks,
      weeklyCorrelation:{...weeklySample,matrix:weeklyMatrix},
      drawdownBudget:{limit:analysisDrawdownLimit(),...drawdownBudget(risk.drawdown?.current,analysisDrawdownLimit())},
      rolling:Object.fromEntries(rollingMetrics.map(key=>[key,performanceRolling(risk.result.rows,risk.bench,key)]))},
    ...(full?{history:{windows:historical,loading:performanceLoading||navBusy,missingSymbols:[...relevantSymbols].filter(symbol=>!performancePrices.has(symbol)),
      start:span.from,end:span.to,reference:scopedPortfolio().navHistory?.reference??null,snapshots:scopedPortfolio().navHistory?.snapshots??[],
      dailyHoldings:allNavDates,
      currentPositions:scopedPortfolio().positions,simulatedPositions:after ? exportAttributedHoldings(after) : null,
      effectiveEtfWeights:effectiveEtfWeights(portfolio.weights,demo?{}:etfDisclosures),
      prices:Object.fromEntries([...performancePrices].filter(([symbol])=>relevantSymbols.has(symbol)).map(([symbol,quote])=>{
        const rows = [...quote.byDate].filter(([date])=>date>=span.from && date<=span.to).map(([date,reading])=>({date,...reading}));
        return [symbol,{currency:quote.currency,kind:/^USD[A-Z]{3}=X$/.test(symbol)?"fx":"security",rows}];
      })),
    }}:{}),
    exposure:{stock:describeExposures(before)??[],sector:describeSectors(sectors),coveragePercent:before?.coverage??null,
      sectorSources:[...new Set([...(sectors?.sources??[]),...(afterSectors?.sources??[])])].map(symbol=>{
        const {source,url,date} = etfSectors[symbol];
        return {symbol,source,url,date};
      })},
    concentration:{limits:{...analysisLimits},before:beforeConcentration??null,after:afterConcentration??null},
    simulation:{orders,exchanges,targets:targetPlan(),funding:funding??null,errors:errors??[],holdingsAfter:after ? exportAttributedHoldings(after) : null,stockExposureAfter:describeExposures(after)??null,
      sectorExposureAfter:describeSectors(afterSectors),
      stress:(stress??[]).map(row=>({...row,drawdown:stressScenarioDrawdowns(row,before,simulationAnalysis.comparisonAfter ?? after,realSeries)})),
      jointStress:jointStressDataset(realSeries),historicalRisk:comparison ? {...comparison,before:exportRiskMetrics(comparison.before),after:exportRiskMetrics(comparison.after)} : null},
    methods:{basis:{actualRisk:"持仓按最新行情估值，剔除外部出入金",risk:"持仓历史模拟，按所选期间高点",stress:"按最新估值计算情景回撤"},nav:"points 是含出入金的账户市值，历史使用已录入数据及每日估值，当日随最新行情更新。investment 按流水约定剔除外部出入金，回撤沿用起点以来的高点。出金按正数列示，净入金等于入金减出金。",performance:"上一估值时点持仓权重衔接的复权收益估算，每周二至周六取样。",
      benchmarks:"采用相同日期和计价币种，混合基准每期再平衡。",simulation:"参考当前市值权重，每期恢复目标权重，前后使用共同连续样本。",
      riskFree:"同币种年化常数按实际日数折算。USD 可采用区间截止前最近的美国 3 个月期国债收益率，手动设置优先。",risk:performanceRiskDefinitions},
  });
}

function syncAnalysisRanges() {
  for (const [key,view,attribute] of [["navRange",navView,"data-nav-range"],
    ["performanceRange",performanceView,"data-performance-range"],["riskRange",riskView,"data-risk-range"]]) {
    const range = analysisPreferences[key];
    if ((key==="navRange" && range==="ledger") || Object.hasOwn(navRangeMonths,range) || ["mtd","ytd"].includes(range)) view.range = range;
    for (const button of document.querySelectorAll("["+attribute+"]")) button.setAttribute("aria-pressed",String(button.getAttribute(attribute)===view.range));
  }
}

// A single UTF-8 JSON entry in a standard ZIP. The browser gzip stream already
// contains the raw DEFLATE payload and its CRC32. Reject unexpected headers.
async function compressReport(filename,json) {
  const stream=json.stream().pipeThrough(new CompressionStream("gzip"));
  const gzip=new Uint8Array(await new Response(stream).arrayBuffer());
  if (gzip.length<18 || gzip[0]!==31 || gzip[1]!==139 || gzip[2]!==8 || gzip[3]!==0 || json.size>=0xffffffff)
    throw new Error("浏览器压缩格式不兼容");
  const name=new TextEncoder().encode(filename);
  const raw=gzip.subarray(10,gzip.length-8);
  const trailer=new DataView(gzip.buffer,gzip.length-8);
  if (trailer.getUint32(4,true)!==json.size || name.length>65535 || raw.length+name.length+30>=0xffffffff)
    throw new Error("文件过大或压缩不完整");
  const stamp=new Date();
  const common=new DataView(new ArrayBuffer(26));
  common.setUint16(0,20,true);
  common.setUint16(2,0x800,true);
  common.setUint16(4,8,true);
  common.setUint16(6,(stamp.getHours()<<11)|(stamp.getMinutes()<<5)|(stamp.getSeconds()>>1),true);
  common.setUint16(8,((stamp.getFullYear()-1980)<<9)|((stamp.getMonth()+1)<<5)|stamp.getDate(),true);
  common.setUint32(10,trailer.getUint32(0,true),true);
  common.setUint32(14,raw.length,true);
  common.setUint32(18,json.size,true);
  common.setUint16(22,name.length,true);
  const end=new DataView(new ArrayBuffer(22));
  end.setUint32(0,0x06054b50,true);
  end.setUint16(8,1,true);
  end.setUint16(10,1,true);
  end.setUint32(12,46+name.length,true);
  end.setUint32(16,30+name.length+raw.length,true);
  return new Blob([new Uint8Array([80,75,3,4]),common,name,raw,
    new Uint8Array([80,75,1,2,20,0]),common,new Uint8Array(14),name,end],{type:"application/zip"});
}

const analysisExportModes=["current","full","zip","backup"];
let activeReport=null;
function renderExportAvailability() {
  const status=by("export-history-status");
  if (!status) return;
  const pending=performanceLoading || navBusy;
  for (const mode of analysisExportModes) {
    const button=by("export-analysis-"+mode);
    if (button) button.disabled=Boolean(activeReport);
  }
  by("export-analysis-full").textContent=pending?"已有历史 JSON":"完整历史 JSON";
  by("export-analysis-zip").textContent=pending?"已有历史 ZIP":"完整历史 ZIP";
  status.textContent=pending ?
    "正在补充行情或估值。现在导出会标记为加载中，稍后可再导出。组合备份不受影响。" :
    "文件在本机生成。分析中缺少的行情会单独标记。";
}

async function saveAnalysisReport(mode) {
  if (activeReport) return;
  const host=by("export-result");
  const token=activeReport={};
  const loading=performanceLoading || navBusy;
  clearDownload(host);
  host.textContent="正在生成文件…";
  renderExportAvailability();
  try {
    const backup=mode==="backup";
    const report=backup ? makeBackupFile() : makeAnalysisFile(mode==="zip"?"full":mode);
    const json=compactJsonBlob(report.data);
    let filename=report.filename, file=json;
    let note=loading && !backup ? "生成时仍在补充行情，文件仅含当时可用的数据。" : "";
    if (mode==="zip") {
      host.textContent="正在压缩 "+exportSize(json.size)+" 的分析文件…";
      try {
        file=await compressReport(filename,json);
        filename=filename.replace(/\.json$/i,".zip");
        note+="解压后为 "+exportSize(json.size)+" 的 JSON。";
      } catch {
        note+="当前浏览器未能压缩，已改用紧凑 JSON。";
      }
    }
    if (activeReport===token) offerDownload(host,filename,file,note);
  } catch (error) {
    if (activeReport===token) host.textContent="导出失败 · "+error.message+
      (mode==="backup"?"。请保留本机数据。":"。可先单独导出组合备份，保留本机流水。");
  } finally {
    if (activeReport===token) {activeReport=null;renderExportAvailability();}
  }
}

function initPortfolioAnalysis() {
  for (const id of ["crypto-stress-weight","crypto-stress-drop","crypto-stress-target","crypto-stress-target-drop"]) {
    by(id)?.addEventListener("input",()=>renderCryptoStress());
  }
  syncAnalysisRanges();
  const dialog = by("analysis-export-dialog");
  by("export-analysis")?.addEventListener("click",()=>{
    clearDownload(by("export-result"));
    renderExportAvailability();
    dialog.showModal();
  });
  dialog?.addEventListener("close",()=>{
    activeReport=null;
    clearDownload(by("export-result"));
  });
  for (const mode of analysisExportModes) by("export-analysis-"+mode)?.addEventListener("click",()=>saveAnalysisReport(mode));
  for (const [key,{defaultLimit}] of Object.entries(concentrationFields)) {
    const input = by("concentration-"+key+"-limit");
    if (!input) continue;
    input.value = analysisLimits[key];
    input.addEventListener("change",()=>{
      const value = numberFromInput(input.value) ?? defaultLimit;
      analysisLimits[key] = Math.min(100,Math.max(0,value));
      input.value = analysisLimits[key];
      localWrite(concentrationLimitsKey,analysisLimits);
      draw();
    });
  }
  by("simulation-risk")?.addEventListener("toggle",()=>{
    if (!by("simulation-risk").open) return;
    renderSimulationRisk();
    requestSimulationHistory();
  });
  by("risk-free-rate")?.addEventListener("change",event=>{
    const input = event.target;
    const value = numberFromInput(input.value);
    if (fnum(value) && value>-100 && value<=100) analysisRates[portfolio.base] = value;
    else delete analysisRates[portfolio.base];
    input.value = analysisRates[portfolio.base] ?? "";
    localWrite(analysisRateKey,analysisRates);
    renderRiskAnalysis();
  });
  const limit = by("drawdown-limit");
  if (limit) {
    limit.value = +(analysisDrawdownLimit()*100).toFixed(2);
    limit.addEventListener("change",()=>{
      const value = numberFromInput(limit.value);
      saveAnalysisPreference("drawdownLimit",fnum(value)?Math.max(0,Math.min(100,value)):15);
      limit.value = +(analysisDrawdownLimit()*100).toFixed(2);
      if (riskView.report) renderRiskOverview(riskView.report);
    });
  }
  by("joint-stress-choices")?.addEventListener("change",()=>{
    saveAnalysisPreference("jointScenarios",[...by("joint-stress-choices").querySelectorAll("input:checked")].map(input=>Number(input.value)));
    renderJointStress();
  });
}
