"use strict";

const realRiskKey = "market-real-risk-settings-v1";
const realRiskScope = () => JSON.stringify([portfolio.name,portfolio.base])+scopeSuffix;
const realRiskView = {plot:null, selected:null, result:null, settingsKey:null, asOf:null};

function reconciledRiskSeries(book, base) {
  if(scopeFailure)return {state:"accountHistory"};
  book=monetaryView(book,base);
  const coverage = book.coverage;
  if (!coverage) return {state:"coverage"};
  const depositStart=book.flowConvention==="depositStartWithdrawalEnd";
  const checkpoints = book.entries.filter(row => row.kind === "equity" && row.currency === base
    && !row.pending && (row.amount > 0 || (depositStart && row.amount===0 && (scopeSuffix || row.date===coverage.from))) && row.date >= coverage.from && row.date <= coverage.to)
    .sort((a, b) => a.date.localeCompare(b.date));
  extendValuations(checkpoints,base);
  if (checkpoints.length < 2) return {state:"checkpoints"};
  const from = checkpoints[0].date, to = checkpoints.at(-1).date;
  const dates = new Set(checkpoints.map(row => row.date));
  const flows = new Map(), deposits = new Map();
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
    if (depositStart && direction>0) deposits.set(flow.date,(deposits.get(flow.date)??0)+converted);
  }
  if (missing.size) return {state:"sameDay", dates:[...missing].sort()};
  const rows = [{date:from, nav:checkpoints[0].amount, value:100, flow:0, drawdown:0}];
  let peak = rows[0], maxDrawdown = 0;
  for (const {date, amount:nav, source} of checkpoints.slice(1)) {
    const previous = rows.at(-1);
    const flow = flows.get(date) ?? 0;
    const incoming = deposits.get(date) ?? 0;
    const capital = previous.nav + incoming;
    const change = capital > 0 ? (nav - flow + incoming) / capital : scopeSuffix && nav===0 && flow===0 ? 1 : NaN;
    if (!(change > 0) || !fnum(change)) return {state:"valuation", date};
    const value = previous.value * change;
    if (!fnum(value) || !(value > 0)) return {state:"valuation", date};
    const point = {date, nav, flow, value,...(source?{source}:{})};
    // Equal highs and external transfers may leave a tiny rounding residual.
    const tolerance=64*Number.EPSILON*peak.value;
    if (Math.abs(point.value-peak.value)<=tolerance) point.value=peak.value;
    if (point.value >= peak.value) peak = point;
    point.drawdown = point.value / peak.value - 1;
    maxDrawdown = Math.min(maxDrawdown, point.drawdown);
    rows.push(point);
  }
  const latest = rows.at(-1);
  const match=checkpoints.at(-1).note?.match(/(?:^|[|] )exposure([A-Z]{3})=(\d+(?:\.\d+)?)$/);
  const exposureHint=latest.source==="live" ? valuationMode.mark.exposure : match && match[1]===valuationMode.native && Number(match[2])*valuationMode.scale<=latest.nav ? Number(match[2])*valuationMode.scale : null;
  return {state:"ready", base, from, to, rows, latest, peak, maxDrawdown,depositStart,exposureHint,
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

function stressScenarioDrawdowns(row,before,after,series) {
  if(!matchingValuation(before,series))return {before:null,after:null};
  const nav = before?.nav;
  const project = (value,impact) => series?.state==="ready" && nav>0 && value>0 && fnum(impact)
    ? Math.max(-1,Math.min(0,(1+series.latest.drawdown)*(value+impact)/nav-1)) : null;
  return {before:project(nav,row.before),after:project(after?.nav,row.after)};
}

function realRiskFields() {
  return Object.fromEntries(["limit","shock","exposure","add"].map(key => [key, by("real-budget-" + key)]));
}

function realRiskAssumptions(asOf) {
  const {limit, shock, exposure, add} = realRiskFields();
  if (!limit) {
    const settings = localRead(realRiskKey, {})[realRiskScope()] ?? {};
    return {limit:policyRates().limit, shock:(settings.shock ?? 10) / 100, add:settings.add ?? 0,
      exposure:asOf && settings.date === asOf ? settings.exposure : null};
  }
  const number = field => field?.validity.valid ? numberFromInput(field.value) : null;
  return {limit:policyRates().limit, shock:number(shock) / 100, exposure:number(exposure), add:number(add) ?? 0};
}

function realRiskMetrics(id, rows) {
  by(id).innerHTML = rows.map(([label,value,change]) => {
    const color = tone(change);
    return "<div><dt>" + esc(label) + "</dt><dd" + (color ? ' class="' + color + '"' : "") + ">" + esc(value) + "</dd></div>";
  }).join("");
}

function realRiskCurrency(value) {
  return fnum(value) ? fmt(value) + " " + portfolio.base : "—";
}

function renderRealRiskChart() {
  const panel = by("real-risk-series");
  if (!panel || panel.hidden || realRiskView.result?.state !== "ready") return;
  const rows = realRiskView.result.rows.map(row => [row.date, row.value]);
  realRiskView.plot = drawMarketPlot(by("real-risk-chart"), rows, {axisFormat:value => fmt(value,1),axisLabel:row => row[0].slice(5).replace("-","/")});
  showRealRiskPoint();
}

function showRealRiskPoint() {
  plotPoint(realRiskView, by("real-risk-readout"), value => fmt(value));
}

function realRiskMessage(series) {
  if(series?.state==="accountHistory")return "请补充分账户估值。";
  const messages = {
    coverage:"缺少同口径净值记录，请确认流水的覆盖区间。",
    checkpoints:"覆盖区间内需要至少两条已核对的 " + portfolio.base + " 全组合期末净值。",
    undated:"有外部出入金日期待核对。",
    flow:"请核对 " + series.date + " 的外部出入金金额及折合 " + portfolio.base + " 金额。",
    sameDay:"还缺外部出入金入账当日的已核对期末净值（" + series.dates?.slice(0,6).join("、") + "）。",
    valuation:"请核对 " + series.date + " 的净值和出入金，扣除净流量后的净值必须大于零。",
  };
  return series.state === "ready" ? series.from + " – " + series.to + " · " + series.rows.length + " 个估值点"
    : messages[series.state];
}

function syncRealBudgetFields(series, force = false) {
  const {limit, shock, exposure, add} = realRiskFields();
  if (!limit) return;
  const scope = realRiskScope();
  const settings = localRead(realRiskKey,{})[scope] ?? {};
  if (force || scope !== realRiskView.settingsKey) {
    limit.value = drawPolicy.limit;
    shock.value = Math.max(5,Math.min(25,settings.shock ?? 10));
    add.value = settings.add ?? 0;
  }
  if (force || scope !== realRiskView.settingsKey || series?.to !== realRiskView.asOf) {
    exposure.value = series?.to && series.to === settings.date ? settings.exposure ?? "" : "";
  }
  realRiskView.settingsKey = scope;
  realRiskView.asOf = series?.to;
  exposure.disabled = series?.state !== "ready";
}



function renderRealDrawdown(series) {
  const target = by("real-drawdown");
  if (!target) return;
  target.hidden = series?.state!=="ready";
  if (target.hidden) return;
  const limit=policyRates().limit;
  const depth = Math.max(0,-series.latest.drawdown);
  const remaining = limit-depth;
  const level = depth+1e-12;
  const state=level>=limit?"达到上限":level>=policyRates().reduceUpper?"减仓上沿":level>=policyRates().reduce?"减仓":level>=policyRates().stop?"停买":level>=policyRates().warning?"警戒":"未触警";
  const {warning,stop,reduce,reduceUpper} = policyRates();
  const scale = depth => Math.min(100,depth/limit*100);
  const thresholds = [
    [warning,drawPolicy.warning+"% 警戒"],[stop,drawPolicy.stop+"% 停买"],
    [reduce,drawPolicy.reduce+"–"+drawPolicy.reduceUpper+"% 减仓"],
  ].filter(([value])=>value<limit);
  const marks = thresholds.flatMap(([value])=>value===reduce && reduceUpper<limit ? [value,reduceUpper] : [value]);
  const limitLabel = (limit*100).toLocaleString("en-US",{maximumFractionDigits:2})+"% 上限";
  const style = depth>=Math.min(stop,limit) ? "drawdown-stop" : depth>=warning ? "drawdown-warning" : "";
  target.innerHTML = '<div class="section-line"><strong>回撤红线 · '+state+'</strong><span class="'+(remaining<0?"down":"")+'">'
    +(remaining<0?"超过上限 ":"距上限 ")+esc(performancePp(Math.abs(remaining)))+'</span></div>'
    +'<div class="real-drawdown-track '+style+'" role="meter" aria-label="实盘回撤占上限比例" aria-valuemin="0" aria-valuemax="100" aria-valuenow="'
    +scale(depth).toFixed(2)+'" aria-valuetext="'+esc(performancePercent(depth)+" 回撤，"+limitLabel)+'">'
    +'<span style="width:'+scale(depth)+'%"></span>'+marks.map(value=>'<i aria-hidden="true" style="left:'+scale(value)+'%"></i>').join("")+'</div>'
    +'<ul class="drawdown-thresholds">'+[...thresholds.map(([,label])=>label),limitLabel].map(label=>'<li>'+esc(label)+'</li>').join("")+'</ul>';
}

function renderRealRisk(book) {
  const status = by("real-risk-status");
  if (!status && !by("real-budget-limit")) return;
  const series = reconciledRiskSeries(book,portfolio.base);
  const ready = series.state === "ready";
  if (realRiskView.result?.to !== series.to || realRiskView.result?.base !== series.base) realRiskView.selected = null;
  realRiskView.result = series;
  if (by("real-budget-limit")) {
    syncRealBudgetFields(series);
    renderRealBudget();
  }
  if (!status) return;
  status.textContent = realRiskMessage(series);
  by("real-risk-cutoff").textContent = ready ? "截至 " + series.to + " · " + series.base : "";
  by("real-risk-metrics").hidden = !ready;
  by("real-risk-series").hidden = !ready;
  renderRealDrawdown(series);
  if (!ready) return;
  const intervalReturn = (series.latest.value / series.rows[0].value - 1) * 100;
  realRiskMetrics("real-risk-metrics", [
    ["最新估值",realRiskCurrency(series.latest.nav)],
    ["净值指数高点",fmt(series.peak.value) + " · " + series.peak.date],
    ["折算净值高点",realRiskCurrency(series.equivalentPeak)],
    ["最新估算回撤",performancePercent(series.latest.drawdown)],
    ["历史最大回撤",performancePercent(series.maxDrawdown)],
    ["区间净值收益",pctText(intervalReturn),intervalReturn],
  ]);
  renderRealRiskChart();
}

function realBudgetSettings() {
  return Object.fromEntries(Object.entries(realRiskFields()).map(([name, field]) =>
    [name,field?.validity.valid ? numberFromInput(field.value) : null]));
}

function saveRealBudgetSettings(settings) {
  return localWrite(realRiskKey,{...localRead(realRiskKey,{}),[realRiskScope()]:settings});
}

function initRealRisk() {
  const panel = by("real-risk-series");
  if (panel) {
    const chart = by("real-risk-chart");
    bindPlot(chart,realRiskView,showRealRiskPoint);
    new ResizeObserver(renderRealRiskChart).observe(chart);
  }
  for (const input of Object.values(realRiskFields()).filter(Boolean)) {
    input.addEventListener("input",renderRealBudget);
    input.addEventListener("change",() => saveRealBudgetSettings({...realBudgetSettings(),date:realRiskView.asOf}));
  }
}
