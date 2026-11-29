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

function trendReading(data, quote) {
  const rows = data?.rows ?? [];
  const settled = rows.at(-1);
  if (!settled) return {rows, values: {}, price: null, date: null, time: null, averages: new Map()};
  if (!trendCalculations.has(rows)) trendCalculations.set(rows, movingAverages(rows));
  const averages = trendCalculations.get(rows);
  // Only compare a live price in the session for which the feed verified the adjustment basis.
  const sameBasis = quote?.date === data.basisDate && quote.date >= settled[0] && quote.price > 0
    && !(quote.date === settled[0] && Number.isFinite(quote.sessionEnd) && quote.time < quote.sessionEnd - 60000);
  const trade = sameBasis && quote.date > settled[0] ? quote : null;
  const active = trade ? [...rows, [trade.date, trade.price, trade.open, trade.high, trade.low, trade.time]] : rows;
  return {rows: active, averages, values: averages.get(settled[0]), price: trade?.price ?? settled[1],
    date: trade?.date ?? settled[0], closedOn: settled[0], time: trade?.time ?? null};
}

function trendState({price, values}) {
  if (![20, 30, 50, 200].every(size => Number.isFinite(values[size]))) return "均线样本不足";
  if (price >= values[20] && price >= values[30] && values[20] >= values[30] && values[30] >= values[50] && values[50] >= values[200]) return "多头排列";
  if (price < values[20] && price < values[30] && values[20] <= values[30] && values[30] <= values[50] && values[50] <= values[200]) return "空头排列";
  if (price >= values[20] && price >= values[30] && price >= values[50]) return price >= values[200] ? "中期修复" : "反弹至中期均线";
  if (price >= values[20] || price >= values[30]) return "短线修复";
  return price >= values[200] ? "年线上方调整" : "年线下方承压";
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
  target.replaceChildren(...windows.map(size => {
    const item = document.createElement("div");
    const name = document.createElement("dt");
    const value = document.createElement("dd");
    const change = document.createElement("small");
    const average = reading.values[size];
    const gap = average > 0 ? (reading.price / average - 1) * 100 : NaN;
    item.style.setProperty("--trend-color", trendColors[size]);
    name.textContent = trendLabel(size);
    value.textContent = format(average);
    change.textContent = Number.isFinite(gap) ? percentage(gap) : "—";
    change.className = direction(gap);
    value.append(change);
    item.append(name, value);
    return item;
  }));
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
