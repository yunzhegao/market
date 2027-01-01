"use strict";

let allocationDimension = "positions";

function simulationAllocation(report, sectors, dimension) {
  if (!report || !(report.nav > 0) || report.validCount !== report.values.length) return null;
  if (dimension === "sectors") {
    return new Map(sectors.entries.map(([key,[direct,through]]) => [sectorNames[key],direct+through]));
  }
  const weights = new Map();
  for (const row of report.values) {
    let label = row.kind === "cash" ? row.currency + " 现金" : row.symbol + " · " + row.currency;
    if (dimension === "regions") {
      const quote = portfolioQuote(row);
      const country = row.symbol.includes(".") || row.currency === "USD" || quote ? listingCountry(row.symbol,quote) : null;
      label = cashClass(row) ? "现金及现金替代" : privateCoin(row) ? "加密资产"
        : country ? countryName(country) : "上市地待核对";
    }
    weights.set(label,(weights.get(label) ?? 0) + row.marketValue);
  }
  return weights;
}

const allocationColors = ["#0878d5","#38a79a","#8271cb","#d48b33","#94a6bd"];

function allocationDoughnut(label, weights, report, names) {
  if (!weights) return '<div><h3>'+label+'</h3><p class="work-note">待完整估值</p></div>';
  let position = 0;
  const slices = names.flatMap((name,index) => {
    const weight = weights.get(name) ?? 0;
    if (!(weight>0) || position>=100) return [];
    const start = position;
    position = Math.min(100,start+weight/report.nav*100);
    return [allocationColors[index]+" "+start+"% "+position+"%"];
  });
  const fill = position>0 ? "conic-gradient("+[...slices,"var(--subtle) "+position+"% 100%"].join(",")+")" : "var(--subtle)";
  return '<div><h3>'+label+'</h3><div class="allocation-doughnut" aria-hidden="true" style="--allocation-fill:'+fill+'"></div></div>';
}

function renderSimulationAllocation(before, after, sectors, afterSectors) {
  const left = simulationAllocation(before,sectors,allocationDimension);
  const right = simulationAllocation(after,afterSectors,allocationDimension);
  const labels = [...new Set([...(left?.keys() ?? []), ...(right?.keys() ?? [])])];
  const change = labels.map(name => {
    const a = left ? navWeight(left.get(name) ?? 0,before.nav) : null;
    const b = right ? navWeight(right.get(name) ?? 0,after.nav) : null;
    return {name,a,b,delta:fnum(a) && fnum(b) ? b-a : null};
  }).sort((a,b) => Math.max(b.a ?? 0,b.b ?? 0) - Math.max(a.a ?? 0,a.b ?? 0));
  const visible = change.slice(0,4);
  if (change.length>4) {
    const remainder = change.slice(4);
    visible.push({name:null,a:left ? sum(remainder,"a") : null,b:right ? sum(remainder,"b") : null});
  }
  const grouped = (weights,report,key) => weights && new Map(visible.map(row=>[row.name,row[key]*report.nav/100]));
  const names = visible.map(row=>row.name);
  const legend = visible.length ? '<ul class="allocation-legend">'+visible.map(({name,a,b},i)=>
    '<li><span><i aria-hidden="true" style="--allocation-key:'+allocationColors[i]+'"></i>'+esc(name ?? "其他")+'</span>'
    +'<strong aria-label="当前 '+ratio(a)+'">'+ratio(a)+'</strong><strong aria-label="模拟 '+ratio(b)+'">'+ratio(b)+'</strong></li>'
  ).join("")+'</ul>' : "";
  by("simulation-allocation-summary").innerHTML = allocationDoughnut("当前组合",grouped(left,before,"a"),before,names)
    + allocationDoughnut("模拟组合",grouped(right,after,"b"),after,names) + legend;
  const title = {positions:"持仓",sectors:"行业／资产类别",regions:"证券上市地区"}[allocationDimension];
  table("simulation-allocation-table",[title,"当前权重","模拟权重","变化"],change.map(({name,a,b,delta}) => [
    td(esc(name)),td(ratio(a)),td(ratio(b)),td(fnum(delta) ? plus(delta) + " pp" : "—",tone(delta)),
  ]),"当前持仓缺价格或汇率，暂无法计算权重");
  const basis = {
    positions:"同代码、同币种跨账户合并。权重以各自完整组合市值为分母。",
    sectors:"合并直接持有与已知 ETF 行业权重。未披露部分列为行业未分类。",
    regions:"按证券上市地归类。ETF 归入其挂牌市场。现金、现金替代和加密现货单列。",
  };
  by("simulation-allocation-note").textContent = basis[allocationDimension]
    + (!right && (orders.length || exchanges.length) ? " 模拟权重等待交易或估值核对。" : "");
}

function renderSimulationStress(joint) {
  const {before,comparisonAfter,stress,noTrades} = simulationAnalysis ?? {};
  const nav = [before?.nav,comparisonAfter?.nav];
  const rows = [...(stress ?? [])];
  if (joint) rows.push({name:"联合情景",before:joint.before?.impact,after:joint.after?.impact});
  const scenarioReturn = (value,index) => fnum(value) && nav[index] > 0 ? value / nav[index] * 100 : null;
  const changes = row => [scenarioReturn(row.before,0),scenarioReturn(row.after,1)];
  const series = realRiskView.result;
  const {limit} = realRiskAssumptions(series?.to);
  const validLimit = limit>0 && limit<1;
  const limitLabel = validLimit ? " · 回撤上限 "+performancePercent(limit) : "";
  by("simulation-stress-basis").textContent = series?.state==="ready"
    ? "实盘基准 "+series.to+" · 投资回撤（剔除出入金） "+performancePercent(series.latest.drawdown)+limitLabel
      +"。"+(matchingValuation(before,series)?"按同一估值日计算，情景回撤包含成交差额与费用。":"持仓、汇率或净值未对齐，仅展示单次冲击。") + ""
    : "累计回撤待补齐同币种的核对净值及出入金记录。";
  const projected = value => {
    if (!fnum(value)) return "—";
    const gap = validLimit ? -value-limit : -1;
    const flag = gap>1e-10 ? " · 超过上限" : gap>=-1e-10 ? " · 触及上限" : "";
    return '<span class="'+(flag ? 'down' : '')+'">'+performancePercent(value)+flag+'</span>';
  };
  const comparison = (left,right) => noTrades ? left : '<small>当前 '+left+'</small><small>模拟 '+right+'</small>';
  table("simulation-stress-table",["情景","单次冲击幅度","压力测试后累计回撤"],rows.map(row=>{
    const [current,simulated] = changes(row);
    const drawdown = stressScenarioDrawdowns(row,before,comparisonAfter,series);
    return [td(esc(row.name)),td(comparison(pctText(current),pctText(simulated))),td(comparison(projected(drawdown.before),projected(drawdown.after)))];
  }));
  const markup = (items,signed=false) => {
    if (!items.length) return "";
    const largest = Math.max(0,...items.flatMap(row => changes(row).map(value=>Math.abs(value ?? 0))));
    const max = Math.max(2,Math.ceil(largest/2)*2);
    const ticks = signed ? [-max,0,max] : [0,max/2,max];
    const renderRow = row => {
      const tracks = [row.before,row.after].map((value,index) => {
        const change = scenarioReturn(value,index);
        const length = Math.abs(change ?? 0) / max * (signed ? 50 : 100);
        const start = signed ? 50-(change < 0 ? length : 0) : 0;
        const caption = index ? "模拟" : "当前";
        const number = fnum(change) ? pctText(change) : "待核对";
        return '<div class="stress-track"><span>'+caption+'</span><span class="stress-bar-base" aria-hidden="true">'
          + (length ? '<i class="'+(index ? "stress-after" : "stress-before")+'" style="--bar-start:'+start+'%;--bar-length:'+length+'%"></i>' : '')
          + '</span><strong>'+esc(number)+'</strong></div>';
      });
      const value = fnum(row.after) ? row.after : row.before;
      const amount = fnum(value) ? (value<=0 ? "情景损失 " : "情景收益 ")+realRiskCurrency(Math.abs(value)) : "";
      return '<li><h3><span>'+esc(row.name)+'</span><small>'+esc(amount)+'</small></h3>'+tracks.join("")+'</li>';
    };
    return '<div class="stress-group'+(signed ? '' : ' stress-magnitude')+'"><p class="work-note">'+(signed ? "正收益与混合情景" : "损失幅度")
      +'</p><ul class="stress-comparison">'+items.map(renderRow).join("")+'</ul><div class="stress-track stress-axis" aria-hidden="true">'
      +'<span></span><div>'+ticks.map(tick=>'<span>'+tick+'%</span>').join("")+'</div></div></div>';
  };
  const losses = rows.filter(row=>changes(row).every(value=>!(value>0)));
  const gains = rows.filter(row=>changes(row).some(value=>value>0));
  const severity = row=>Math.min(0,...changes(row).map(value=>value ?? 0));
  losses.sort((a,b)=>severity(a)-severity(b));
  const empty = '<p class="work-note">暂无情景。</p>';
  by("simulation-stress-chart").innerHTML = markup(losses.slice(0,4))+(losses.length ? "" : markup(gains.slice(0,4),true)) || empty;
  by("simulation-stress-detail-chart").innerHTML = markup(losses)+markup(gains,true) || empty;
}

const completeBudgetReport = report => report?.nav > 0 && report.validCount === report.values.length;
const noncashExposure = report => report.nav - cashTotal(report.cashAssets);

function budgetMarkWindow(date) {
  const cutoff = navCutoff(date);
  return time => fnum(time) && time>cutoff-navDayMs && time<=cutoff;
}

function budgetFxAligned(currency, date) {
  if(valuationMode.fixed)return date===valuationMode.asOf && (currency===portfolio.base || !!valuationMode.rates[currency]?.now);
  const inWindow = budgetMarkWindow(date);
  return currency===portfolio.base || [currency,portfolio.base].every(code =>
    code==="USD" || (fnum(portfolio.rates[code]?.now) ? portfolio.date===date : inWindow(valuationMode.rates[code]?.time)));
}

function alignedBudgetValuation(report,series) {
  return matchingValuation(report,series);
}

function allocationStressBudget(report, alignedReport, series, {limit,shock,add,exposure}) {
  const verified = series?.state==="ready";
  const manual = verified && fnum(exposure);
  const invalidExposure = manual && (exposure<0 || exposure>series.latest.nav);
  const sameBasis = verified && completeBudgetReport(alignedReport) && !invalidExposure;
  const selected = sameBasis ? alignedReport : null;
  const validShock = fnum(shock) && shock>0 && shock<=.25;
  const validLimit = fnum(limit) && limit>0 && limit<1;
  const mark = completeBudgetReport(report) ? report : null;
  const stable = mark ? cashTotal(mark.cashAssets) : null;
  const liquid = mark ? mark.cashAssets.available+mark.cashAssets.saleable : null;
  const enoughCash = fnum(liquid) ? add<=liquid+1e-8 : null;
  const loss = mark && enoughCash && validShock ? (noncashExposure(mark)+add)*shock : null;
  const cashWeight = mark && enoughCash ? (stable-add)/mark.nav : null;
  // A reconciled exposure is usable for its own session even when live marks are newer.
  const riskValue = selected ? noncashExposure(selected) : manual && !invalidExposure ? exposure : null;
  const nav = selected?.nav ?? series?.latest?.nav;
  const peak = verified ? Math.max(series.equivalentPeak,nav) : null;
  const datedLoss = validShock && fnum(riskValue) && add<=nav-riskValue+.005 ? (riskValue+add)*shock : null;
  const drawdown = fnum(datedLoss) ? (nav-datedLoss)/peak-1 : null;
  const remaining = validLimit && fnum(drawdown) ? limit+drawdown : null;
  const capacity = validLimit && validShock && fnum(riskValue) ? nav-peak*(1-limit)-riskValue*shock : null;
  const theoretical = fnum(capacity) ? Math.max(0,capacity/shock) : null;
  return {cashWeight,loss,drawdown,remaining,theoretical,liquid,enoughCash,invalidExposure};
}

function simulationFundingTotals(funding,rates) {
  const fields = ["bought","sold","shortfall","fee","trade"];
  const totals = Object.fromEntries(fields.map(key=>[key,0]));
  if (funding?.partial) return {};
  for (const row of funding?.rows ?? []) {
    const rate = fxFactor(rates,portfolio.base,row.currency,"now");
    for (const key of fields) {
      if (!row[key] || totals[key] === null) continue;
      totals[key] = fnum(rate) ? totals[key]+row[key]*rate : null;
    }
  }
  totals.net = fnum(totals.trade) && fnum(totals.fee) ? totals.trade-totals.fee : null;
  return totals;
}

function simulationConstraintSettings() {
  const key = realRiskScope();
  return analysisPreferences.budgetConstraints?.[key] ?? {};
}

function normalizeSimulationConstraints(raw) {
  const reserve = numberFromInput(raw?.reserve);
  return {reserve:fnum(reserve) && reserve>=0 && reserve<=100 ? reserve : null,
    account:cleanText(raw?.account),currency:currencyValid(raw?.currency) ? raw.currency : "",
    industry:Object.hasOwn(equitySectorNames,raw?.industry) ? raw.industry : "",
    symbol:cleanText(raw?.symbol).toUpperCase()};
}

function syncSimulationConstraints() {
  const settings = simulationConstraintSettings();
  const account = by("budget-account");
  const available = [...new Set(portfolio.positions.filter(row=>row.quantity>0).map(row=>row.account))];
  const markup = '<option value="">请选择账户</option>'+options(Object.fromEntries(available.map(name=>[name,name])));
  if (account.dataset.options !== markup) {
    account.innerHTML = markup;
    account.dataset.options = markup;
  }
  account.value = available.includes(settings.account) ? settings.account : "";
  by("budget-currency").value = settings.currency ?? "";
  by("budget-industry").value = settings.industry ?? "";
  if (document.activeElement !== by("budget-symbol")) by("budget-symbol").value = settings.symbol ?? "";
  const reserve = by("budget-reserve");
  if (document.activeElement !== reserve) reserve.value = settings.reserve ?? "";
}

function budgetFundingLimit(report,rates,settings) {
  const {account,currency,reserve} = settings;
  if (!account || !currency || !fnum(reserve)) return {message:"填写最低现金储备，并选择买入账户和结算币种。"};
  if (!completeBudgetReport(report) || !report.accounts.has(account)) return {message:"需要完整持仓及账户估值。"};
  const rate = fxFactor(rates,portfolio.base,currency,"now");
  if (!(rate>0)) return {message:"缺少账户结算币种汇率。"};
  const available = Math.max(0,report.values.filter(row=>row.kind==="cash" && row.available && row.account===account && row.currency===currency)
    .reduce((total,row)=>total+row.quantity*rate,0));
  const reserveRoom = Math.max(0,cashTotal(report.cashAssets)-report.nav*reserve/100);
  return {limit:Math.min(available,reserveRoom),message:"可用账面现金 "+realRiskCurrency(available)
    +" · 扣除现金储备后 "+realRiskCurrency(reserveRoom)+"。出售现金替代品须纳入换仓方案。"};
}

function budgetConcentrationLimit(report,sectors,settings) {
  const {industry,currency} = settings;
  const {symbol} = orderSymbol(settings.symbol,currency);
  if (!industry || !symbol || !symbolValid(symbol)) return {message:"选择新增标的及行业，以核对集中度。"};
  const chosen = report.values.find(row=>row.symbol===symbol && row.currency===currency && row.kind!=="cash");
  const classified = chosen ?? {kind:orderAssets[symbol]?.[0] ?? "stock",symbol};
  const knownSector = classified.kind==="stock" ? createSectorLookup(portfolio,demo)(classified)[0]?.[0] : null;
  if (Object.hasOwn(equitySectorNames,knownSector) && knownSector!==industry) {
    return {message:"所选行业与该股票已记录的行业不一致。"};
  }
  const exposure = new Map(sectors.entries.map(([key,[direct,indirect]])=>[key,direct+indirect]));
  const highestIndustry = Math.max(0,...[...exposure].filter(([key])=>Object.hasOwn(equitySectorNames,key)).map(([,value])=>value));
  const unknownSector = Math.max(0,exposure.get("unknown") ?? 0);
  const largest = report.underlying[0]?.total ?? 0;
  const topThree = report.underlying.slice(0,3).reduce((total,row)=>total+row.total,0);
  const chosenStock = report.underlying.find(row=>row.symbol===symbol)?.total ?? 0;
  const fundValue = report.values.filter(isEquityFund).reduce((total,row)=>total+row.marketValue,0);
  const unknownStock = fundValue*Math.max(0,1-(report.coverage ?? 100)/100);
  const industryCap = report.nav*analysisLimits.largestIndustry/100;
  const singleCap = report.nav*analysisLimits.largest/100;
  const topCap = report.nav*analysisLimits.topThree/100;
  const indirectBuy = classified.kind!=="stock";
  const industryBuy = indirectBuy ? highestIndustry : exposure.get(industry) ?? 0;
  const measures = [
    ["行业集中度",highestIndustry+unknownSector,industryBuy+unknownSector,industryCap],
    ["单一个股集中度",largest+unknownStock,(indirectBuy ? largest : chosenStock)+unknownStock,singleCap],
    ["前三大个股集中度",topThree+unknownStock,topThree+unknownStock,topCap],
  ];
  const limits = measures.map(([label,existing,increment,cap])=>[label,existing>cap ? 0 : Math.max(0,cap-increment)]);
  const [binding,limit] = limits.reduce((lower,item)=>item[1]<lower[1] ? item : lower);
  return {limit,message:binding+"允许新增 "+realRiskCurrency(limit)+"。未披露敞口按最不利归属计入。"};
}

function renderSimulationSummary(report,hasAfter,loss) {
  const {funding,rates,activeSectors} = simulationAnalysis ?? {};
  const totals = simulationFundingTotals(funding,rates);
  const complete = report?.nav > 0 && report.validCount === report.values.length;
  const sector = by("simulation-sector").value;
  const industry = Object.hasOwn(equitySectorNames,sector) ? sector : "financials";
  const chosen = activeSectors?.entries.find(([key])=>key===industry)?.[1];
  const industryValue = complete ? navWeight(chosen ? chosen[0]+chosen[1] : 0,report.nav) : null;
  by("simulation-summary-basis").textContent = hasAfter ? "模拟组合" : "当前持仓";
  realRiskMetrics("simulation-summary",[
    ["净交易额 · 扣费后",realRiskCurrency(totals.net)],["资金缺口",realRiskCurrency(totals.shortfall)],
    ["现金及现金替代",complete ? ratio(navWeight(cashTotal(report.cashAssets),report.nav)) : "—"],
    [equitySectorNames[industry]+" · 已知权重",ratio(industryValue)],
    ["单次压力损失",fnum(loss) ? realRiskCurrency(-loss) : "—"],
  ]);
}

function renderRealBudget() {
  if (!by("real-budget-limit")) return;
  const series = realRiskView.result;
  const assumed = realRiskAssumptions();
  const hintUsed=!fnum(assumed.exposure)&&fnum(series?.exposureHint);
  if(hintUsed)assumed.exposure=series.exposureHint;
  const {before,after,rates,activeSectors,noTrades} = simulationAnalysis ?? {};
  const report = after ?? before;
  const verified = series?.state==="ready";
  const pending = noTrades===false && !after;
  const aligned = !pending && alignedBudgetValuation(before,series);
  const fresh = aligned && Date.now()-navCutoff(series.to)<=72*3600000;
  const exposureAgrees = !fnum(assumed.exposure) || (aligned && Math.abs(assumed.exposure-noncashExposure(before))<=.01);
  const planAligned = aligned && (!after || after.values.filter(row=>row.quantity>0).every(row=>{
    const quote = portfolioQuote(row);
    return budgetFxAligned(row.currency,series.to) && (!quote || budgetMarkWindow(series.to)(quote.time));
  }));
  const eligibleBasis = planAligned && exposureAgrees;
  // Orders are hypothetical changes applied to the aligned starting snapshot.
  const calculated = allocationStressBudget(report,eligibleBasis ? report : null,series,assumed);
  const {cashWeight,loss,drawdown,remaining,theoretical,liquid,enoughCash,invalidExposure} = calculated;
  syncSimulationConstraints();
  const settings = simulationConstraintSettings();
  const funding = pending ? {message:"请先核对方案交易和账户资金。"} : budgetFundingLimit(report,rates,settings);
  const concentration = fresh && eligibleBasis && fnum(funding.limit) ? budgetConcentrationLimit(report,activeSectors,settings) : {};
  const stop = verified && -series.latest.drawdown>=Math.min(realDrawdownThresholds.stop,assumed.limit);
  const fundingAligned = fresh && settings.currency && budgetFxAligned(settings.currency,series.to);
  const ready = fundingAligned && eligibleBasis && !invalidExposure && fnum(theoretical) && fnum(funding.limit) && (stop || fnum(concentration.limit));
  const final = ready ? stop ? 0 : Math.min(theoretical,funding.limit,concentration.limit) : null;
  by("budget-constraint-note").textContent = [funding.message,concentration.message].filter(Boolean).join(" ");
  renderSimulationSummary(report,Boolean(after),loss);
  by("real-budget-date").textContent = verified ? "实盘截至 "+series.to : "单位净值待核对";
  by("real-budget-add-value").textContent = realRiskCurrency(assumed.add);
  by("real-budget-shock-value").textContent = assumed.shock ? "−"+fmt(assumed.shock*100,1)+"%" : "—";
  const currentMode = after ? "模拟" : valuationMode.fixed?"对账日":"行情估值";
  const dated = verified ? " · "+series.to : "";
  realRiskMetrics("real-budget-metrics",[
    ["实盘基准日回撤",verified ? performancePercent(series.latest.drawdown) : "待核对"],
    [currentMode+" · 现金及替代占比",performancePercent(cashWeight)],
    [currentMode+" · 单次压力损失",fnum(loss) ? realRiskCurrency(-loss) : "—"],
    ["基准日压力后回撤",performancePercent(drawdown)],
    ["压力后距回撤上限",performancePp(remaining)],
    ["压力模型理论上限"+dated,fnum(theoretical) ? realRiskCurrency(theoretical) : "待核对"],
    ["资金约束后上限",fnum(funding.limit) ? realRiskCurrency(funding.limit) : "待计算"],
    ["最终允许加仓额度",fnum(final) ? realRiskCurrency(final) : "待核对"],
  ]);
  const notes = [];
  if (hintUsed && !eligibleBasis) notes.push("基准日压力测试采用账本非现金敞口 "+realRiskCurrency(series.exposureHint)+"。");
  if (verified) notes.push("实盘基准日回撤按单位净值计算，已剔除外部出入金。");
  if (pending) notes.push("方案待核对，单次压力损失暂按当前组合。");
  const valuation = before ? attributionTimes(before,true).join(" · ") : "";
  if (valuation) notes.push("估值口径 "+valuation+"。");
  if (!verified) notes.push(series ? realRiskMessage(series) : "等待核对净值。");
  else if (pending || !aligned) notes.push(fnum(theoretical) ? "未对齐时不计算最终加仓额度。"
    : "持仓及汇率与实盘净值未确认属于同一估值截点，基准日情景需要录入该日敞口。");
  else if (!fresh) notes.push("核对截点距今超过 72 小时，最终额度待更新。");
  else if (!planAligned) notes.push("模拟持仓中有价格或汇率不属于核对截点。");
  else if (!exposureAgrees) notes.push("录入的基准日敞口与同日估值不一致。");
  if (fresh && fnum(funding.limit) && !fundingAligned) notes.push("结算币种汇率与核对截点不一致。");
  if (invalidExposure) notes.push("基准日非现金敞口应介于零与当日净值之间。");
  if (enoughCash===false) notes.push("拟新增金额超过可用于情景的 "+realRiskCurrency(liquid)+"。");
  if (stop && ready) notes.push("实盘回撤已触及停买线。");
  if (fnum(final) && assumed.add>final+.005) notes.push("拟新增金额超过最终额度。");
  if (fnum(remaining) && remaining<0) notes.push("基准日压力情景超过回撤目标。");
  by("real-budget-status").textContent = notes.filter(Boolean).join(" ");
  by("real-budget-status").classList.toggle("down",remaining<0 && fnum(remaining) || enoughCash===false || (fnum(final) && assumed.add>final+.005));
  renderJointStress();
}

function drawExchanges() {
  const panel = by("exchange-list");
  if (!panel) return;
  const accounts = [...new Set(portfolio.positions.filter(row=>row.quantity>0).map(row => row.account))];
  const rates = activeRates();
  panel.innerHTML = exchanges.length ? exchanges.map((row,index) => {
    const accountOptions = options(Object.fromEntries(accounts.map(name => [name,name])),row.account);
    const terms = fxFactor(rates,row.to,row.from,"now");
    const input = (name,placeholder="") => '<input type="number" step="any" min="0" data-exchange-field="' + name
      + '" value="' + esc(row[name]) + '" placeholder="' + esc(placeholder) + '">';
    return '<div class="trade-entry decision-fx" data-exchange="' + index + '">'
      + '<label>账户<select data-exchange-field="account">' + accountOptions + '</select></label>'
      + '<label>卖出币种<select data-exchange-field="from">' + currencyOptions(row.from) + '</select></label>'
      + '<label>买入币种<select data-exchange-field="to">' + currencyOptions(row.to) + '</select></label>'
      + '<label>卖出金额' + input("amount") + '</label><label>每单位兑换金额' + input("rate",fnum(terms) ? String(+terms.toFixed(6)) : "组合汇率") + '</label>'
      + '<label>卖出币种手续费' + input("fee") + '</label>'
      + '<button type="button" class="compact-button" aria-label="移除此换汇" data-remove-exchange>×</button></div>';
  }).join("") : '<p class="work-note">可在同一账户模拟换汇。汇率留空时使用组合共享汇率。</p>';
}

function simulationPlan() {
  return {type:"market-allocation-plan",version:1,base:portfolio.base,
    orders,exchanges,targets:targetPlan(),budget:{...realBudgetSettings(),date:realRiskView.asOf,constraints:simulationConstraintSettings()},
    joint:selectedStressScenarios().map(i => portfolio.scenarios[i]?.name).filter(Boolean)};
}

function validatedSimulationPlan(raw) {
  if (raw?.type !== "market-allocation-plan" || raw.version !== 1 || !currencyValid(raw.base)) throw new Error("请选择配置模拟保存的方案 JSON。");
  const accounts = new Set(portfolio.positions.filter(row=>row.quantity>0).map(row => row.account));
  const validRows = key => Array.isArray(raw[key]) && raw[key].length <= 400
    && raw[key].every(row => row && accounts.has(row.account));
  if (!["orders","exchanges","targets"].every(validRows)) throw new Error("方案账户须存在于当前持仓，操作和目标各最多 400 项。");
  const validTarget = row => currencyValid(row.currency) && symbolValid(row.symbol)
    && ((fnum(row.quantity) && row.quantity >= 0) || (fnum(row.weight) && row.weight >= 0 && row.weight <= 100));
  if (!raw.targets.every(validTarget) || new Set(raw.targets.map(targetKey)).size !== raw.targets.length) throw new Error("请核对目标持仓的代码、数量和权重。");
  const saved = raw.budget ?? {};
  const bounded = (value,low,high) => fnum(value) && value >= low && value <= high ? value : null;
  const budget = raw.base === portfolio.base ? {
    limit:bounded(saved.limit,.1,99.9) ?? 15,shock:fnum(saved.shock) ? Math.max(5,Math.min(25,saved.shock)) : 10,
    add:bounded(saved.add,0,10000) ?? 0,exposure:bounded(saved.exposure,0,Infinity),
    date:validNavDate(saved.date) ? saved.date : null,
  } : {};
  const joint = Array.isArray(raw.joint) ? portfolio.scenarios.flatMap(({name},i) => raw.joint.includes(name) ? [i] : []) : [];
  return {orders:raw.orders,exchanges:raw.exchanges,targets:raw.targets,budget,joint,
    constraints:raw.base===portfolio.base ? normalizeSimulationConstraints(saved.constraints) : {}};
}

function loadSimulationDraft(plan) {
  const oldPreferences = localRead(analysisPreferencesKey,{});
  const preferences = {...oldPreferences,jointScenarios:plan.joint,
    budgetConstraints:{...oldPreferences.budgetConstraints,[realRiskScope()]:plan.constraints ?? {}}};
  const writes = [
    [simulationOrdersKey,plan.orders],[simulationExchangesKey,plan.exchanges],
    [targetStorageKey,{...localRead(targetStorageKey,{}),[targetBookKey()]:plan.targets}],
    [realRiskKey,{...localRead(realRiskKey,{}),[realRiskScope()]:plan.budget}],
    [analysisPreferencesKey,preferences],
  ];
  const history = new Map(writes.map(([key]) => [key,localStorage.getItem(key)]));
  const changed = [];
  try {
    for (const [key,value] of writes) {
      if (!localWrite(key,value)) throw new Error("浏览器无法保存方案。");
      changed.push(key);
    }
  } catch (error) {
    for (const key of changed) {
      const old = history.get(key);
      if (old === null) localStorage.removeItem(key);
      else localStorage.setItem(key,old);
    }
    throw error;
  }
  orders = plan.orders;
  exchanges = plan.exchanges;
  Object.assign(analysisPreferences,preferences);
  drawOrders();
  drawExchanges();
  syncRealBudgetFields(realRiskView.result,true);
  draw();
  refreshPortfolioQuotes();
  requestSimulationHistory();
}

function initSimulationPage() {
  const tabs = [...document.querySelectorAll("[data-simulation-tab]")];
  const switchTab = button => {
    for (const tab of tabs) {
      const active = tab === button;
      tab.setAttribute("aria-selected",String(active));
      tab.setAttribute("aria-pressed",String(active));
      tab.tabIndex = active ? 0 : -1;
      by(tab.getAttribute("aria-controls")).hidden = !active;
    }
  };
  for (const tab of tabs) {
    tab.addEventListener("click",()=>switchTab(tab));
    tab.addEventListener("keydown",event=>{
      const next = {ArrowLeft:tabs.find(peer=>peer!==tab),ArrowRight:tabs.find(peer=>peer!==tab),Home:tabs[0],End:tabs.at(-1)}[event.key];
      if (!next) return;
      event.preventDefault();
      switchTab(next);
      next.focus();
    });
  }
  by("funding-account").addEventListener("change",draw);
  by("budget-currency").innerHTML = '<option value="">请选择币种</option>'+currencyOptions();
  by("budget-industry").innerHTML = '<option value="">请选择行业</option>'+options(equitySectorNames);
  for (const field of ["reserve","account","currency","industry","symbol"]) {
    by("budget-"+field).addEventListener(["reserve","symbol"].includes(field) ? "input" : "change",event=>{
      const saved = normalizeSimulationConstraints({...simulationConstraintSettings(),[field]:event.target.value});
      saveAnalysisPreference("budgetConstraints",{...analysisPreferences.budgetConstraints,[realRiskScope()]:saved});
      if (field==="reserve") draw();
      else renderRealBudget();
    });
  }
  by("open-joint-stress").addEventListener("click",()=>{
    by("joint-stress").open = true;
  });
  const status = by("simulation-plan-status");
  drawExchanges();
  const dimensions = [...document.querySelectorAll("[data-allocation-compare]")];
  for (const button of dimensions) button.addEventListener("click",() => {
    allocationDimension = button.dataset.allocationCompare;
    for (const peer of dimensions) peer.setAttribute("aria-pressed",String(peer === button));
    draw();
  });
  const container = by("exchange-list");
  container.addEventListener("input",event => {
    const field = event.target.dataset.exchangeField;
    if (!field) return;
    const index = +event.target.closest("[data-exchange]").dataset.exchange;
    exchanges[index][field] = event.target.value;
    saveSimulationExchanges();
    draw();
    requestSimulationHistory();
  });
  container.addEventListener("click",event => {
    const control = event.target.closest("[data-remove-exchange]");
    if (!control) return;
    exchanges.splice(+control.closest("[data-exchange]").dataset.exchange,1);
    saveSimulationExchanges();
    drawExchanges();
    draw();
    requestSimulationHistory();
  });
  by("add-exchange").addEventListener("click",() => {
    exchanges.push({account:portfolio.positions[0]?.account ?? "",from:portfolio.base,
      to:portfolio.base === "USD" ? "SGD" : "USD",amount:"",rate:"",fee:"0"});
    saveSimulationExchanges();
    drawExchanges();
    draw();
  });
  by("save-simulation").addEventListener("click",() => {
    downloadPortfolioFile("配置模拟方案",portfolio.name,simulationPlan());
    status.textContent = "已导出方案 JSON，可在配置模拟中再次载入。";
  });
  const input = by("import-simulation");
  by("load-simulation").addEventListener("click",() => input.click());
  input.addEventListener("change",async () => {
    const [file] = input.files;
    if (!file) return;
    try {
      if (file.size > 2*1024*1024) throw new Error("方案 JSON 不能超过 2 MB。");
      const plan = validatedSimulationPlan(JSON.parse(await file.text()));
      loadSimulationDraft(plan);
      status.textContent = "已载入方案。计算使用当前共享持仓与情景。";
    } catch (error) {
      status.textContent = error instanceof SyntaxError ? "方案 JSON 格式有误。" : error.message;
    } finally {
      input.value = "";
    }
  });
  const reset = by("reset-simulation-dialog");
  by("reset-simulation").addEventListener("click",() => {
    reset.returnValue = "";
    reset.showModal();
  });
  reset.addEventListener("close",() => {
    if (reset.returnValue !== "reset") return;
    try {
      loadSimulationDraft({orders:[],exchanges:[],targets:[],budget:{},joint:[]});
      status.textContent = "交易、换汇和目标已清空，情景输入已恢复默认值。";
    } catch (error) {
      status.textContent = error.message;
    }
  });
}
