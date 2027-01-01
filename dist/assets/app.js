"use strict";

const byId = id => document.getElementById(id);
const finite = Number.isFinite;
const snapshot = window.MARKET_LIVE_SNAPSHOT;
const equityIndexNames = {DJI:"道琼斯工业平均指数",GSPC:"标准普尔500指数",NDX:"纳斯达克100指数",IXIC:"纳斯达克综合指数",RUT:"罗素2000指数"};
const focusSymbols = {SPYM:"NYSE Arca",SPY:"NYSE Arca",VOO:"NYSE Arca",QQQ:"Nasdaq",QQQM:"Nasdaq",DJI:equityIndexNames.DJI};
const focusStorageKey = "market-framework-etf";
function savedFocusSymbol() {
  try {
    const saved = localStorage.getItem(focusStorageKey);
    if (Object.hasOwn(focusSymbols,saved)) return saved;
  } catch {
    // The current visit can still switch symbols.
  }
  return "SPYM";
}
const state = {data: window.MARKET_DATA, symbol:savedFocusSymbol(), range: "day", mode: "line",
  live: snapshot?.quotes || {}, observations: snapshot?.observations || {}, context: window.MARKET_CONTEXT_SNAPSHOT || {}, checkedAt: null, sourceChecks: {}};
const sourceUrls = {
  investing: "https://www.investing.com/etfs/spdr-russell-1000-historical-data",
  cboe: "https://www.cboe.com/tradable-products/vix/",
  fred: "https://fred.stlouisfed.org/series/",
  cnn: "https://www.cnn.com/markets/fear-and-greed",
  fgscore: "https://fgscore.com/en/markets/sp500",
  edge: "https://edgeconsultancykw.com/us-market-wrap-20-november-2026/",
  treasury: "https://home.treasury.gov/resource-center/data-chart-center/interest-rates",
};
const yahooSymbols = {
  DXY:"DX-Y.NYB",GOLD:"GC=F",WTI:"CL=F",VIX:"^VIX",
  ...Object.fromEntries(Object.keys(equityIndexNames).map(key=>[key,"^"+key])),
};
const required = ["SPYM", "VIX", "FEAR", "RSP", "SPY", "IWM", "OAS", "HYG", "JNK", "KRE", "DGS10", "DXY", "GOLD", "WTI"];
const headerTime = timeZone => new Intl.DateTimeFormat("zh-CN", {
  timeZone, month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

const beijingTime = headerTime("Asia/Shanghai");
const easternHeaderTime = headerTime("America/New_York");

const eastTime = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const eastDay = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
});
const eastCalendar = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", timeZoneName: "short",
});
const scopes = {
  indices: ["VIX","SPY","RSP","IWM","QQQ",...Object.keys(equityIndexNames)],
  cross: ["HYG", "JNK", "KRE", "DXY", "GOLD", "WTI"], observations: ["OAS", "IGOAS", "DGS10", "FEAR"],
};

const indicatorNames = {
  ...equityIndexNames,
  SPYM: "SPYM", VOO:"VOO", QQQM:"QQQM", VIX: "VIX 波动率", SPY: "SPY", RSP: "RSP", IWM: "IWM", QQQ: "QQQ",
  HYG: "HYG", JNK: "JNK", KRE: "KRE", DXY: "美元指数", GOLD: "黄金期货", WTI: "WTI 原油",
  OAS: "信用利差", DGS10: "十年期美债收益率", FEAR: "恐贪指数",
  DRAWDOWN: "52 周回撤", BREADTH50: "站上 50 日线", BREADTH200: "站上 200 日线", IGOAS: "投资级债利差", VIXTERM: "VIX / VIX3M",
};
const sourceGroups = [
  ["FRED", ["OAS", "IGOAS", "DGS10"]],
  ["CNN", ["FEAR"]],
  ["市场报价", [...new Set([...Object.keys(focusSymbols),...scopes.indices,...scopes.cross])]],
  ["DeanFi", ["BREADTH50", "BREADTH200"]], ["Cboe", ["VIXTERM"]], ["SPYM 日线", ["DRAWDOWN"]],
];

function failuresLabel() {
  return sourceGroups.flatMap(([name, keys]) => {
    const missing = keys.filter(key => state.sourceChecks[key] === "failed");
    return missing.length ? [name + "（" + missing.map(key => indicatorNames[key]).join("、") + "）"] : [];
  }).join("；");
}

const focusDailyHistory = new Map();
const focusHistoryRequests = new Map();
const focusQuoteRequests = new Map();
const focusExtendedRequests = new Map();
const focusExtended = new Map();
const extendedLabels = {pre:"盘前",post:"盘后",overnight:"夜盘 · Blue Ocean ATS"};
const historical = key => {
  const saved = state.data?.series?.[key] || {rows: []};
  const recent = focusDailyHistory.get(key);
  const savedDate = last(saved.rows)?.[0] ?? "";
  const recentDate = last(recent?.rows ?? [])?.[0] ?? "";
  return recentDate>savedDate || (recentDate===savedDate && recent?.rows.length>=saved.rows.length) ? recent : saved;
};
const series = key => {
  const cached = historical(key);
  const current = state.observations[key];
  if (!current) return cached;
  const day = last(current.rows)?.[0] || "";
  const cachedDay = last(cached.rows)?.[0] || "";
  if (day !== cachedDay) return day > cachedDay ? current : cached;
  const observedTime = item => Date.parse(item.timestamp ?? item.fetchedAt) || 0;
  return observedTime(current) >= observedTime(cached) ? current : cached;
};
const liveQuote = key => {
  const quote = state.live[key];
  return quote && quote.date >= (last(historical(key).rows)?.[0] || "") ? quote : null;
};
const last = rows => rows.at(-1);
const close = rows => last(rows)?.[1];
const pct = (now, before) => finite(now) && finite(before) && before !== 0 ? (now / before - 1) * 100 : NaN;
const direction = value => value > 0 ? "up" : value < 0 ? "down" : "";
const decimal = (value, digits = 2) => finite(value) ? value.toLocaleString("en-US", {minimumFractionDigits: digits, maximumFractionDigits: digits}) : "—";
const signed = (value, digits = 2, unit = "") => finite(value) ? (value > 0 ? "+" : value < 0 ? "−" : "") + decimal(Math.abs(value), digits) + unit : "—";
const percentage = value => signed(value, 2, "%");
const percentPoints = n => signed(n, 2, " 个百分点");
const isEquityIndex = key => Object.hasOwn(equityIndexNames,key);
const focusLevel = (key,value) => finite(value) ? (isEquityIndex(key) ? decimal(value)+" 点" : "$"+decimal(value)) : "—";
const shortDate = value => value ? value.slice(5).replace("-", "/") : "—";
const previous = rows => rows.at(-2)?.[1];
const change = data => finite(data.change) ? data.change : pct(close(data.rows), previous(data.rows));
const htmlText = (id, value) => { byId(id).textContent = value; };

function sourceURL(key) {
  const source = liveQuote(key)?.source || series(key).source;
  if (source === "nasdaq") return "https://www.nasdaq.com/market-activity/etf/" + key.toLowerCase();
  const fredCode = {OAS:"BAMLH0A0HYM2", IGOAS:"BAMLC0A0CM"}[key];
  if (source === "fred" || fredCode) return sourceUrls.fred + (fredCode ?? key);
  if (source === "stooq") return "https://stooq.com/q/?s=" + encodeURIComponent(key.toLowerCase() + ".us");
  return sourceUrls[source] || "https://finance.yahoo.com/quote/" + encodeURIComponent(yahooSymbols[key] || key) + (liveQuote(key) ? "/" : "/history/");
}

function updateLink(id, key) {
  byId(id).href = sourceURL(key);
}

function ageInDays(earlier, later) {
  return (Date.parse(later) - Date.parse(earlier)) / 86400000;
}

function markMeta(id, data, suffix = "") {
  const date = last(data.rows)?.[0];
  const target = byId(id);
  target.textContent = date ? shortDate(date) + (suffix ? " · " + suffix : "") : "暂无数据";
  target.title = date ? date + (data.timestamp ? " · " + beijingTime.format(new Date(data.timestamp)) + " 北京时间" : "") : "";
}

function observationFallback(key, date) {
  if (state.sourceChecks[key] !== "failed") return "";
  return date ? "沿用 " + shortDate(date) + " 数据" : "暂无数据";
}

function chip(id, label, tone = "") {
  htmlText(id, label);
  byId(id).dataset.tone = tone;
}

function highlight(id, label, value) {
  const node = byId(id);
  node.textContent = label;
  node.classList.toggle("up", value > 0);
  node.classList.toggle("down", value < 0);
}

function monthRows(rows) {
  const end = last(rows)?.[0];
  return end ? rows.filter(r => ageInDays(r[0], end) <= 30) : [];
}

function marketChange(key) {
  const quote = liveQuote(key);
  if (!quote) return change(series(key));
  return pct(quote.price, previousClose(key, quote));
}

function previousClose(key, quote) {
  if (finite(quote.previous) && quote.previous > 0) return quote.previous;
  return historical(key).rows.findLast(row=>row[0]<quote.date || (row[0]===quote.date && ["post","overnight"].includes(quote.session)))?.[1];
}

function easternTimestamp(time, compact = false) {
  const {year, month, day, timeZoneName} = Object.fromEntries(eastCalendar.formatToParts(time)
    .map(({type, value}) => [type, value]));
  const date = compact ? month + "/" + day : year + "-" + month + "-" + day;
  return date + " " + eastTime.format(time) + " " + timeZoneName;
}

function observedAt(date, time) {
  if (finite(time) && time > 0) return String(time);
  return /^\d{4}-\d{2}-\d{2}$/.test(date || "") ? date : "";
}

function dataAge(value, now = Date.now()) {
  const session = liveQuote(state.symbol) ?? liveQuote("SPYM");
  if (!session || !finite(session.sessionStart) || !finite(session.sessionEnd)
    || now < session.sessionStart || now >= session.sessionEnd) return "";
  const minutes = Math.floor((now - Number(value)) / 60000);
  if (!finite(minutes) || minutes < 0 || minutes > 90) return "";
  return minutes < 1 ? "刚刚" : minutes + " 分钟前";
}

function setAge(node, date, time) {
  const observed = observedAt(date,time);
  const text = dataAge(observed);
  node.dataset.observed = observed;
  node.textContent = text;
  node.hidden = !text;
}

function refreshAges() {
  const now = Date.now();
  for (const node of document.querySelectorAll("[data-observed]")) {
    const age = dataAge(node.dataset.observed,now);
    if (node.textContent !== age) node.textContent = age;
    node.hidden = !age;
  }
}

function regularQuoteLabel(quote) {
  if (Object.hasOwn(extendedLabels,quote.session)) return extendedLabels[quote.session];
  if (!finite(quote.sessionEnd)) return "常规时段报价";
  return quote.time >= quote.sessionEnd - 60000 ? "正式收盘" : "常规盘中";
}

function latestFocusQuote(symbol,regular=liveQuote(symbol)) {
  const extended = focusExtended.get(symbol);
  return extended && extended.time>(regular?.time ?? 0)
    && extended.date>=(last(historical(symbol).rows)?.[0] ?? "") ? extended : regular;
}

function quoteTime(quote) {
  return easternTimestamp(quote.time, true) + " · " + regularQuoteLabel(quote);
}

function renderQuote() {
  const {symbol} = state;
  const trigger = byId("quote-symbol");
  trigger.dataset.indicator = symbol;
  trigger.textContent = symbol;
  const detail = byId("quote-detail");
  detail.dataset.indicator = symbol;
  detail.setAttribute("aria-label","查看详情 · "+symbol);
  htmlText("quote-exchange",focusSymbols[symbol]);
  for (const button of document.querySelectorAll("[data-quote-symbol]")) {
    button.setAttribute("aria-pressed",String(button.dataset.quoteSymbol===symbol));
  }
  htmlText("history-title",symbol+" 行情明细");
  htmlText("spym-link",symbol+" 行情来源");
  const data = historical(symbol);
  const {rows} = data;
  const point = last(rows);
  const regular = liveQuote(symbol);
  const quote = latestFocusQuote(symbol,regular);
  const latest = quote?.price ?? point?.[1];
  const before = quote ? previousClose(symbol, quote) : previous(rows);
  const correspondingClose = !regular || regular.date===point?.[0] ? point : null;
  const index = isEquityIndex(symbol);
  byId("spym-price").innerHTML = !finite(latest) ? "—" : index
    ? decimal(latest)+'<span class="quote-unit">点</span>'
    : '<span class="currency">$</span>'+decimal(latest);
  const daily = pct(latest,before);
  const delta = latest - before;
  highlight("spym-move", finite(daily) ? percentage(daily) + (finite(delta) ? "（" + signed(delta,2,index ? " 点" : "") + "）" : "") : "—", daily);
  const stage = quote ? regularQuoteLabel(quote) : "";
  htmlText("spym-date", quote ? easternTimestamp(quote.time) + " · " + stage
    : point ? point[0] + " 美东正式收盘" : "暂无报价");
  setAge(byId("spym-age"), quote?.date ?? point?.[0], quote?.time);
  htmlText("spym-prev", decimal(before));
  htmlText("spym-open",decimal(correspondingClose?.[2] ?? regular?.open));
  const high = correspondingClose?.[3] ?? regular?.high;
  const low = correspondingClose?.[4] ?? regular?.low;
  htmlText("spym-span", finite(low) && finite(high) ? decimal(low) + " / " + decimal(high) : "—");
  const month = monthRows(withDailyQuote(rows, regular));
  const monthly = month.length > 1 ? pct(regular?.price ?? point?.[1], month[0][1]) : NaN;
  highlight("spym-month", percentage(monthly), monthly);
  updateLink("spym-link", symbol);
}

function rollingHigh(rows, date) {
  const cutoff = new Date(Date.parse(date) - 364 * 86400000).toISOString().slice(0, 10);
  if (ageInDays(cutoff, rows[0][0]) > 7) return null;
  return rows.reduce((high, row) => row[0] >= cutoff && row[0] <= date && (!high || row[1] >= high[1]) ? row : high, null);
}

function focusDrawdown() {
  const {symbol} = state;
  const candidates = [historical(symbol),state.data?.series?.[symbol],
    symbol==="SPYM" ? state.context.DRAWDOWN : null].filter(data=>data?.rows.length);
  const dateOf = data => last(data.rows)[0];
  candidates.sort((a,b)=>dateOf(b).localeCompare(dateOf(a)) || b.rows.length-a.rows.length);
  const quote = liveQuote(symbol);
  const baseline = candidates.find(data=>ageInDays(dateOf(data),quote?.date ?? dateOf(data))<=7
    && rollingHigh(data.rows,quote?.date ?? dateOf(data)));
  if (!baseline) return {rows:[],value:NaN};
  const {rows,source} = baseline;
  const settled = last(rows);
  const live = quote && (quote.date > settled[0] || (quote.date === settled[0] && finite(quote.sessionEnd) && quote.time >= quote.sessionEnd - 60000))
    ? quote : null;
  const date = live?.date ?? settled[0];
  const price = live?.price ?? settled[1];
  const high = rollingHigh(rows, date);
  return {rows, source, date, price, high, time: live?.time, value: high ? Math.min(0, pct(price, high[1])) : NaN};
}

function renderContext() {
  const {value,price,high,date,rows} = focusDrawdown();
  let label=percentage(value);
  if (value===0 && high) {
    const previousHigh=rollingHigh(rows.filter(r=>r[0]<date),date);
    if (price>high[1]) label="高于收盘高点";
    else if (high[0]===date && previousHigh && price>previousHigh[1]) label="收盘新高";
    else label="位于收盘高点";
  }
  highlight("spym-drawdown",label,value);
  for (const size of [50, 200]) {
    const data = state.context["BREADTH" + size];
    const rows = data?.rows || [];
    const current = last(rows);
    htmlText("breadth" + size + "-value", finite(current?.[1]) ? decimal(current[1]) + "%" : "—");
    htmlText("breadth" + size + "-date", current ? shortDate(current[0]) + " 美东" : "");
    if (size !== 50) continue;
    const move = current?.[1] - rows.at(-6)?.[1];
    highlight("breadth50-move", finite(move) ? "5 日 " + percentPoints(move) : "", move);
    setAge(byId("breadth-age"), current?.[0], Date.parse(data?.timestamp));
    spark("breadth-spark", rows, "标普 500 · 站上 50 日线", n => decimal(n) + "%", "var(--chart-line)");
  }
  const term = last(state.context.VIXTERM?.rows || []);
  const valueRatio = term?.[1];
  const structure = !finite(valueRatio) ? "" : Math.abs(valueRatio - 1) <= .005 ? "近持平" : valueRatio > 1 ? "倒挂" : "远月较高";
  htmlText("vix-term-value", decimal(valueRatio, 3));
  htmlText("vix-term-date", term ? shortDate(term[0]) + " 收盘 · " + structure : "");
}

let contextRequestedAt = -Infinity;

async function refreshContext(force) {
  const now = Date.now();
  if (!force && now - contextRequestedAt < 300000) return;
  contextRequestedAt = now;
  const values = await (async () => {
    const response = await fetch(api + "/api/market?scope=context", {cache: "no-store", signal: AbortSignal.timeout(25000)});
    return response.ok ? (await response.json()).context : null;
  })().catch(() => null);
  for (const key of ["DRAWDOWN", "BREADTH50", "BREADTH200", "VIXTERM"]) {
    const next = values?.[key];
    const saved = state.context[key];
    const end = last(next?.rows || []);
    const valid = end && /^\d{4}-\d{2}-\d{2}$/.test(end[0]) && finite(end[1]);
    const savedDate = last(saved?.rows || [])?.[0] || "";
    const hasNewerTimestamp = !saved?.timestamp || Date.parse(next?.timestamp) >= Date.parse(saved.timestamp);
    if (valid && (end[0] > savedDate || (end[0] === savedDate && hasNewerTimestamp))) {
      state.context[key] = next;
      state.sourceChecks[key] = "ok";
    } else {
      state.sourceChecks[key] = valid && end[0] === savedDate ? "ok" : "failed";
    }
  }
  renderContext();
  renderStatus();
}

function withDailyQuote(rows, quote) {
  const latest = last(rows);
  if (!quote || !finite(quote.price) || !finite(quote.time) || quote.date < (latest?.[0] || "")) return rows;
  if (latest?.[0] === quote.date && finite(quote.sessionEnd)
      && quote.time < quote.sessionEnd - 60000 && Date.now() >= quote.sessionEnd) return rows;
  const today = latest?.[0] === quote.date ? latest : [];
  const trades = (quote.bars || []).filter(row => eastDay.format(row[0]) === quote.date);
  const prices = trades.flatMap(row => row.slice(1, 5).filter(finite));
  const open = quote.open ?? trades[0]?.[2] ?? today[2];
  const highs = [quote.high, today[3], ...prices].filter(finite);
  const lows = [quote.low, today[4], ...prices].filter(finite);
  const row = [quote.date, quote.price, open ?? null,
    highs.length ? Math.max(quote.price, open ?? quote.price, ...highs) : null,
    lows.length ? Math.min(quote.price, open ?? quote.price, ...lows) : null, quote.time];
  return [...rows.filter(item => item[0] < quote.date), row];
}

const fiveDayData = new Map();
const fiveDayRequests = new Map();

const sessionOffset = key => key === "GOLD" || key === "WTI" ? 6 * 3600000 : 0;

function mergedFiveDayRows(key, quote) {
  const chart = fiveDayData.get(key);
  if (!chart) return [];
  if (!quote || !finite(quote.time) || !finite(quote.price) || quote.time < chart.asOf) return chart.rows;
  const span = 300000;
  const bucket = Math.floor(quote.time / span) * span;
  const lastBar = last(chart.rows);
  if (bucket < lastBar[0]) return chart.rows;
  const bars = (quote.bars || []).filter(row => row[0] >= bucket && row[0] <= quote.time && hasOHLC(row));
  if (bucket === lastBar[0] && hasOHLC(lastBar)) bars.unshift(lastBar);
  const samples = bars.flatMap(row => row.slice(1, 5));
  const bar = bars.length
    ? [bucket, quote.price, bars[0][2], Math.max(quote.price, ...samples), Math.min(quote.price, ...samples), quote.time]
    : [bucket, quote.price, null, null, null, quote.time];
  const rows = [...chart.rows.filter(row => row[0] < bucket), bar];
  const days = rows.map(row => eastDay.format(row[0] + sessionOffset(key)));
  const start = [...new Set(days)].slice(-5)[0];
  return rows.slice(days.indexOf(start));
}

function fetchFiveDays(key) {
  if (!canFetchMarket) return Promise.resolve();
  const pending = fiveDayRequests.get(key);
  if (pending) return pending;
  const request = (async () => {
    const response = await fetch(api + "/api/market?scope=chart5&key=" + encodeURIComponent(key),
      {cache: "no-store", signal: AbortSignal.timeout(20000)});
    if (!response.ok) return;
    const {chart} = await response.json();
    if (!Array.isArray(chart?.rows) || !chart.rows.length || !finite(chart.asOf)
        || !chart.rows.every(row => Array.isArray(row) && finite(row[0]) && finite(row[1]))) return;
    if (chart.asOf >= (fiveDayData.get(key)?.asOf || 0)) fiveDayData.set(key, chart);
  })().catch(() => {}).finally(() => fiveDayRequests.delete(key));
  fiveDayRequests.set(key, request);
  return request;
}

async function refreshFiveDayChart(symbol=state.symbol) {
  const request = fetchFiveDays(symbol);
  if (state.symbol===symbol && state.range==="5") renderChart();
  await request;
  if (state.symbol===symbol && state.range==="5") renderChart();
}

function fetchFocusQuote(symbol) {
  if (focusQuoteRequests.has(symbol)) return focusQuoteRequests.get(symbol);
  const query = new URLSearchParams({scope:"spym",key:symbol});
  const request = fetch(api+"/api/market?"+query,{cache:"no-store",signal:AbortSignal.timeout(20000)})
    .then(async response=>{
      if (!response.ok) return "failed";
      const payload = await response.json();
      return recordCheck(symbol,payload.quotes?.[symbol],null,payload.checkedAt ?? new Date().toISOString());
    })
    .catch(()=>"failed")
    .finally(()=>focusQuoteRequests.delete(symbol));
  focusQuoteRequests.set(symbol,request);
  return request;
}

function fetchFocusExtended(symbol) {
  if (!Object.hasOwn(focusSymbols,symbol) || isEquityIndex(symbol)) return Promise.resolve();
  if (focusExtendedRequests.has(symbol)) return focusExtendedRequests.get(symbol);
  const query = new URLSearchParams({scope:"extended",symbol});
  const request = fetch(api+"/api/market?"+query,{cache:"no-store",signal:AbortSignal.timeout(20000)})
    .then(async response=>{
      if (!response.ok) return;
      const {symbol:key,quote} = await response.json();
      const saved = focusExtended.get(symbol);
      if (key!==symbol || !(quote?.price>0) || !finite(quote.price) || !finite(quote.time)
        || quote.time>Date.now()+60000 || quote.date!==eastDay.format(quote.time)
        || !Object.hasOwn(extendedLabels,quote.session) || !["yahoo","yahoo-boats"].includes(quote.source)
        || quote.time<(saved?.time ?? 0)) return;
      if (quote.time===saved?.time && quote.price===saved.price && quote.previous===saved.previous
        && quote.referenceDate===saved.referenceDate && quote.session===saved.session) return;
      focusExtended.set(symbol,quote);
      if (symbol===state.symbol) {renderQuote();renderChart();}
      document.dispatchEvent(new CustomEvent("framework-extended",{detail:symbol}));
    }).catch(()=>{}).finally(()=>focusExtendedRequests.delete(symbol));
  focusExtendedRequests.set(symbol,request);
  return request;
}

function fetchFocusHistory(symbol,force) {
  const date = eastDay.format(Date.now());
  const previous = focusHistoryRequests.get(symbol);
  if (previous?.pending) return previous.pending;
  if (!force && previous?.date===date) return null;
  const query = new URLSearchParams({scope:"detail",key:symbol});
  const request = {date:null};
  request.pending = fetch(api+"/api/market?"+query,{cache:"no-store",signal:AbortSignal.timeout(20000)})
    .then(async response=>{
      if (!response.ok) return null;
      const {key,detail} = await response.json();
      if (key!==symbol) return null;
      if (validDailyRows(detail?.history?.rows,true) && detail.history.rows.length) {
        const existing = focusDailyHistory.get(symbol);
        if (!existing || last(detail.history.rows)[0]>=last(existing.rows)[0]) focusDailyHistory.set(symbol,detail.history);
        request.date = date;
      }
      return acceptQuote(detail?.quote) ? recordCheck(symbol,detail.quote,null,new Date().toISOString()) : null;
    })
    .catch(()=>null)
    .finally(()=>{
      request.pending = null;
    });
  focusHistoryRequests.set(symbol,request);
  return request.pending;
}

async function refreshFocusSymbol(symbol, force=false) {
  const history = fetchFocusHistory(symbol,force);
  const repaint = () => { if (symbol===state.symbol) render(); };
  const quote = (history ?? Promise.resolve(null)).then(status=>status==="ok" ? status : fetchFocusQuote(symbol))
    .then(status=>{
      state.sourceChecks[symbol] = status;
      repaint();
    });
  const trend = fetchTrendHistory(symbol,force).then(repaint);
  const extended = fetchFocusExtended(symbol);
  const five = state.range==="5" ? refreshFiveDayChart(symbol) : null;
  if (symbol===state.symbol) renderChart();
  await Promise.all([quote,trend,five,extended]);
}

function dateLabel(row) {
  return typeof row[0] === "number" ? eastTime.format(row[0]) : shortDate(row[0]);
}

function pointTimestamp(row, dailyLabel = "美东交易日") {
  const time = finite(row[5]) ? row[5] : row[0];
  if (finite(time)) return easternTimestamp(time);
  return row[0] + " · " + dailyLabel;
}

const focusChart = {plot: null, selected: null};

function drawPlot(target,rows,options = {}) {
  return drawMarketPlot(target,rows,{
    ...options, axisFormat:options.axisFormat ?? (n=>decimal(n,1)), axisLabel:dateLabel,
    pointLabel:row=>pointTimestamp(row,options.dailyLabel),
    sessionDay:options.sessions ? row=>eastDay.format(row[0]+(options.dayOffset ?? 0)) : undefined, sessionLabel:shortDate,
  });
}

function showFocusPoint() {
  plotPoint(focusChart,byId("chart-readout"),value=>focusLevel(state.symbol,value));
}

function renderChart() {
  const {symbol} = state;
  const quote = liveQuote(symbol);
  const trend = trendReading(trendHistory.get(symbol),quote,latestFocusQuote(symbol,quote));
  const adjusted = trend.rows.length > 0;
  const rows = adjusted ? trend.rows : withDailyQuote(historical(symbol).rows, quote);
  const intraday = state.range === "day";
  const sessions = state.range === "5";
  const active = intraday ? quote?.bars || [] : sessions ? mergedFiveDayRows(symbol, quote) : trendRange(rows, state.range);
  const candleButton = document.querySelector('[data-mode="candle"]');
  const loading = sessions && fiveDayRequests.has(symbol);
  candleButton.disabled = !loading && !active.some(hasOHLC);
  if (active.length && candleButton.disabled && state.mode === "candle") {
    state.mode = "line";
    candleButton.setAttribute("aria-pressed", "false");
    document.querySelector('[data-mode="line"]').setAttribute("aria-pressed", "true");
  }
  const base = intraday && quote ? previousClose(symbol, quote) : null;
  const daily = !intraday && !sessions;
  byId("spym-trend-switches").hidden = !daily || !adjusted;
  const index = isEquityIndex(symbol);
  const price = value => focusLevel(symbol,value);
  renderTrendValues(byId("spym-trend-values"), trend, mainTrendWindows, price);
  if (byId("history").open) renderTrendValues(byId("history-trend-values"), trend, trendWindows, price);
  const trendDate = !trend.closedOn ? "等待复权日线" : (trend.live ? easternTimestamp(trend.live.time,true)+" · "+regularQuoteLabel(trend.live)+" · " : "")
    +"均线截至 "+trend.closedOn+" 美东收盘";
  htmlText("spym-trend-state","趋势 · " + trendState(trend));
  htmlText("spym-trend-date", trendDate);
  htmlText("history-trend-note",trendDate+"。前收和最新报价分别除以同一均线后减一。");
  htmlText("chart-unit", intraday ? "美东时间 · 常规交易 · " + (finite(base) ? "颜色对比前收，虚线为前收" : "颜色对比前一观测值")
    : sessions ? "美东时间 · 最近 5 个交易日 · 5 分钟"
    : adjusted ? (index ? "指数点位 · 日线 SMA" : "USD · 分红和拆股复权 · 日线 SMA")
    : (index ? "指数点位 · 日线快照" : "USD · 未复权日线快照") + (active.length ? " · " + active[0][0] + " – " + active.at(-1)[0] : ""));
  const awaiting = Boolean(focusHistoryRequests.get(symbol)?.pending || focusQuoteRequests.has(symbol));
  htmlText("chart-empty", sessions ? (loading ? "正在读取 5 日分时…" : "5 日分时暂不可用。")
    : intraday ? awaiting ? "正在获取 "+symbol+" 分时行情…" : "分时数据暂不可用，可查看日线。" : "此区间暂无行情。");
  const target = byId("price-chart");
  focusChart.plot = drawPlot(target, active, {
    candle: state.mode === "candle", base, sessions, axisWidth:index ? 62 : undefined,
    history: daily ? rows : active,
    overlays: daily && adjusted ? trendOverlays(trend, active, state.mode === "candle") : [],
  });
  const opensDetail = Boolean(focusChart.plot);
  target.setAttribute("aria-label",symbol+" 价格图，左右方向键查看点位"+(opensDetail ? "，按 Enter 键打开详情" : ""));
  target.setAttribute("aria-haspopup",opensDetail ? "dialog" : "false");
  byId("chart-empty").hidden = Boolean(focusChart.plot);
  showFocusPoint();
  renderTable(active);
}

function renderTable(rows) {
  const entries = [...rows].reverse().map(([date, end, start, high, low, timestamp]) => {
    const cells = [start, high, low, end].map(n => '<td>' + decimal(n) + '</td>').join("");
    const at = finite(timestamp) ? timestamp : date;
    return '<tr><th scope="row">' + (finite(at) ? easternTimestamp(at) : date) + '</th>' + cells + '</tr>';
  }).join("");
  byId("history-table").innerHTML = '<table class="history-table" aria-label="'+state.symbol+' 行情数据"><thead><tr><th scope="col">美东时间</th><th scope="col">开盘</th><th scope="col">最高</th><th scope="col">最低</th><th scope="col">收盘</th></tr></thead><tbody>'
    + (entries || '<tr><td colspan="5">暂无数据</td></tr>') + '</tbody></table>';
}

const sparkData = new Map();
const sparkViewBox = {width:260,height:57,left:4,right:202,top:6,bottom:51};
const sparkDotPosition = ([x,y]) => "left:"+x/sparkViewBox.width*100+"%;top:"+y/sparkViewBox.height*100+"%";

const sparkReferences = {
  "vix-spark":[[20,"20 · 波动升温参考"],[30,"30 · 高波动参考"]],
  "fear-spark":[[25,"25 · 恐惧参考"],[50,"50 · 中性参考"],[75,"75 · 贪婪参考"]],
  "breadth-spark":[[50,"50% · 半数成分股"]],
  "credit-spark":[[3.5,"350 bp · 利差偏宽参考"],[4,"400 bp · 利差走阔参考"],[5,"500 bp · 信用承压参考"]],
};

// Keep the mini charts comparable across dates. Only the two unbounded
// indicators need wider scales, and only when a reading is outside the usual range.
function sparkScale(id,values,top,bottom) {
  const {height} = sparkViewBox;
  const factor = id==="credit-spark" ? 100 : 1;
  let ticks = [0,25,50,75,100];
  if (id==="vix-spark" || id==="credit-spark") {
    const credit = id==="credit-spark";
    const min = Math.min(credit ? 300 : 0, Math.min(...values)*factor);
    const max = Math.max(credit ? 500 : 40, Math.max(...values)*factor);
    let step = credit ? 50 : 10;
    // Expand in round units. Limit grid density on narrow cards.
    while (Math.ceil(max/step)-Math.floor(min/step)>6) step*=2;
    const start = Math.floor(min/step);
    ticks = Array.from({length:Math.max(5,Math.ceil(max/step)-start+1)},(_,i)=>(start+i)*step);
  }
  const low = ticks[0]/factor, high = ticks.at(-1)/factor;
  const y = value => bottom-(value-low)*(bottom-top)/(high-low);
  const minHeight = Math.max(4.25, .82*(ticks.length-1)*height/(bottom-top));
  return {ticks,factor,y,minHeight};
}

function spark(id, rows, caption, format, color) {
  const target = byId(id);
  const points = rows.filter(row => finite(row[1])).slice(-20);
  const existing = sparkData.get(target);
  if (existing?.points.length === points.length && points.every((row,i) =>
    row[0] === existing.points[i][0] && row[1] === existing.points[i][1] && row[5] === existing.points[i][5])) return;
  sparkData.set(target,{points,format});
  if (points.length<2) {
    target.title = "";
    target.innerHTML = '<span class="spark-empty">历史点位不足</span>';
    return;
  }
  const {width,height,left,right,top,bottom} = sparkViewBox;
  const values = points.map(row=>row[1]);
  const {ticks,factor,y,minHeight} = sparkScale(id,values,top,bottom);
  const coords = values.map((value,i)=>[left+i*(right-left)/(values.length-1),y(value)]);
  const profile = coords.map(c=>c.map(x=>x.toFixed(2)).join(",")).join(" ");
  const references = sparkReferences[id] ?? [];
  const spacing = ';min-height:'+minHeight.toFixed(2)+'rem';
  const levels = ticks.map(tick=>({pos:y(tick/factor),label:String(tick)+(id==="breadth-spark" ? "%" : "")}));
  const axis = levels.map(({pos,label})=>'<span class="spark-axis-label spark-axis-reference" style="left:'
    +((right+5)/width*100)+'%;top:'+pos/height*100+'%">'+label+'</span>').join("");
  const lines = levels.map(({pos})=>'<path d="M'+left+','+pos.toFixed(2)+'H'+right
    +'" stroke="var(--line)" fill="none" vector-effect="non-scaling-stroke"/>').join("");
  const legend = references.length ? '<span class="spark-references">'+references.map(([,label])=>'<span>'+label+'</span>').join("")+'</span>' : "";
  target.innerHTML = '<span class="spark-graph" style="--spark-color:'+color+spacing+'" aria-hidden="true"><svg viewBox="0 0 '+width+' '+height
    +'" preserveAspectRatio="none">'+lines+'<polyline points="'+profile+'" stroke="'+color
    +'" stroke-width="1.8" vector-effect="non-scaling-stroke" fill="none" stroke-linejoin="round"/><line data-spark-guide y1="'+top
    +'" y2="'+bottom+'" stroke="var(--chart-guide)" vector-effect="non-scaling-stroke" stroke-dasharray="3 2" visibility="hidden"/></svg>'
    +axis+'<span class="spark-dot" data-spark-dot style="'+sparkDotPosition(last(coords))+'"></span></span>'
    +'<span class="spark-caption"><span>'+caption+'</span><span>'+shortDate(points[0][0])+'–'+shortDate(last(points)[0])+'</span></span>'+legend;
  target.title = references.map(([,label])=>label).join(" / ");
  sparkData.get(target).coords = coords;
}

function vixBand(value) {
  if (!finite(value)) return ["暂无数据"];
  if (value >= 40) return ["极端恐慌", "alert"];
  if (value >= 30) return ["恐慌", "alert"];
  if (value >= 25) return ["明显紧张", "warm"];
  if (value >= 18) return ["波动升温", "warm"];
  return ["相对平静", "calm"];
}

function fearBand(value) {
  if (!finite(value)) return ["暂无数据"];
  if (value < 25) return ["极度恐惧", "alert"];
  if (value < 45) return ["恐惧", "warm"];
  if (value <= 55) return ["中性"];
  if (value < 75) return ["贪婪", "calm"];
  return ["极度贪婪", "warm"];
}

const metricMarkup = new Map();

function updateMetricButtons(id, markup) {
  if (metricMarkup.get(id) === markup) return;
  metricMarkup.set(id, markup);
  const target = byId(id);
  const focused = target.contains(document.activeElement) ? document.activeElement.dataset.indicator : null;
  target.innerHTML = markup;
  if (focused) target.querySelector('[data-indicator="' + focused + '"]')?.focus({preventScroll:true});
}

function metricList(id, keys, commonDate, compact = false) {
  const markup = keys.map(key => {
    const data = series(key);
    const live = liveQuote(key);
    const value = marketChange(key);
    const date = live?.date ?? last(data.rows)?.[0];
    const stamp = live ? quoteTime(live) : shortDate(date);
    const note = !compact && date !== commonDate && date ? " <small>" + stamp + "</small>" : "";
    const title = compact && date ? ' title="' + stamp + '"' : "";
    return '<button class="indicator-trigger metric-button" type="button" data-indicator="' + key + '" aria-haspopup="dialog"' + title + '>' + '<span>' + key + '</span><strong class="' + direction(value) + '">' + percentage(value) + '</strong>' + note + '</button>';
  }).join("");
  updateMetricButtons(id, markup);
}

function renderSignals() {
  const vix = series("VIX");
  const vixLive = liveQuote("VIX");
  const volatility = vixLive?.price ?? close(vix.rows);
  const vixMove = volatility - (vixLive ? previousClose("VIX", vixLive) : previous(vix.rows));
  htmlText("vix-value", decimal(volatility));
  chip("vix-band", ...vixBand(volatility));
  const vixSuffix = finite(vixMove) ? signed(vixMove, 2, " 点") : "";
  if (vixLive) htmlText("vix-meta", quoteTime(vixLive) + (vixSuffix ? " · " + vixSuffix : ""));
  else markMeta("vix-meta", vix, vixSuffix);
  setAge(byId("vix-age"), vixLive?.date ?? last(vix.rows)?.[0], vixLive?.time);
  spark("vix-spark", withQuote(vix.rows, vixLive), "VIX · 点", n => decimal(n) + " 点", "var(--down)");

  const vixClosed = historical("VIX").rows;
  const vixBase = vixClosed.filter(row => row[0] < (vixLive?.date ?? last(vixClosed)?.[0])).at(-5)?.[1];
  htmlText("vix-five", "5 日 " + signed(volatility - vixBase, 2, " 点"));

  const fear = series("FEAR");
  const mood = close(fear.rows);
  const fearMove = mood - (fear.previous ?? previous(fear.rows));
  htmlText("fear-value", decimal(mood, 0));
  chip("fear-band", ...fearBand(mood));
  const fearSuffix = finite(fearMove) ? signed(fearMove, 0, " 点") : "";
  if (finite(Date.parse(fear.timestamp))) htmlText("fear-meta", easternTimestamp(Date.parse(fear.timestamp), true) + (fearSuffix ? " · " + fearSuffix : ""));
  else markMeta("fear-meta", fear, fearSuffix);
  const fearTime = Date.parse(fear.timestamp);
  setAge(byId("fear-age"), last(fear.rows)?.[0], fearTime);
  const fearPoints = finite(fearTime) ? withQuote(fear.rows, {date: last(fear.rows)?.[0], price: mood, time: fearTime}) : fear.rows;
  spark("fear-spark", fearPoints, "恐贪 · 0–100", n => decimal(n, 1) + " 分", "var(--down)");

  htmlText("fear-changes", "5 日 " + signed(mood - fear.rows.at(-6)?.[1], 1, " 点")
    + " · 20 日 " + signed(mood - fear.rows.at(-21)?.[1], 1, " 点"));

  const rsp = series("RSP");
  const spy = series("SPY");
  const spyByDate = new Map(spy.rows.map(row => [row[0], row[1]]));
  const ratio = rsp.rows.filter(row => spyByDate.get(row[0]) > 0).map(row => [row[0], row[1] / spyByDate.get(row[0])]);
  const rspLive = liveQuote("RSP");
  const spyLive = liveQuote("SPY");
  const matched = rspLive && spyLive && rspLive.date === spyLive.date && Math.abs(rspLive.time - spyLive.time) <= 900000;
  const liveRatio = matched ? {...rspLive, price: rspLive.price / spyLive.price, time: Math.min(rspLive.time, spyLive.time)} : null;
  const before = matched ? previousClose("RSP", rspLive) / previousClose("SPY", spyLive) : null;
  const breadth = matched ? pct(liveRatio.price, before) : pct(close(ratio), previous(ratio));
  highlight("breadth-ratio", percentage(breadth), breadth);
  htmlText("breadth-ratio-date", matched ? shortDate(liveRatio.date) + " 美东" : last(ratio) ? shortDate(last(ratio)[0]) + " 收盘" : "");
  metricList("breadth-rows", ["RSP", "SPY", "IWM"], liveRatio?.date ?? last(ratio)?.[0]);

  const credit = series("OAS");
  const spread = close(credit.rows) * 100;

  const recent = spread - credit.rows.at(-6)?.[1] * 100;
  const monthly = spread - credit.rows.at(-21)?.[1] * 100;
  const ig = last(series("IGOAS").rows);
  htmlText("ig-credit-value", ig ? decimal(ig[1] * 100, 0) + " bp" : "—");
  htmlText("ig-credit-date", ig ? shortDate(ig[0]) : "");
  htmlText("credit-value", decimal(spread, 0));
  const shortTrend = !finite(recent) ? "" : recent >= 5 ? "短期走阔" : recent <= -5 ? "短期收窄" : "短期企稳";
  const middleTrend = !finite(monthly) ? "" : monthly >= 10 ? "中期走阔" : monthly <= -10 ? "中期收窄" : "中期平稳";
  chip("credit-band",[shortTrend,middleTrend].filter(Boolean).join(" · "),recent >= 5 || monthly >= 10 ? "warm" : "");
  byId("credit-band").title = "短期按 5 个观测日及 5 bp 划分，中期按 20 个观测日及 10 bp 划分。";
  markMeta("credit-meta", credit, "5 日 " + signed(recent, 0, " bp") + " · 20 日 " + signed(monthly, 0, " bp"));
  setAge(byId("credit-age"), last(credit.rows)?.[0]);
  const creditFallback = byId("credit-fallback");
  creditFallback.textContent = observationFallback("OAS", last(credit.rows)?.[0]);
  creditFallback.hidden = !creditFallback.textContent;
  spark("credit-spark", credit.rows, "高收益债利差 · bp", n => decimal(n * 100, 0) + " bp", "var(--warm)");
  metricList("credit-rows", ["HYG", "JNK", "KRE"], last(credit.rows)?.[0], true);

  renderMarketRows("cross-rows", [["DGS10", "10年美债", "%"], ["DXY", "美元指数", ""], ["GOLD", "黄金期货", ""], ["WTI", "WTI原油", ""]]);
  renderMarketRows("bench-rows",Object.entries(equityIndexNames).map(([key,name])=>[key,name," 点"]));
}

function withQuote(rows, quote) {
  return quote ? [...rows.filter(row => row[0] < quote.date), [quote.date, quote.price, null, null, null, quote.time]] : rows;
}

function renderMarketRows(id, labels) {
  const markup = labels.map(([key, title, unit]) => {
    const data = series(key);
    if (key === "DGS10") {
      const reading = dailyObservation(data);
      const meta = observationMeta(reading);
      const fallback = reading && observationFallback(key, reading.date);
      return '<button class="cross-row cross-observation indicator-trigger" type="button" data-indicator="DGS10" aria-haspopup="dialog">'
        + '<b class="cross-name">' + title + '</b><strong>' + (reading ? decimal(reading.value) + unit : "—") + '</strong>'
        + '<span class="' + direction(reading?.move) + '">' + observationBasisPoints(reading) + '</span>'
        + '<small class="cross-observation-meta" title="' + meta.full + '">' + meta.short
        + (fallback ? ' · 沿用' : '') + '</small></button>';
    }
    const live = liveQuote(key);
    const current = live?.price ?? close(data.rows);
    const value = marketChange(key);
    const date = live?.date ?? last(data.rows)?.[0];
    const stamp = live ? (dataAge(observedAt(date,live.time)) ? quoteTime(live) : shortDate(date) + " 美东") : shortDate(date);
    const observed = observedAt(date, live?.time);
    const freshness = dataAge(observed);
    const age = observed ? '<small class="data-age" data-observed="' + observed + '"' + (freshness ? "" : " hidden") + '>' + freshness + '</small>' : "";
    return '<button class="cross-row indicator-trigger" type="button" data-indicator="' + key + '" aria-haspopup="dialog"><span class="cross-name"><b>' + title + '</b><span class="cross-time"><small>' + stamp + '</small>' + age + '</span></span><strong>' + decimal(current) + (finite(current) ? unit : "") + '</strong><span class="' + direction(value) + '">' + percentage(value) + '</span></button>';
  }).join("");
  updateMetricButtons(id, markup);
}

function renderStatus() {
  const checked = state.checkedAt ?? snapshot?.checkedAt ?? state.data?.checkedAt;
  const time = byId("sync-time");
  const failures = failuresLabel();
  time.hidden = !checked || !finite(Date.parse(checked));
  if (!time.hidden) {
    time.dateTime = checked;
    time.textContent = (state.checkedAt ? "请求 " : filePage && !canFetchMarket ? "离线快照 " : "快照 ") + beijingTime.format(new Date(checked)) + " 北京 · " + easternHeaderTime.format(new Date(checked)) + " 美东";
    time.title = state.checkedAt ? "本次请求时间（北京 / 美东）" : "随网页发布的快照（北京 / 美东）";
    if (failures) time.title += " · 核对未完成（" + failures + "）";
  }
  const status = byId("sync-status");
  status.textContent = missingPagesApi ? "GitHub Pages 尚未配置行情接口 · 显示快照" : "";
  status.hidden = status.textContent === "";
}

let renderedSnapshot;

function render() {
  if (state.data !== renderedSnapshot) {
    renderedSnapshot = state.data;
    for (const symbol of Object.keys(focusSymbols)) {
      setTrendHistory(symbol,renderedSnapshot?.trend?.[symbol]);
      const cached = renderedSnapshot?.etfCharts?.[symbol];
      if (!state.live[symbol] || cached?.quote?.time>state.live[symbol].time) {
        recordCheck(symbol,cached?.quote,null,renderedSnapshot?.checkedAt);
      }
      const chart = cached?.fiveDays;
      if (chart?.rows?.length && chart.asOf>(fiveDayData.get(symbol)?.asOf ?? 0)) fiveDayData.set(symbol,chart);
    }
  }
  for (const [key, data] of Object.entries(state.data?.breadth ?? {})) {
    const known = state.context[key];
    const current = last(known?.rows || [])?.[0] ?? "";
    const saved = last(data.rows)?.[0] ?? "";
    if (saved > current || (saved === current && Date.parse(data.timestamp) > Date.parse(known?.timestamp))) state.context[key] = data;
  }
  renderStatus();
  renderQuote();
  renderSignals();
  renderContext();
  renderChart();
}

function validDailyRows(rows,ordered=false) {
  return Array.isArray(rows) && rows.every((row,i)=>Array.isArray(row)
    && /^\d{4}-\d{2}-\d{2}$/.test(row[0]) && finite(row[1]) && (!ordered || !i || row[0]>rows[i-1][0]));
}

function viable(data) {
  return data?.version===1 && !!data.series && required.every(key=>validDailyRows(data.series[key]?.rows));
}

function acceptQuote(quote) {
  return quote && finite(quote.price) && quote.price > 0 && finite(quote.time)
    && /^\d{4}-\d{2}-\d{2}$/.test(quote.date) && ["yahoo", "nasdaq"].includes(quote.source);
}

const configuredApi = window.MARKET_LIVE_CONFIG?.apiBase?.replace(/\/$/, "");
const api = configuredApi || ".";
const filePage = location.protocol === "file:";
const missingPagesApi = /(?:^|\.)github\.io$/i.test(location.hostname || "") && !configuredApi;
const canFetchMarket = filePage ? /^https:\/\//i.test(configuredApi || "") : !missingPagesApi;

function outsideKnownSession(saved,quote) {
  return saved?.date===quote.date && finite(saved.sessionEnd) && quote.time>saved.sessionEnd;
}

function recordCheck(key, quote, observation, fetchedAt) {
  if (acceptQuote(quote)) {
    const saved = liveQuote(key);
    const marketDate = last(historical(key).rows)?.[0] || "";
    if (quote.date<marketDate || (saved && quote.time<saved.time) || outsideKnownSession(saved,quote)) return "failed";
    const carryBars = saved?.date===quote.date && saved.bars?.length
      && (!quote.bars?.length || quote.interval>saved.interval);
    state.live[key] = carryBars ? {...quote,bars:saved.bars,interval:saved.interval,
      sessionStart:quote.sessionStart ?? saved.sessionStart,sessionEnd:quote.sessionEnd ?? saved.sessionEnd,
      open:quote.open ?? saved.open,high:quote.high ?? saved.high,low:quote.low ?? saved.low,fetchedAt} : {...quote,fetchedAt};
    return "ok";
  }
  const sample = Array.isArray(observation?.rows) && last(observation.rows);
  if (!sample || !/^\d{4}-\d{2}-\d{2}$/.test(sample[0]) || !finite(sample[1])) return "failed";
  if (observation.source !== (key === "FEAR" ? "cnn" : "fred")) return "failed";
  const saved = series(key);
  const prior = last(saved.rows);
  const timestamp = observation.timestamp;
  if ((prior && sample[0] < prior[0]) || (saved.timestamp && !(timestamp >= saved.timestamp))) return "failed";
  state.observations[key] = {...observation, fetchedAt};
  return "ok";
}

async function readScope(scope) {
  const response = await fetch(api + "/api/market?scope=" + scope,
    {cache: "no-store", signal: AbortSignal.timeout(25000)});
  if (!response.ok) throw new Error("行情请求失败");
  const payload = await response.json();
  const fetchedAt = finite(Date.parse(payload.checkedAt)) ? payload.checkedAt : new Date().toISOString();
  return Object.fromEntries(scopes[scope].map(key => [
    key, recordCheck(key, payload.quotes?.[key], payload.observations?.[key], fetchedAt),
  ]));
}

async function loadDaily() {
  try {
    const response = await fetch("./assets/market-data.json", {cache: "no-cache"});
    if (!response.ok) return;
    const data = await response.json();
    if (viable(data)) {
      state.data = data;
      render();
    }
  } catch {
    // The embedded historical data is still available.
  }
}

async function refresh(forceContext = false) {
  const button = byId("refresh");
  if (button.disabled) return;
  button.disabled = true;
  state.checkedAt = new Date().toISOString();
  renderStatus();
  try {
    const requests = Object.entries(scopes).map(async ([scope, keys]) => {
      const checks = await readScope(scope).catch(() => Object.fromEntries(keys.map(key => [key, "failed"])));
      Object.assign(state.sourceChecks, checks);
      render();
    });
    requests.push(refreshContext(forceContext),refreshFocusSymbol(state.symbol,forceContext));
    await Promise.all(requests);
    document.dispatchEvent(new Event("market-refreshed"));
  } finally {
    button.disabled = false;
  }
}

for (const button of document.querySelectorAll("[data-quote-symbol]")) {
  button.addEventListener("click",()=>{
    const symbol = button.dataset.quoteSymbol;
    if (symbol===state.symbol || !Object.hasOwn(focusSymbols,symbol)) return;
    state.symbol = symbol;
    focusChart.selected = null;
    try {
      localStorage.setItem(focusStorageKey,symbol);
    } catch {
      // Switching still works for the current visit.
    }
    render();
    if (canFetchMarket) refreshFocusSymbol(symbol);
  });
}

for (const type of ["range", "mode"]) {
  const buttons = document.querySelectorAll("[data-" + type + "]");
  for (const button of buttons) {
    button.addEventListener("click", () => {
      state[type] = button.dataset[type];
      focusChart.selected = null;
      for (const peer of buttons) peer.setAttribute("aria-pressed", peer === button ? "true" : "false");
      if (state.range === "5" && type === "range") refreshFiveDayChart();
      else renderChart();
    });
  }
}
const chart = byId("price-chart");
initTrendSwitches(byId("spym-trend-switches"), mainTrendWindows, renderChart);
initTrendSwitches(byId("history-trend-switches"), trendWindows, renderChart);

bindPlot(chart, focusChart, showFocusPoint);
new ResizeObserver(() => renderChart()).observe(chart);

const theme = byId("theme");

function applyTheme(mode) {
  const dark = mode === "dark";
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  theme.setAttribute("aria-pressed", String(dark));
  theme.title = dark ? "切换到日间模式" : "切换到夜间模式";
  byId("theme-color").setAttribute("content", dark ? "#10141b" : "#ffffff");
}

try {
  applyTheme(localStorage.getItem("market-monitor-theme"));
} catch {
  applyTheme("light");
}

theme.addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  applyTheme(next);
  try {
    localStorage.setItem("market-monitor-theme", next);
  } catch {
    // Theme still applies for this visit.
  }
});

for (const button of document.querySelectorAll("[data-dialog]")) {
  button.addEventListener("click", () => {
    byId(button.dataset.dialog).showModal();
    if (button.dataset.dialog === "history") renderChart();
  });
}

const refreshButton = byId("refresh");
refreshButton.addEventListener("click", () => {
  if (canFetchMarket) {
    refresh(true);
  } else if (missingPagesApi) {
    renderStatus();
  } else {
    const status = byId("sync-status");
    status.textContent = "本地文件仅显示快照。请打开在线版，或用随包的本地服务启动。";
    status.hidden = false;
  }
});

render();
setInterval(refreshAges, 15000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refreshAges();
});
if (!filePage) loadDaily();
if (canFetchMarket) {
  refresh();
  setInterval(()=>{
    if (!document.hidden) fetchFocusExtended(state.symbol);
  },25000);
  setInterval(() => {
    if (!document.hidden) refresh();
  }, 60000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refresh();
  });
}
