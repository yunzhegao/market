"use strict";

const by = id => document.getElementById(id);
const fnum = Number.isFinite;
const esc = value => String(value ?? "").replace(/[&<>"']/g, char => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[char]);
const fmt = (value, digits = 2) => fnum(value) ? value.toLocaleString("en-US", {minimumFractionDigits:digits, maximumFractionDigits:digits}) : "—";
const tone = value => value > 0 ? "up" : value < 0 ? "down" : "";
const plus = (value, digits = 2) => fnum(value) ? (value > 0 ? "+" : "") + fmt(value, digits) : "—";
const pctText = value => fnum(value) ? plus(value) + "%" : "—";
function marketSpark(values,direction) {
  const data=Array.isArray(values)?values.filter(fnum):[];
  if (data.length<2) return '<span class="market-mini-empty"></span>';
  const low=Math.min(...data), scale=Math.max(Math.max(...data)-low,.000001);
  const points=data.map((n,i)=>(i*56/(data.length-1)).toFixed(1)+","+(15-(n-low)*12/scale).toFixed(1)).join(" ");
  return '<svg viewBox="0 0 56 18" preserveAspectRatio="none" aria-hidden="true" class="market-mini '+direction
    +'"><polyline points="'+points+'" fill="none" stroke="currentColor" stroke-width="1.15" vector-effect="non-scaling-stroke"/></svg>';
}

function signedBars(rows, format, fallback = "暂无可用数据") {
  const values = rows.filter(([label,value]) => label && fnum(value));
  if (!values.length) return '<p class="work-note">' + esc(fallback) + '</p>';
  const largest = Math.max(1e-8,...values.map(([,value]) => Math.abs(value)));
  return '<ul class="signed-bars">' + values.map(([label,value]) => {
    const width = Math.abs(value) / largest * 50;
    const start = value < 0 ? 50 - width : 50;
    return '<li><span>' + esc(label) + '</span><span class="signed-bar-track" aria-hidden="true"><i class="'
      + tone(value) + '" style="--bar-start:' + start + '%;--bar-width:' + width + '%"></i></span><strong class="'
      + tone(value) + '">' + esc(format(value)) + '</strong></li>';
  }).join("") + '</ul>';
}

const storageKeys = {portfolio:"market-observation-portfolio-v1", theme:"market-monitor-theme"};
const configured = window.MARKET_LIVE_CONFIG?.apiBase?.replace(/\/$/, "");
const endpoint = configured || ".";
const browserFile = location.protocol === "file:";
const hasApi = browserFile ? Boolean(configured) : Boolean(configured) || !location.hostname.endsWith(".github.io");
const portfolioEvent = "market-portfolio-saved";
const tickerPattern = /^\^?[A-Z0-9][A-Z0-9.=^\-]{0,18}$/;

function localRead(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; }
  catch { return fallback; }
}

function localWrite(key, content) {
  try { localStorage.setItem(key, JSON.stringify(content)); return true; }
  catch { return false; }
}

function readPortfolioBook() {
  return localRead(storageKeys.portfolio,null);
}

async function requestSavedPortfolio() {
  const response = await fetch("./api/portfolio",{cache:"no-store",signal:AbortSignal.timeout(8000)});
  if (!response.ok) return null;
  const data = await response.json();
  return Number.isSafeInteger(data.version) ? data : null;
}

function timeAt(time, zone = "Asia/Shanghai", full = false) {
  if (!fnum(time)) return "—";
  const format = timeZone => new Intl.DateTimeFormat("zh-CN", {
    timeZone, ...(full ? {year:"numeric"} : {}), month:"2-digit", day:"2-digit", hour:"2-digit", minute:"2-digit", hourCycle:"h23",
  }).format(time);
  try { return format(zone || "Asia/Shanghai"); } catch { return format("UTC"); }
}

async function requestMarket(scope, parameters = {}, timeout = 23000) {
  if (!hasApi) throw new Error("行情接口未配置");
  const query = new URLSearchParams({scope, ...parameters});
  const response = await fetch(endpoint + "/api/market?" + query, {cache:"no-store", signal:AbortSignal.timeout(timeout)});
  if (!response.ok) {
    const error = new Error("行情暂不可用");
    error.status = response.status;
    error.code = (await response.json().catch(()=>null))?.error;
    throw error;
  }
  return response.json();
}

async function latestMarketQuotes(symbols) {
  const unique = [...new Set(symbols)].filter(symbol => tickerPattern.test(symbol));
  const quoteBatch = async i => {
    const batch = unique.slice(i,i+8);
    const data = await requestMarket("world",{symbols:batch.join(",")});
    return Object.entries(data.quotes || {}).filter(([symbol,row]) =>
      batch.includes(symbol) && row && fnum(row.price) && fnum(row.time));
  };
  const batches = Array.from({length:Math.ceil(unique.length/8)},(_,i)=>i*8);
  const results = await Promise.allSettled(batches.map(quoteBatch));
  return Object.fromEntries(results.flatMap(result=>result.status==="fulfilled"?result.value:[]));
}

const sessionNames = {pre:"盘前",regular:"常规盘中",close:"正式收盘",post:"盘后"};
function quoteSessionLabel(quote) {
  if (quote.session === "regular" && fnum(quote.sessionEnd) && Math.abs(quote.time - quote.sessionEnd) <= 60000) return sessionNames.close;
  return sessionNames[quote.session] ?? "";
}
const marketZoneLabel = zone => ({"America/New_York":"美东","Asia/Singapore":"新加坡","Asia/Hong_Kong":"香港",
  "Asia/Shanghai":"中国内地","Asia/Tokyo":"日本","Europe/London":"伦敦","America/Toronto":"多伦多"})[zone] || zone;
function quoteStamp(quote, session) {
  if (quote.observationDate) return [quote.observationDate,session ?? "当地收盘"].filter(Boolean).join(" · ");
  const zone = quote.timezone || "UTC";
  const time = timeAt(quote.time,zone) + " " + marketZoneLabel(zone);
  const detail = session ?? [quoteSessionLabel(quote),quote.delayMinutes ? "延迟 "+quote.delayMinutes+" 分钟" : ""].filter(Boolean).join(" · ");
  return [time,detail].filter(Boolean).join(" · ");
}

const listingCountries = {
  TO:"CA",V:"CA",NE:"CA",MX:"MX",L:"GB",DE:"DE",F:"DE",PA:"FR",SW:"CH",MI:"IT",AS:"NL",BR:"BE",MC:"ES",
  ST:"SE",OL:"NO",CO:"DK",HE:"FI",VI:"AT",IR:"IE",WA:"PL",LS:"PT",AT:"GR",IS:"TR",
  T:"JP",KS:"KR",KQ:"KR",TW:"TW",TWO:"TW",HK:"HK",SS:"CN",SZ:"CN",BJ:"CN",
  SA:"BR",BA:"AR",SN:"CL",LM:"PE",CL:"CO",SI:"SG",JK:"ID",KL:"MY",BK:"TH",VN:"VN",NS:"IN",BO:"IN",
  SR:"SA",PS:"PH",AX:"AU",NZ:"NZ",TA:"IL",JO:"ZA",ME:"RU",CA:"EG",
};
const countriesByZone = {
  "America/New_York":"US","America/Chicago":"US","America/Los_Angeles":"US","America/Toronto":"CA","America/Vancouver":"CA",
  "Europe/London":"GB","Europe/Berlin":"DE","Europe/Paris":"FR","Europe/Zurich":"CH","Europe/Madrid":"ES",
  "Asia/Singapore":"SG","Asia/Hong_Kong":"HK","Asia/Shanghai":"CN","Asia/Tokyo":"JP","Asia/Seoul":"KR","Asia/Taipei":"TW",
  "Asia/Kolkata":"IN","Asia/Kuala_Lumpur":"MY","Asia/Bangkok":"TH","Asia/Jakarta":"ID","Asia/Manila":"PH",
  "Africa/Cairo":"EG","Africa/Johannesburg":"ZA","Europe/Moscow":"RU","Australia/Sydney":"AU","Pacific/Auckland":"NZ",
};
const regionNames = new Intl.DisplayNames(["zh-CN"],{type:"region"});

function listingCountry(symbol, reading) {
  const parsed = symbol.includes(".") ? listingCountries[symbol.split(".").at(-1)] : null;
  return parsed ?? countriesByZone[reading?.timezone]
    ?? (!symbol.includes(".") || /^[A-Z]{1,6}\.[A-Z]$/.test(symbol) ? "US" : null);
}

function countryName(country) {
  return ({CN:"中国内地",HK:"香港",TW:"台湾"})[country] ?? regionNames.of(country);
}

function markRequest(time = Date.now()) {
  const node = by("sync-time");
  node.hidden = false;
  node.dateTime = new Date(time).toISOString();
  node.textContent = "更新 " + timeAt(time) + " 北京 · " + timeAt(time,"America/New_York") + " 美东";
}

function initTheme() {
  const button = by("theme");
  let saved;
  try { saved = localStorage.getItem(storageKeys.theme); } catch {}
  const apply = dark => {
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    button.setAttribute("aria-pressed", String(dark));
    by("theme-color").content = dark ? "#10141b" : "#ffffff";
  };
  apply(saved === "dark");
  button.addEventListener("click", () => {
    const dark = document.documentElement.dataset.theme !== "dark";
    apply(dark);
    try { localStorage.setItem(storageKeys.theme, dark ? "dark" : "light"); } catch {}
  });
}

initTheme();
