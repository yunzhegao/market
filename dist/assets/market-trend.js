"use strict";

const trendWindows = [5, 10, 20, 30, 50, 100, 120, 200, 250];
const mainTrendWindows = [20, 30, 50, 100, 200];
const trendColors = {5:"#64748b",10:"#7950b8",20:"#087ec4",30:"#bc7916",50:"#b4498b",
  100:"#16866f",120:"#bc523f",200:"#7262d4",250:"#687b36"};
const trendSelections = new Set([20, 50, 200]);
const trendLabel = size => "MA" + size + (size === 200 ? "（年线）" : "");
const trendHistory = new Map();
const trendRequests = new Map();
const trendCalculations = new WeakMap();
const trendDatePattern = /^\d{4}-\d{2}-\d{2}$/;

function movingAverages(rows, windows = trendWindows) {
  const totals = new Map(windows.map(size => [size, 0]));
  return new Map(rows.map(([date, close], index) => [date, Object.fromEntries(windows.map(size => {
    const sum = totals.get(size) + close - (index >= size ? rows[index - size][1] : 0);
    totals.set(size, sum);
    return [size, index >= size - 1 ? sum / size : null];
  }))]));
}

function trendReading(data, quote, displayQuote=quote) {
  const rows = data?.rows ?? [];
  const settled = rows.at(-1);
  if (!settled) return {rows, values: {}, price: null, date: null, time: null, averages: new Map()};
  if (!trendCalculations.has(rows)) trendCalculations.set(rows, movingAverages(rows));
  const averages = trendCalculations.get(rows);
  // Append only verified regular-session points to the adjusted daily chart.
  const sameBasis = quote?.date === data.basisDate && quote.date >= settled[0] && quote.price > 0
    && !(quote.date === settled[0] && Number.isFinite(quote.sessionEnd) && quote.time < quote.sessionEnd - 60000);
  const trade = sameBasis && quote.date > settled[0] ? quote : null;
  const active = trade ? [...rows, [trade.date, trade.price, trade.open, trade.high, trade.low, trade.time]] : rows;
  const live = displayQuote?.date>=settled[0] && displayQuote.price>0 && Number.isFinite(displayQuote.time) ? displayQuote : null;
  const extended = ["pre","post","overnight"].includes(live?.session);
  const referenceDate = live?.referenceDate;
  const previous = !live ? settled : extended
    ? rows.findLast(row=>referenceDate ? row[0]<=referenceDate : live.session==="pre" ? row[0]<live.date : row[0]<=live.date)
    : rows.findLast(row=>row[0]<live.date);
  const previousPrice = referenceDate>settled[0] && live.previous>0 ? live.previous : previous?.[1] ?? live?.previous;
  return {rows:active,averages,values:averages.get(settled[0]),price:live?.price ?? settled[1],
    previousPrice,livePrice:live?.price ?? null,date:live?.date ?? settled[0],closedOn:settled[0],time:live?.time ?? null,live};
}

function trendState({price, values}) {
  const levels=[price,...[20,30,50,200].map(n=>values[n])];
  if (!levels.every(Number.isFinite)) return "均线样本不足";
  const [p,short,month,mid,year]=levels;
  if (Math.max(...levels)-Math.min(...levels)<=1e-10*Math.abs(p)) return "均线持平";
  if (p>short && short>month && month>mid && mid>year) return "多头排列";
  if (p<short && short<month && month<mid && mid<year) return "空头排列";
  if (p>Math.max(short,month,mid,year)) return "高于 20、30、50、200 日线";
  if (p<Math.min(short,month,mid,year)) return "低于 20、30、50、200 日线";
  if (p>Math.max(short,month,mid)) return "高于中短期均线";
  if (p<Math.min(short,month,mid)) return "低于中短期均线";
  return p>year ? "年线上方" : p<year ? "年线下方" : "位于年线";
}

function trendRange(rows, range) {
  const months = {month:1, quarter:3, half:6, year:12}[range];
  if (!months || !rows.length) return rows;
  const [year, month, day] = rows.at(-1)[0].split("-").map(Number);
  const cutoff = new Date(Date.UTC(year, month - 1 - months, 1));
  const length = new Date(Date.UTC(cutoff.getUTCFullYear(), cutoff.getUTCMonth() + 1, 0)).getUTCDate();
  cutoff.setUTCDate(Math.min(day, length));
  const date = cutoff.toISOString().slice(0, 10);
  return rows.filter(row => row[0] >= date);
}

function trendOverlays(reading, active, candle) {
  const dates = (candle ? active.filter(hasOHLC) : active).map(row => row[0]);
  return [...trendSelections].sort((a, b) => a - b).map(size => ({
    color:trendColors[size], values:dates.map(date => reading.averages.get(date)?.[size]),
  }));
}

function setTrendHistory(symbol, history) {
  const rows = history?.rows;
  if (!trendDatePattern.test(history?.basisDate ?? "") || !Array.isArray(rows) || !rows.length
    || !rows.every((row, i) => trendDatePattern.test(row[0]) && Number.isFinite(row[1]) && row[1] > 0
      && (!i || row[0] > rows[i - 1][0])) || history.basisDate < rows.at(-1)[0]) return;
  const previous = trendHistory.get(symbol);
  if (!previous || (rows.at(-1)[0] >= previous.rows.at(-1)[0] && history.basisDate >= previous.basisDate)) {
    trendHistory.set(symbol, history);
  }
}

function fetchTrendHistory(symbol, force = false) {
  if (!canFetchMarket) return Promise.resolve();
  const old = trendRequests.get(symbol);
  if (old?.pending || (!force && old?.until > Date.now())) return old.pending ?? Promise.resolve();
  const request = {until:Date.now() + 300000};
  const query = new URLSearchParams({scope:"trend", symbol});
  request.pending = fetch(api + "/api/market?" + query, {cache:"no-store", signal:AbortSignal.timeout(20000)})
    .then(async response => {
      if (!response.ok) throw new Error("趋势行情暂不可用");
      setTrendHistory(symbol, (await response.json()).history);
    })
    .catch(() => {request.until = Date.now() + 60000;})
    .finally(() => {request.pending = null;});
  trendRequests.set(symbol, request);
  return request.pending;
}

function renderTrendValues(target, reading, windows, format) {
  const table = document.createElement("table");
  table.className = "trend-comparison";
  const header = table.createTHead().insertRow();
  for (const label of ["指标","均线","前收距离","实时距离"]) {
    const cell = document.createElement("th");
    cell.scope = "col";
    cell.textContent = label;
    header.append(cell);
  }
  const body = table.createTBody();
  for (const size of windows) {
    const row = body.insertRow();
    const name = document.createElement("th");
    const average = reading.values[size];
    name.scope = "row";
    name.style.setProperty("--trend-color", trendColors[size]);
    name.textContent = trendLabel(size);
    row.append(name);
    row.insertCell().textContent = format(average);
    for (const reference of [reading.previousPrice,reading.livePrice]) {
      const gap = reference>0 && average>0 ? (reference / average - 1) * 100 : NaN;
      const cell = row.insertCell();
      cell.textContent = Number.isFinite(gap) ? percentage(gap) : "—";
      cell.className = direction(gap);
    }
  }
  target.replaceChildren(table);
}

function initTrendSwitches(target, windows, onChange) {
  for (const size of windows) {
    const label = document.createElement("label");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.dataset.trendWindow = size;
    checkbox.checked = trendSelections.has(size);
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) trendSelections.add(size);
      else trendSelections.delete(size);
      for (const peer of document.querySelectorAll('[data-trend-window="' + size + '"]')) peer.checked = checkbox.checked;
      onChange();
    });
    label.style.setProperty("--trend-color", trendColors[size]);
    label.append(checkbox, trendLabel(size));
    target.append(label);
  }
}
