"use strict";

const targetStorageKey = "market-portfolio-targets-v1";
let demoTargets = [];
const targetKey = row => JSON.stringify([row.account,row.currency,row.symbol]);
const targetBookKey = () => portfolio.name+scopeSuffix;
const targetQuantity = (positions, target) => sum(positions.filter(row => row.kind !== "cash" && targetKey(row) === targetKey(target)), "quantity") ?? 0;
const targetDigits = new Intl.NumberFormat("en-US", {maximumFractionDigits:10});
const targetUnits = value => fnum(value) ? targetDigits.format(value) : "—";

function targetPlan() {
  if (demo) return demoTargets;
  const stored = localRead(targetStorageKey, {})[targetBookKey()];
  return Array.isArray(stored) ? stored : [];
}

function saveTargetPlan(targets) {
  if (demo) {
    demoTargets = targets;
    return true;
  }
  return localWrite(targetStorageKey, {...localRead(targetStorageKey,{}), [targetBookKey()]:targets});
}

function targetProgress(start, current, target) {
  const span = target - start;
  if (Math.abs(span) < 1e-8) return Math.abs(current - target) < 1e-8 ? 100 : 0;
  return 100 * Math.max(0, Math.min(1,(current - start) / span));
}

function targetMarketPrice(target, positions) {
  const row = positions.find(row => row.kind !== "cash" && row.currency === target.currency && row.symbol === target.symbol && row.price > 0);
  return portfolioQuote(target)?.price ?? row?.price ?? target.price;
}

function targetFunding(outcome, rates) {
  const rows = outcome?.funding ?? [];
  const shortfalls = rows.filter(row => row.shortfall > 0).map(row => {
    const factor = fxFactor(rates, portfolio.base, row.currency, "now");
    return fnum(factor) ? row.shortfall * factor : null;
  });
  return {rows, partial:outcome?.incomplete ?? false,
    total:shortfalls.every(fnum) && !outcome?.incomplete ? shortfalls.reduce((sum, amount) => sum + amount, 0) : null};
}

function renderTargetFunding(outcome, rates) {
  const section = by("trade-funding");
  if (!section) return;
  const funding = targetFunding(outcome, rates);
  const select = by("funding-account");
  const choices = [...new Set(funding.rows.map(row=>row.account))];
  const selected = choices.includes(select.value) ? select.value : "";
  const markup = '<option value="">'+(scopeSuffix?'所选账户':'全部账户')+'</option>' + options(Object.fromEntries(choices.map(name=>[name,name])),selected);
  if (select.dataset.options !== markup) {
    select.innerHTML = markup;
    select.value = selected;
    select.dataset.options = markup;
  }
  by("trade-funding-status").textContent = funding.partial ? "部分操作待补齐。表中显示可计算的操作。"
    : "按账户与结算币种独立核对。";
  const rows = selected ? funding.rows.filter(row=>row.account===selected) : funding.rows;
  const totals = simulationFundingTotals({rows,partial:funding.partial,total:funding.total},rates);
  realRiskMetrics("simulation-funding-summary",[
    ["卖出金额",realRiskCurrency(totals.sold)],["买入金额",realRiskCurrency(totals.bought)],
    ["净交易流入 · 扣费后",realRiskCurrency(totals.net)],["账户资金缺口",realRiskCurrency(totals.shortfall)],
  ]);
  table("trade-funding-table",["账户／币种","可用现金","买卖净额","换汇净额","费用","剩余","缺口"],rows.map(row => [
    td(esc(row.account + " · " + row.currency)),td(money(row.available)),td(signedMoney(row.trade)),td(signedMoney(row.exchange)),
    td(money(row.fee)),td(money(row.remaining),tone(row.remaining)),td(money(row.shortfall),row.shortfall > 0 ? "down" : ""),
  ]),"暂无可核对的现金");

}

function targetHoldingValue(report, target) {
  const matches = report.values.filter(row => row.kind !== "cash" && targetKey(row) === targetKey(target));
  return matches.every(row => fnum(row.marketValue)) ? sum(matches,"marketValue") ?? 0 : null;
}

function targetReference(target, report, rates) {
  const complete = report?.validCount === report?.values.length && report?.nav > 0;
  const nav = complete ? report.nav : null;
  const price = targetMarketPrice(target, report?.values ?? []);
  const factor = fxFactor(rates,portfolio.base,target.currency,"now");
  const unit = price > 0 && factor > 0 ? price * factor : null;
  if (fnum(target.weight)) {
    const quantity = target.weight === 0 ? 0 : nav > 0 && unit > 0 ? nav * target.weight / 100 / unit : null;
    return {quantity,weight:target.weight};
  }
  return {quantity:target.quantity,weight:navWeight(target.quantity === 0 ? 0 : unit > 0 ? target.quantity*unit : null,nav)};
}

function renderTargetPlan(report, after, outcome, rates) {
  const form = by("target-form");
  if (!form) return;
  const accounts = [...new Set(scopedPortfolio().positions.map(row => row.account))];
  const account = form.elements.account;
  const optionMarkup = options(Object.fromEntries(accounts.map(name => [name,name])),account.value || accounts[0]);
  if (account.dataset.options !== accounts.join("\n")) {
    account.dataset.options = accounts.join("\n");
    account.innerHTML = optionMarkup;
  }
  const targets = targetPlan();
  by("generate-target-trades").disabled = !targets.length && !orders.some(row => row.source === "target");
  const positions = report.values;
  const nav = report.validCount === positions.length ? report.nav : null;
  const projected = after?.values ?? (!outcome?.incomplete ? outcome?.projected : null);
  table("target-table",["账户／标的","实际数量／占比","目标数量／权重","完成率","目标差额","模拟后数量／占比","操作"],targets.map((target,index) => {
    const current = targetQuantity(positions,target);
    const adjusted = projected ? targetQuantity(projected,target) : null;
    const currentWeight = navWeight(targetHoldingValue(report,target),nav);
    const afterWeight = after && after.validCount === after.values.length
      ? navWeight(targetHoldingValue(after,target),after.nav) : null;
    const reference = targetReference(target,report,rates);
    const delta = fnum(reference.quantity) ? reference.quantity - current : null;
    const progress = fnum(target.weight)
      ? fnum(currentWeight) && fnum(target.startWeight) ? targetProgress(target.startWeight,currentWeight,target.weight) : null
      : targetProgress(target.start,current,target.quantity);
    const adjustment = delta === null ? "待补价格或汇率" : Math.abs(delta) < 1e-8 ? "已达目标"
      : (delta > 0 ? "增加 " : "减少 ") + targetUnits(Math.abs(delta));
    return [td(esc(target.account + " · " + target.symbol) + "<small>" + esc(target.currency) + "</small>"),
      td(targetUnits(current) + "<small>" + ratio(currentWeight) + "</small>"),
      td(targetUnits(reference.quantity) + "<small>" + ratio(reference.weight) + "</small>"),
      td(fnum(progress) ? fmt(progress,1) + "%" : "—"), td(adjustment),
      td(targetUnits(adjusted) + (projected && !after ? "<small>资金待核对</small>" : "<small>" + ratio(afterWeight) + "</small>")),
      td('<button type="button" class="text-button" data-edit-target="'+index+'">编辑</button> <button type="button" class="text-button" data-remove-target="'+index+'">移除</button>'),
    ];
  }),"尚未设置目标持仓");
}

function targetOrders(targets, positions, manualOrders, report, rates = {}) {
  const manual = simulate(positions, manualOrders);
  if (manual.incomplete) return null;
  const quantities = targets.map(target => fnum(target.weight) ? targetReference(target,report,rates).quantity : target.quantity);
  if (quantities.some(value => !fnum(value))) return null;
  return targets.flatMap((target,i) => {
    const difference = quantities[i] - targetQuantity(manual.projected,target);
    if (Math.abs(difference) < 1e-8) return [];
    return [{account:target.account, symbol:target.symbol, currency:target.currency, source:"target",
      side:difference < 0 ? "sell" : "buy", quantity:Number(Math.abs(difference).toPrecision(14)),
      price:target.price ?? targetMarketPrice(target, positions) ?? "", fee:target.fee, classification:target.classification, sector:target.sector}];
  });
}

function initTargetPlan() {
  const form = by("target-form");
  if (!form) return;
  const initial = () => {
    form.elements.currency.innerHTML = currencyOptions(portfolio.base);
    form.elements.classification.innerHTML = orderClassification("");
    form.elements.sector.innerHTML = sectorOptions("");
  };
  const syncUnit = () => {
    const weight = form.elements.unit.value === "weight";
    by("target-value-label").textContent = weight ? "目标权重 %" : "目标数量";
    if (weight) form.elements.quantity.max = "100";
    else form.elements.quantity.removeAttribute("max");
  };
  initial();
  form.elements.unit.addEventListener("change",syncUnit);
  const status = by("target-status");
  form.addEventListener("submit", event => {
    event.preventDefault();
    const fields = Object.fromEntries(new FormData(form));
    const {account, currency, classification} = fields;
    const {symbol, inferredCoin} = orderSymbol(fields.symbol, currency, classification);
    const quantity = numberFromInput(fields.quantity), price = numberFromInput(fields.price);
    const weighted = fields.unit === "weight";
    const fee = numberFromInput(fields.fee) ?? 0;
    if (!scopedPortfolio().positions.some(row => row.account === account) || !currencyValid(currency) || !symbolValid(symbol)
      || (inferredCoin && currency !== "USD") || !fnum(quantity) || quantity < 0 || (weighted && quantity > 100) || (fnum(price) && price <= 0) || fee < 0) {
      status.textContent = "请检查账户、代码、币种、数量、价格和费用。";
      return;
    }
    const targets = targetPlan();
    const row = {account,currency,symbol,quantity:weighted ? null : quantity,price,fee,classification,sector:stockSectorValue(fields.sector),
      ...(weighted ? {weight:quantity} : {})};
    const existing = targets.find(target => targetKey(target) === targetKey(row));
    row.start = !fnum(existing?.weight) && fnum(existing?.start) ? existing.start : targetQuantity(scopedPortfolio().positions,row);
    const report = simulationAnalysis?.before;
    if (weighted) row.startWeight = fnum(existing?.startWeight) ? existing.startWeight
      : report && report.validCount === report.values.length ? navWeight(targetHoldingValue(report,row),report.nav) : null;
    if (!saveTargetPlan([...targets.filter(target => targetKey(target) !== targetKey(row)), row])) {
      status.textContent = "浏览器无法保存目标。";
      return;
    }
    form.reset();
    initial();
    syncUnit();
    status.textContent = "目标已保存。需要更新模拟单时，点击「按目标生成操作」。";
    draw();
    refreshPortfolioQuotes();
  });
  by("target-table").addEventListener("click", event => {
    const control = event.target.closest("[data-edit-target],[data-remove-target]");
    if (!control) return;
    const targets = targetPlan(), index = Number(control.dataset.editTarget ?? control.dataset.removeTarget);
    const target = targets[index];
    if (!target) return;
    if (control.hasAttribute("data-edit-target")) {
      for (const [key,value] of Object.entries(target)) if (form.elements[key]) form.elements[key].value = value ?? "";
      form.elements.unit.value = fnum(target.weight) ? "weight" : "quantity";
      form.elements.quantity.value = target.weight ?? target.quantity;
      syncUnit();
      form.elements.quantity.focus();
      return;
    }
    if (!saveTargetPlan(targets.filter((_,i) => i !== index))) {
      status.textContent = "浏览器无法保存目标。";
      return;
    }
    status.textContent = "目标已移除。点击「按目标生成操作」同步模拟单。";
    draw();
  });
  by("generate-target-trades").addEventListener("click", () => {
    const targets = targetPlan();
    const manual = orders.filter(row => row.source !== "target");
    const accounts = new Set(scopedPortfolio().positions.map(row => row.account));
    if (targets.some(row => !accounts.has(row.account))) {
      status.textContent = "有目标所属账户已不在组合中，请检查目标设置。";
      return;
    }
    const rates = activeRates();
    const generated = targetOrders(targets,portfolioRowsNow(),manual,simulationAnalysis?.before,rates);
    if (!generated) {
      status.textContent = "请先补齐手动操作并核对卖出数量。按权重生成也需要完整市值、标的价格和汇率。";
      return;
    }
    orders = [...manual, ...generated];
    saveSimulationOrders();
    status.textContent = generated.length ? "已生成 " + generated.length + " 笔模拟操作。请核对成交假设和资金。"
      : "当前持仓及手动操作已达到所设目标。";
    drawOrders();
    draw();
    requestSimulationHistory();
  });
}
