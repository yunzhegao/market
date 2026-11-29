"use strict";

const realRiskKey = "market-real-risk-settings-v1";
const realRiskScope = () => JSON.stringify([portfolio.name,portfolio.base]);
const realRiskView = {plot:null, selected:null, result:null, settingsKey:null, asOf:null};

function reconciledRiskSeries(book, base) {
  const coverage = book.coverage;
  if (!coverage) return {state:"coverage"};
  const checkpoints = book.entries.filter(row => row.kind === "equity" && row.currency === base
    && !row.pending && row.amount > 0 && row.date >= coverage.from && row.date <= coverage.to)
    .sort((a, b) => a.date.localeCompare(b.date));
  if (checkpoints.length < 2) return {state:"checkpoints"};
  const from = checkpoints[0].date, to = checkpoints.at(-1).date;
  const dates = new Set(checkpoints.map(row => row.date));
  const flows = new Map();
  const missing = new Set();
  for (const flow of book.entries) {
    const direction = journalKinds[flow.kind]?.external;
    if (!direction) continue;
    if (!flow.date) return {state:"undated"};
    if (flow.date <= from || flow.date > to) continue;
    const converted = flow.currency === base ? flow.amount : flow.conversion?.currency === base ? flow.conversion.amount : null;
    if (flow.pending || !fnum(converted)) return {state:"flow", date:flow.date};
    if (!dates.has(flow.date)) missing.add(flow.date);
    flows.set(flow.date, (flows.get(flow.date) ?? 0) + direction * converted);
  }
  if (missing.size) return {state:"sameDay", dates:[...missing].sort()};
  const rows = [{date:from, nav:checkpoints[0].amount, value:100, flow:0, drawdown:0}];
  let peak = rows[0], maxDrawdown = 0;
  for (const {date, amount:nav} of checkpoints.slice(1)) {
    const previous = rows.at(-1);
    const flow = flows.get(date) ?? 0;
    const change = (nav - flow) / previous.nav;
    if (!(change > 0) || !fnum(change)) return {state:"valuation", date};
    const value = previous.value * change;
    if (!fnum(value) || !(value > 0)) return {state:"valuation", date};
    const point = {date, nav, flow, value};
    if (point.value >= peak.value) peak = point;
    point.drawdown = point.value / peak.value - 1;
    maxDrawdown = Math.min(maxDrawdown, point.drawdown);
    rows.push(point);
  }
  const latest = rows.at(-1);
  return {state:"ready", base, from, to, rows, latest, peak, maxDrawdown,
    equivalentPeak:latest.nav / (1 + latest.drawdown)};
}

function realRiskBudget(series, limit, shock, exposure) {
  if (series?.state !== "ready" || !(limit > 0 && limit < 1)) return null;
  const floor = series.equivalentPeak * (1 - limit);
  const headroom = series.latest.nav - floor;
  const result = {floor, headroom, remaining:headroom / series.equivalentPeak, atLimit:headroom <= 1e-8};
  if (!(shock > 0 && shock <= 1) || !fnum(exposure) || exposure < 0 || exposure > series.latest.nav + .005) return result;
  const stressedLoss = exposure * shock;
  const surplus = headroom - stressedLoss;
  return {...result, shock, exposure, stressedLoss, stressedDrawdown:(series.latest.nav - stressedLoss) / series.equivalentPeak - 1,
    newExposure:Math.max(0, surplus / shock), lossShortfall:Math.max(0, -surplus)};
}

function realRiskFields() {
  return Object.fromEntries(["limit","shock","exposure"].map(key => [key, by("real-budget-" + key)]));
}

function realRiskAssumptions(asOf) {
  const {limit, shock, exposure} = realRiskFields();
  if (!limit) {
    const settings = localRead(realRiskKey, {})[realRiskScope()] ?? {};
    return {limit:(settings.limit ?? 0) / 100, shock:(settings.shock ?? 10) / 100,
      exposure:asOf && settings.date === asOf ? settings.exposure : null};
  }
  const number = field => field?.validity.valid ? numberFromInput(field.value) : null;
  return {limit:number(limit) / 100, shock:number(shock) / 100, exposure:number(exposure)};
}

function realRiskMetrics(id, rows) {
  by(id).innerHTML = rows.map(([label,value]) => "<div><dt>" + esc(label) + "</dt><dd>" + esc(value) + "</dd></div>").join("");
}

function realRiskCurrency(value) {
  return fnum(value) ? fmt(value) + " " + portfolio.base : "—";
}

function renderRealBudget() {
  if (!by("real-budget-limit")) return;
  const series = realRiskView.result;
  const {limit, shock, exposure} = realRiskAssumptions();
  const result = realRiskBudget(series, limit, shock, exposure);
  const {floor, headroom, stressedLoss, stressedDrawdown, newExposure, lossShortfall, atLimit} = result ?? {};
  by("real-budget-date").textContent = series?.to ? "依据 " + series.to + " 核对净值" : "";
  realRiskMetrics("real-budget-metrics", [
    ["红线对应净值", realRiskCurrency(floor)], ["距红线可承受损失", realRiskCurrency(fnum(headroom) ? Math.max(0, headroom) : null)],
    ["现有敞口情景损失", realRiskCurrency(stressedLoss)], ["冲击后参考回撤", performancePercent(stressedDrawdown)],
    ["情景下理论可新增敞口", realRiskCurrency(newExposure)],
  ]);
  const status = by("real-budget-status");
  status.classList.toggle("down", Boolean(atLimit || lossShortfall > .005));
  if (series?.state !== "ready") status.textContent = "完成实盘净值与流水核对后可计算预算。";
  else if (!result) status.textContent = "设置独立的实盘减仓红线后可计算。";
  else if (atLimit) status.textContent = "核对净值已触及实盘减仓红线。";
  else if (!(shock > 0 && shock <= 1)) status.textContent = "请输入大于 0%、不超过 100% 的情景跌幅。";
  else if (!fnum(exposure) || exposure > series.latest.nav + .005) {
    status.textContent = "填写核对日期已持有的受压市值，范围为 0 至该日净值。";
  } else if (lossShortfall > .005) status.textContent = "现有敞口承受该冲击后会越过红线，情景损失超出预算 " + realRiskCurrency(lossShortfall) + "。";
  else status.textContent = "情景下可新增敞口按核对日计算。";
}

function renderRealRiskChart() {
  const panel = by("real-risk-series");
  if (!panel?.open || realRiskView.result?.state !== "ready") return;
  const rows = realRiskView.result.rows.map(row => [row.date, row.value]);
  realRiskView.plot = drawMarketPlot(by("real-risk-chart"), rows, {axisFormat:value => fmt(value, 1)});
  showRealRiskPoint();
}

function showRealRiskPoint() {
  plotPoint(realRiskView, by("real-risk-readout"), value => fmt(value));
}

function renderRealRisk(book) {
  if (!by("real-risk-status")) return;
  const series = reconciledRiskSeries(book, portfolio.base);
  const ready = series.state === "ready";
  if (realRiskView.result?.to !== series.to || realRiskView.result?.base !== series.base) realRiskView.selected = null;
  realRiskView.result = series;
  const scope = realRiskScope();
  const {limit, shock, exposure} = realRiskFields();
  const settings = localRead(realRiskKey, {})[scope] ?? {};
  if (scope !== realRiskView.settingsKey) {
    limit.value = settings.limit ?? "";
    shock.value = settings.shock ?? 10;
  }
  if (scope !== realRiskView.settingsKey || series.to !== realRiskView.asOf) {
    exposure.value = series.to && series.to === settings.date ? settings.exposure ?? "" : "";
  }
  realRiskView.settingsKey = scope;
  realRiskView.asOf = series.to;
  exposure.disabled = !ready;
  const messages = {
    coverage:"请在组合分析确认流水覆盖区间。",
    checkpoints:"覆盖区间内需要至少两条已核对的 " + portfolio.base + " 全组合期末净值。",
    undated:"有外部出入金日期待核对。",
    flow:"请核对 " + series.date + " 的外部出入金金额及折合 " + portfolio.base + " 金额。",
    sameDay:"还缺外部出入金入账当日的已核对期末净值（" + series.dates?.slice(0, 6).join("、") + "）。",
    valuation:"请核对 " + series.date + " 的净值和出入金，扣除净流量后的净值必须大于零。",
  };
  by("real-risk-status").textContent = ready ? series.from + " – " + series.to + " · " + series.rows.length + " 条已核对净值"
    : messages[series.state];
  const current = simulationAnalysis?.before;
  const complete = current && current.validCount === current.values.length;
  const basis = complete ? attributionTimes(current,true) : [];
  by("real-risk-quote-basis").textContent = basis.length ? "当前估值 · " + basis.join(" · ") : "";
  by("real-risk-quote-basis").hidden = !basis.length;
  realRiskMetrics("real-risk-metrics", [
    ["当前持仓估值", realRiskCurrency(complete ? current.nav : null)],
    ["最新核对净值", realRiskCurrency(series.latest?.nav)],
    ["净值指数高点", ready ? fmt(series.peak.value) + " · " + series.peak.date : "—"],
    ["按当前资金折算的高点", realRiskCurrency(series.equivalentPeak)],
    ["实盘当前回撤", performancePercent(series.latest?.drawdown)],
    ["实盘观测最大回撤", performancePercent(series.maxDrawdown)],
  ]);
  by("real-risk-series").hidden = !ready;
  renderRealBudget();
  if (ready) renderRealRiskChart();
}

function initRealRisk() {
  const panel = by("real-risk-series");
  if (!panel) return;
  panel.addEventListener("toggle", renderRealRiskChart);
  const chart = by("real-risk-chart");
  bindPlot(chart, realRiskView, showRealRiskPoint);
  new ResizeObserver(renderRealRiskChart).observe(chart);
  const fields = realRiskFields();
  for (const input of Object.values(fields)) {
    input.addEventListener("input", renderRealBudget);
    input.addEventListener("change", () => {
      const key = realRiskView.settingsKey;
      const settings = Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, field.validity.valid ? numberFromInput(field.value) : null]));
      localWrite(realRiskKey, {...localRead(realRiskKey, {}), [key]:{...settings, date:realRiskView.asOf}});
    });
  }
}
