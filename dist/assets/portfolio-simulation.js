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

function renderSimulationAllocation(before, after, sectors, afterSectors) {
  const left = simulationAllocation(before,sectors,allocationDimension);
  const right = simulationAllocation(after,afterSectors,allocationDimension);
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
  by("simulation-stress-chart").innerHTML = rows.length ? '<ul class="stress-comparison">' + rows.map(row =>
    '<li><h3>' + esc(row.name) + '</h3>' + tracks(row.before,0) + tracks(row.after,1) + '</li>'
  ).join("") + '</ul>' : '<p class="work-note">暂无情景。</p>';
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
  const maxBuy = fnum(lossCapacity) ? lossCapacity < 0 ? 0
    : shock > 0 ? Math.min(liquid,lossCapacity/shock) : liquid : null;
  return {cashWeight,loss,drawdown,remaining,maxBuy,liquid,enoughCash,nav,verified};
}

function renderRealBudget() {
  const section = by("real-budget-limit");
  if (!section) return;
  const series = realRiskView.result;
  const assumed = realRiskAssumptions();
  const {before,after} = simulationAnalysis ?? {};
  const calculated = allocationStressBudget(before,after ?? before,series,assumed);
  const verified = series?.state === "ready";
  const pending = !after && (orders.length || exchanges.length);
  by("real-budget-date").textContent = (after ? "采用模拟组合" : "采用当前组合")
    + (verified ? " · " + series.to + " 核对基准" : " · 净值待核对");
  by("real-budget-add-value").textContent = realRiskCurrency(assumed.add);
  by("real-budget-shock-value").textContent = assumed.shock ? "−" + fmt(assumed.shock*100,1) + "%" : "0%";
  const {cashWeight,loss,drawdown,remaining,maxBuy,liquid,enoughCash,invalidExposure} = calculated;
  realRiskMetrics("real-budget-metrics",[
    ["实际回撤",verified ? performancePercent(series.latest.drawdown) : "待核对"],
    ["调整后现金占比",performancePercent(cashWeight)],
    ["情景估算损失",fnum(loss) ? realRiskCurrency(-loss) : "—"],
    ["情景累计回撤",fnum(drawdown) ? performancePercent(Math.min(0,drawdown)) : "—"],
    ["距回撤目标",fnum(remaining) ? performancePp(remaining) : "—"],
    ["情景下最多可新增",realRiskCurrency(maxBuy)],
  ]);
  const notes = [];
  if (pending) notes.push("模拟单待核对，预算当前使用实仓配置。");
  if (!verified) notes.push(series ? realRiskMessage(series) : "等待核对净值。");
  if (invalidExposure) notes.push("请核对输入的非现金敞口及换仓后的市值。");
  else if (enoughCash === false) notes.push("拟新增金额超过可用于情景的现金及现金替代 " + realRiskCurrency(liquid) + "。");
  else if (!fnum(calculated.nav)) notes.push("估值完整后可计算情景。");
  else if (remaining < 0) notes.push("该情景将超过所设回撤目标。");
  else if (verified && !(assumed.limit > 0 && assumed.limit < 1)) notes.push("请填写有效的最大回撤目标。");
  by("real-budget-status").textContent = notes.join(" ");
  by("real-budget-status").classList.toggle("down",remaining < 0 || enoughCash === false);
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
    orders,exchanges,targets:targetPlan(),budget:{...realBudgetSettings(),date:realRiskView.asOf},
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
    limit:bounded(saved.limit,.1,99.9) ?? 15,shock:bounded(saved.shock,0,25) ?? 10,
    add:bounded(saved.add,0,6000) ?? 0,exposure:bounded(saved.exposure,0,Infinity),
    date:validNavDate(saved.date) ? saved.date : null,
  } : {};
  const joint = Array.isArray(raw.joint) ? portfolio.scenarios.flatMap(({name},i) => raw.joint.includes(name) ? [i] : []) : [];
  return {orders:raw.orders,exchanges:raw.exchanges,targets:raw.targets,budget,joint};
}

function loadSimulationDraft(plan) {
  const preferences = {...localRead(analysisPreferencesKey,{}),jointScenarios:plan.joint};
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
  analysisPreferences.jointScenarios = plan.joint;
  drawOrders();
  drawExchanges();
  syncRealBudgetFields(realRiskView.result,true);
  draw();
  refreshPortfolioQuotes();
  requestSimulationHistory();
}

function initSimulationPage() {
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
