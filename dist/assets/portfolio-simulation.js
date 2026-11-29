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

function allocationSide(label, weights, report) {
  if (!weights) return '<div><h3>'+label+'</h3><p class="work-note">待完整估值</p></div>';
  const largest = [...weights].sort((a,b)=>b[1]-a[1]);
  const shown = largest.slice(0,4);
  if (largest.length>4) shown.push(["其他",largest.slice(4).reduce((total,[,value])=>total+value,0)]);
  return '<div><h3>'+label+'</h3><ul>'+shown.map(([name,value])=>{
    const weight = navWeight(value,report.nav);
    return '<li><span><span>'+esc(name)+'</span><b>'+ratio(weight)+'</b></span>'
      +'<span class="allocation-weight-track" aria-hidden="true"><i style="--bar-width:'
      +Math.min(100,Math.max(0,weight))+'%"></i></span></li>';
  }).join("")+'</ul></div>';
}

function renderSimulationAllocation(before, after, sectors, afterSectors) {
  const left = simulationAllocation(before,sectors,allocationDimension);
  const right = simulationAllocation(after,afterSectors,allocationDimension);
  by("simulation-allocation-summary").innerHTML = allocationSide("当前配置",left,before) + allocationSide("模拟配置",right,after);
  const labels = [...new Set([...(left?.keys() ?? []), ...(right?.keys() ?? [])])];
  const change = labels.map(name => {
    const a = left ? navWeight(left.get(name) ?? 0,before.nav) : null;
    const b = right ? navWeight(right.get(name) ?? 0,after.nav) : null;
    return {name,a,b,delta:fnum(a) && fnum(b) ? b-a : null};
  }).sort((a,b) => Math.max(b.a ?? 0,b.b ?? 0) - Math.max(a.a ?? 0,a.b ?? 0));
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
  const {before,after,stress} = simulationAnalysis ?? {};
  const nav = [before?.nav,after?.nav];
  const rows = [...(stress ?? [])];
  if (joint) rows.push({name:"联合情景",before:joint.before?.impact,after:joint.after?.impact});
  const scenarioReturn = (value,index) => fnum(value) && nav[index] > 0 ? value / nav[index] * 100 : null;
  const max = Math.max(.01,...rows.flatMap(row => [row.before,row.after].map((value,index) => Math.abs(scenarioReturn(value,index) ?? 0))));
  const tracks = (value,index) => {
    const change = scenarioReturn(value,index);
    const length = fnum(change) ? Math.abs(change)/max*50 : 0;
    const caption = index === 0 ? "当前组合" : "模拟组合";
    const number = fnum(change) ? pctText(change) + " · " + plus(value) + " " + portfolio.base : "待核对";
    return '<div class="stress-track"><span>' + caption + '</span><span class="stress-bar-base" aria-hidden="true">'
      + '<i class="' + (index ? "stress-after" : "stress-before") + '" style="--bar-start:' + (50-(change < 0 ? length : 0)) + '%;--bar-length:'
      + length + '%"></i></span><strong>' + esc(number) + '</strong></div>';
  };
  const markup = items => items.length ? '<ul class="stress-comparison">' + items.map(row =>
    '<li><h3>' + esc(row.name) + '</h3>' + tracks(row.before,0) + tracks(row.after,1) + '</li>'
  ).join("") + '</ul>' : '<p class="work-note">暂无情景。</p>';
  const severity = row => Math.min(0,scenarioReturn(row.before,0) ?? 0,scenarioReturn(row.after,1) ?? 0);
  const severe = rows.slice().sort((a,b)=>severity(a)-severity(b)).slice(0,4);
  by("simulation-stress-chart").innerHTML = markup(severe);
  by("simulation-stress-detail-chart").innerHTML = markup(rows);
}

function allocationStressBudget(before, after, series, {limit,shock,add,exposure}) {
  const complete = report => report?.nav > 0 && report.validCount === report.values.length;
  if (!complete(before) || !complete(after)) return {};
  const verified = series?.state === "ready";
  const checkpoint = verified ? series.latest.nav : before.nav;
  const scale = checkpoint / before.nav;
  const nav = after.nav * scale;
  const modeledRisk = (after.nav - cashTotal(after.cashAssets)) * scale;
  const beforeRisk = (before.nav - cashTotal(before.cashAssets)) * scale;
  if (verified && fnum(exposure) && (exposure < 0 || exposure > checkpoint)) return {invalidExposure:true};
  const adjustedRisk = verified && fnum(exposure) ? exposure + modeledRisk - beforeRisk : modeledRisk;
  if (adjustedRisk < -1e-8 || adjustedRisk > nav + 1e-8) return {invalidExposure:true};
  const riskValue = Math.max(0,Math.min(nav,adjustedRisk));
  const stable = nav - riskValue;
  const liquid = Math.min(stable,(after.cashAssets.available + after.cashAssets.saleable) * scale);
  const enoughCash = add <= liquid + 1e-8;
  const validShock = fnum(shock) && shock >= 0 && shock <= .25;
  const validLimit = verified && fnum(limit) && limit > 0 && limit < 1;
  const cashWeight = enoughCash ? (stable - add) / nav : null;
  const loss = enoughCash && validShock ? (riskValue + add) * shock : null;
  const peak = verified ? Math.max(series.equivalentPeak,nav) : null;
  const drawdown = verified && fnum(loss) ? (nav - loss) / peak - 1 : null;
  const remaining = validLimit && fnum(drawdown) ? limit + drawdown : null;
  const lossCapacity = validLimit && validShock ? nav - peak * (1 - limit) - riskValue * shock : null;
  const theoretical = fnum(lossCapacity) && shock > 0 ? Math.max(0,lossCapacity/shock) : null;
  return {cashWeight,loss,drawdown,remaining,theoretical,liquid,enoughCash,nav};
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
    industry:Object.hasOwn(equitySectorNames,raw?.industry) ? raw.industry : ""};
}

function syncSimulationConstraints() {
  const settings = simulationConstraintSettings();
  const account = by("budget-account");
  const available = [...new Set(portfolio.positions.map(row=>row.account))];
  const markup = '<option value="">请选择账户</option>'+options(Object.fromEntries(available.map(name=>[name,name])));
  if (account.dataset.options !== markup) {
    account.innerHTML = markup;
    account.dataset.options = markup;
  }
  account.value = available.includes(settings.account) ? settings.account : "";
  by("budget-currency").value = settings.currency ?? "";
  by("budget-industry").value = settings.industry ?? "";
  const reserve = by("budget-reserve");
  if (document.activeElement !== reserve) reserve.value = settings.reserve ?? "";
}

function constrainedBuyLimit(report,sectors,rates,theoretical,settings) {
  const {account,currency,industry,reserve} = settings;
  if (!fnum(theoretical)) return {message:"核对净值后可计算压力额度。"};
  if (!account || !currency || !industry || !fnum(reserve)) return {message:"请填写现金储备并选择买入账户、币种与行业。"};
  if (!(report?.nav>0) || report.validCount!==report.values.length || !sectors) return {message:"需要完整的持仓与汇率估值。"};
  const rate = fxFactor(rates,portfolio.base,currency,"now");
  if (!fnum(rate)) return {message:"缺少账户结算币种汇率。"};
  const available = report.values.filter(row=>row.kind==="cash" && row.available && row.account===account && row.currency===currency)
    .reduce((total,row)=>total+row.quantity*rate,0);
  const cash = Math.max(0,cashTotal(report.cashAssets)-report.nav*reserve/100);
  const exposure = new Map(sectors.entries.map(([name,[direct,indirect]])=>[name,direct+indirect]));
  // Treat unclassified industry exposure as potentially part of the limiting sector.
  const unknown = exposure.get("unknown") ?? 0;
  const allowed = report.nav*analysisLimits.largestIndustry/100;
  const toIndustry = exposure.get(industry) ?? 0;
  const highest = Math.max(0,...[...exposure].filter(([key])=>Object.hasOwn(equitySectorNames,key)).map(([,value])=>value));
  const concentration = highest+unknown > allowed ? 0 : Math.max(0,allowed-toIndustry-unknown);
  const limits = [["压力模型",theoretical],["最低现金储备",cash],["账户可用现金",available],["行业集中度",concentration]];
  const lowest = limits.reduce((best,item)=>item[1]<best[1] ? item : best);
  const detail = limits.map(([name,value])=>name+" "+realRiskCurrency(value)).join(" · ");
  return {limit:lowest[1],message:"限制项为"+lowest[0]+"。"+detail+"。账户额度按可用账面现金计算，待出售资产须先纳入换仓方案。"};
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
    ["同步压力损失",fnum(loss) ? realRiskCurrency(-loss) : "—"],
  ]);
}

function renderRealBudget() {
  const section = by("real-budget-limit");
  if (!section) return;
  const series = realRiskView.result;
  const assumed = realRiskAssumptions();
  const {before,after,rates,activeSectors} = simulationAnalysis ?? {};
  const calculated = allocationStressBudget(before,after ?? before,series,assumed);
  const verified = series?.state === "ready";
  const pending = !after && (orders.length || exchanges.length);
  syncSimulationConstraints();
  const constraints = simulationConstraintSettings();
  const capacity = pending ? {message:"先解决交易缺口及资金核对。"}
    : constrainedBuyLimit(after ?? before,activeSectors,rates,calculated.theoretical,constraints);
  by("budget-constraint-note").textContent = capacity.message;
  renderSimulationSummary(after ?? before,Boolean(after),calculated.loss);
  by("real-budget-date").textContent = (after ? "采用模拟组合" : "采用当前组合")
    + (verified ? " · " + series.to + " 核对基准" : " · 净值待核对");
  by("real-budget-add-value").textContent = realRiskCurrency(assumed.add);
  by("real-budget-shock-value").textContent = assumed.shock ? "−" + fmt(assumed.shock*100,1) + "%" : "0%";
  const {cashWeight,loss,drawdown,remaining,theoretical,liquid,enoughCash,invalidExposure} = calculated;
  realRiskMetrics("real-budget-metrics",[
    ["已核对日回撤",verified ? performancePercent(series.latest.drawdown) : "待核对"],
    ["调整后现金占比",performancePercent(cashWeight)],
    ["情景估算损失",fnum(loss) ? realRiskCurrency(-loss) : "—"],
    ["情景累计回撤",fnum(drawdown) ? performancePercent(Math.min(0,drawdown)) : "—"],
    ["距回撤目标",fnum(remaining) ? performancePp(remaining) : "—"],
    ["压力模型理论上限",realRiskCurrency(theoretical)],
    ["约束后可新增估算",realRiskCurrency(capacity.limit)],
  ]);
  const notes = [];
  if (pending) notes.push("模拟单待核对，预算当前使用实仓配置。");
  if (!verified) notes.push(series ? realRiskMessage(series) : "等待核对净值。");
  if (invalidExposure) notes.push("请核对输入的非现金敞口及换仓后的市值。");
  else if (enoughCash === false) notes.push("拟新增金额超过可用于情景的现金及现金替代 " + realRiskCurrency(liquid) + "。");
  else if (!fnum(calculated.nav)) notes.push("估值完整后可计算情景。");
  else if (remaining < 0) notes.push("该情景将超过所设回撤目标。");
  else if (verified && !(assumed.limit > 0 && assumed.limit < 1)) notes.push("请填写有效的最大回撤目标。");
  if (fnum(capacity.limit) && assumed.add>capacity.limit+.005) notes.push("拟新增金额已超所设资金或风险约束。");
  if (!pending && fnum(theoretical) && !fnum(capacity.limit)) notes.push(capacity.message);
  by("real-budget-status").textContent = notes.join(" ");
  by("real-budget-status").classList.toggle("down",remaining < 0 || enoughCash === false || fnum(capacity.limit) && assumed.add>capacity.limit+.005);
}

function drawExchanges() {
  const panel = by("exchange-list");
  if (!panel) return;
  const accounts = [...new Set(portfolio.positions.map(row => row.account))];
  const rates = effectiveRates(autoRates,portfolio.rates);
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
  const accounts = new Set(portfolio.positions.map(row => row.account));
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
  for (const field of ["reserve","account","currency","industry"]) {
    by("budget-"+field).addEventListener(field==="reserve" ? "input" : "change",event=>{
      const saved = normalizeSimulationConstraints({...simulationConstraintSettings(),[field]:event.target.value});
      saveAnalysisPreference("budgetConstraints",{...analysisPreferences.budgetConstraints,[realRiskScope()]:saved});
      renderRealBudget();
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
