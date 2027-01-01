"use strict";

const legacyNavHoldingsKey = "market-portfolio-valuation-holdings-v1";
const navPointsKey = "market-portfolio-valuation-points-v1";
const navDayMs = 86400000;
const navWeekMs = 7*navDayMs;
const navHistoryDays = 367;
const navArchiveLimit = 1400000;
const navRangeMonths = {month:1,quarter:3,half:6,year:12};
const navView = {range:"ledger",metric:"return",ddunit:"percent",mode:"line",plot:null,selected:null};
let navBusy = false;
let navQueued = false;
const navRequestedAt = new Map();
const navPriceSeries = new Map();
let navMessage = "";
let navStorageError = false;

const navCutoff = date => Date.parse(date + "T06:00:00+08:00");
const navDate = at => new Date(at + 8 * 3600000).toISOString().slice(0,10);
const navFxSymbol = currency => "USD" + currency + "=X";
const navPriceSources = {hourly:"小时线",close:"日收盘价","carried-close":"沿用最近收盘价","fx-reference":"日度参考汇率"};
const navAxis = new Intl.NumberFormat("zh-CN",{notation:"compact",maximumSignificantDigits:4});

function latestNavCutoff(now) {
  const ready = now - 30*60000;
  const cutoff = navCutoff(navDate(ready));
  return ready >= cutoff ? cutoff : cutoff-navDayMs;
}

function navRangeDates(range, now) {
  const to = navDate(latestNavCutoff(now));
  const today = navDate(now);
  if (range==="mtd") return {from:today.slice(0,7)+"-01",to};
  if (range==="ytd") return {from:today.slice(0,4)+"-01-01",to};
  const [year,month,day] = to.split("-").map(Number);
  const previousMonth = month-1-navRangeMonths[range];
  const monthEnd = new Date(Date.UTC(year,previousMonth+1,0)).getUTCDate();
  const from = navDate(Date.UTC(year,previousMonth,Math.min(day,monthEnd)+1));
  return {from,to};
}

function navHoldings(positions, byAccount = false) {
  const grouped = new Map();
  for (const {kind,symbol,currency,quantity,account} of positions) {
    if (!(quantity > 0)) continue;
    const key = JSON.stringify(byAccount ? [account,kind,symbol,currency] : [kind,symbol,currency]);
    const row = grouped.get(key) ?? {kind,symbol,currency,quantity:0,...(byAccount?{account}:{})};
    row.quantity += quantity;
    grouped.set(key,row);
  }
  return [...grouped.keys()].sort().map(key=>grouped.get(key));
}

function navSnapshot(holdings) {
  const id = Array.from(crypto.getRandomValues(new Uint8Array(16)),byte=>byte.toString(16).padStart(2,"0")).join("");
  return {id,holdings};
}

function validNavDate(date) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const cutoff = navCutoff(date);
  return fnum(cutoff) && navDate(cutoff) === date;
}

function normalizeNavHistory(raw) {
  if (!Array.isArray(raw?.snapshots) || raw.snapshots.length > 1500) return null;
  const read = row => {
    if (!/^[0-9a-f]{32}$/.test(row?.id ?? "") || !Array.isArray(row.holdings) || row.holdings.length > 400) return null;
    const valid = item=>item && Object.hasOwn(assetKinds,item.kind) && currencyValid(item.currency)
      && typeof item.symbol === "string" && symbolValid(item.symbol) && fnum(item.quantity) && item.quantity > 0;
    if (!row.holdings.every(valid)) return null;
    const snapshot = {id:row.id,holdings:navHoldings(row.holdings)};
    if (row.source==="reconciled") snapshot.source = row.source;
    if (Array.isArray(row.accounts) && row.accounts.length<=400 && row.accounts.every(item=>valid(item)
      && typeof item.account==="string" && item.account.length>0 && item.account.length<=90)) {
      snapshot.accounts = navHoldings(row.accounts,true);
    }
    return snapshot;
  };
  const snapshots = new Map();
  for (const row of raw.snapshots) {
    const snapshot = read(row);
    if (!snapshot || !validNavDate(row.date)) return null;
    snapshots.set(row.date,{...snapshot,date:row.date});
  }
  const reference = read(raw.reference);
  return {reference:reference?.holdings.length ? reference : null,
    snapshots:[...snapshots.values()].sort((a,b)=>a.date.localeCompare(b.date))};
}

function recordNavHoldings(state, previous = state.navHistory, now = Date.now()) {
  const holdings = navHoldings(state.positions);
  const accounts = navHoldings(state.positions,true);
  if (!previous && !holdings.length) return state;
  const schedule = previous?.snapshots ?? [];
  const today = navDate(now);
  const date = now <= navCutoff(today) ? today : navDate(now + navDayMs);
  const oldest = navDate(latestNavCutoff(now)-(navHistoryDays-1)*navDayMs);
  const anchor = schedule.findLast(row=>row.date<oldest);
  let snapshots = schedule.filter(row=>row.date>=oldest || row===anchor || row.source==="reconciled");
  const applicable = snapshots.findLast(row=>row.date<=date);
  const sameHoldings = JSON.stringify(applicable?.holdings) === JSON.stringify(holdings);
  if (!sameHoldings || applicable?.source==="reconciled" || JSON.stringify(applicable?.accounts) !== JSON.stringify(accounts)) {
    const snapshot = sameHoldings ? {id:applicable.id,holdings} : navSnapshot(holdings);
    snapshots = [...snapshots.filter(row=>row.date<date),{...snapshot,accounts,date},...snapshots.filter(row=>row.date>date)];
  }
  const reference = previous?.reference ?? (holdings.length ? {...navSnapshot(holdings),accounts} : null);
  let remaining = navArchiveLimit-JSON.stringify(reference).length;
  let keepFrom = snapshots.length;
  while (keepFrom>0) {
    remaining -= JSON.stringify(snapshots[keepFrom-1]).length+1;
    if (remaining<0) break;
    keepFrom--;
  }
  return {...state,navHistory:{reference,snapshots:snapshots.slice(Math.max(keepFrom,snapshots.length-1500))}};
}

function migrateNavHistory() {
  const rows = localRead(legacyNavHoldingsKey,[]);
  if (!Array.isArray(rows) || !rows.length) return null;
  const history = normalizeNavHistory({snapshots:rows.slice(-(navHistoryDays+2)).filter(row=>validNavDate(row?.date)
    && Array.isArray(row?.holdings)).map(({date,holdings})=>({...navSnapshot(holdings),date}))});
  if (!history?.snapshots.length) return null;
  const book = localRead(navPointsKey,{});
  for (const [base,points] of Object.entries(book)) {
    if (!Array.isArray(points)) continue;
    book[base] = points.map(point=>{
      const snapshot = history.snapshots.findLast(row=>row.date<=point.date);
      return point.basis || !snapshot ? point : {...point,basis:snapshot.id};
    });
  }
  localWrite(navPointsKey,book);
  return history;
}

function navPricesNeeded(days, base) {
  const symbols = new Set();
  for (const {date,holdings} of days) {
    const include = symbol=>{
      if (!navPriceSeries.get(symbol)?.byDate.has(date)) symbols.add(symbol);
    };
    for (const row of holdings) {
      if (row.kind !== "cash") include(row.symbol);
      if (row.currency === base) continue;
      if (base !== "USD") include(navFxSymbol(base));
      if (row.currency !== "USD") include(navFxSymbol(row.currency));
    }
  }
  return [...symbols];
}

function navPoint(date, holdings, base, prices, missing = new Set()) {
  const unit = {price:1};
  const rate = currency => {
    if (currency === "USD") return unit;
    const quote = prices.get(navFxSymbol(currency));
    return quote?.currency === currency ? quote.byDate.get(date) : null;
  };
  const sources = new Set();
  let total = 0;
  let incomplete = false;
  for (const row of holdings) {
    const quote = prices.get(row.symbol);
    const pence = row.currency === "GBP" && ["GBp","GBX"].includes(quote?.currency);
    const matchingCurrency = quote?.currency === row.currency || pence;
    const price = row.kind === "cash" ? unit : matchingCurrency ? quote.byDate.get(date) : null;
    const currencyRate = row.currency === base ? unit : rate(row.currency);
    const baseRate = row.currency === base ? unit : rate(base);
    if (!price) missing.add(row.symbol);
    if (!currencyRate) missing.add("USD/"+row.currency);
    if (!baseRate) missing.add("USD/"+base);
    if (!price || !currencyRate || !baseRate) {
      incomplete = true;
      continue;
    }
    for (const reading of [price,currencyRate,baseRate]) if (reading.source) sources.add(reading.source);
    total += row.quantity * price.price * baseRate.price / currencyRate.price / (pence ? 100 : 1);
  }
  return !incomplete && fnum(total) ? {date,value:total,sources:[...sources]} : null;
}

function navDay(history, date) {
  const saved = history?.snapshots.findLast(row=>row.date<=date);
  const snapshot = saved ?? history?.reference;
  return snapshot ? {date,holdings:snapshot.holdings,basis:snapshot.id,estimated:!saved,
    ...(saved?.source==="reconciled" ? {reconciled:true} : {})} : null;
}

function navDays(history, now, range = navView.range==="ledger" ? "year" : navView.range) {
  if (!history) return [];
  const {from,to} = navRangeDates(range,now);
  const start = navCutoff(from), end = navCutoff(to);
  return Array.from({length:Math.max(0,(end-start)/navDayMs+1)},(_,i)=>navDay(history,navDate(start+i*navDayMs))).filter(Boolean);
}

function navSavedPoints(base, days) {
  const cached = new Map((localRead(navPointsKey+scopeSuffix,{})[base] ?? []).map(row=>[row.date,row]));
  return days.flatMap(({date,basis,estimated,reconciled})=>{
    const point = cached.get(date);
    return point?.basis === basis && fnum(point.value) ? [{...point,estimated,...(reconciled ? {reconciled:true} : {})}] : [];
  });
}

function navMissingDays(base, days) {
  const existing = new Set(navSavedPoints(base,days).map(row=>row.date));
  return days.filter(row=>!existing.has(row.date));
}

async function loadNavPrices(days, base, failures) {
  const symbols = navPricesNeeded(days,base);
  const from = days[0].date, to = days.at(-1).date;
  const extended = navCutoff(from)<Date.now()-32*navDayMs || navCutoff(to)-navCutoff(from)>31*navDayMs;
  const batchSize = extended ? 1 : 4;
  for (let i=0;i<symbols.length;i+=3*batchSize) {
    const batches = [i,i+batchSize,i+2*batchSize].map(start=>symbols.slice(start,start+batchSize)).filter(batch=>batch.length);
    const results = await Promise.allSettled(batches.map(batch=>requestMarket("valuation",{symbols:batch.join(","),from,to},45000)));
    for (const result of results) {
      if (result.status === "rejected") {
        failures.push({error:result.reason,extended});
        continue;
      }
      for (const [symbol,quote] of Object.entries(result.value.prices ?? {})) {
        if (!Array.isArray(quote?.rows) || typeof quote.currency!=="string") continue;
        const previous = navPriceSeries.get(symbol);
        const byDate = previous?.currency===quote.currency ? previous.byDate : new Map();
        for (const row of quote.rows) {
          if (!Array.isArray(row) || !validNavDate(row[0]) || !fnum(row[1]) || !(row[1]>0)) continue;
          const [date,price,source] = row;
          if (!byDate.has(date)) byDate.set(date,{price,source:Object.hasOwn(navPriceSources,source)?source:null});
        }
        if (byDate.size) navPriceSeries.set(symbol,{currency:quote.currency,byDate});
      }
    }
    if (failures.some(({error})=>error?.code==="scope" || error?.status===404 || (error?.status===400 && error?.code==="valuation"))) break;
  }
}

function saveNavPoints(days, base, missing) {
  if(days.some(d=>d.basis.slice(32)!==scopeSuffix))return;
  const added = days.flatMap(({date,holdings,basis})=>{
    const point = navPoint(date,holdings,base,navPriceSeries,missing);
    return point ? [{...point,basis}] : [];
  });
  if (!added.length) return;
  const book = localRead(navPointsKey+scopeSuffix,{});
  const merged = new Map((book[base] ?? []).map(row=>[row.date,row]));
  for (const row of added) merged.set(row.date,row);
  book[base] = [...merged.values()].sort((a,b)=>a.date.localeCompare(b.date)).slice(-navHistoryDays);
  navStorageError = !localWrite(navPointsKey+scopeSuffix,book);
}

async function refreshNavHistory(state, automatic, isDemo, force = false) {
  if (isDemo) return;
  if (navBusy) {
    navQueued ||= force;
    return;
  }
  const now = Date.now();
  const base = valuationMode.native || state.base;
  const windowDays = navDays(scopedPortfolio().navHistory,now,"year");
  const days = navMissingDays(base,windowDays);
  if (!automatic || !days.length) {
    navMessage = automatic ? "" : "开启自动行情后更新历史估值。";
    return renderNavHistory(state.base,isDemo);
  }
  const symbols = navPricesNeeded(days,base);
  if (!hasApi && symbols.length) {
    navMessage = "历史估值需要行情接口。";
    return renderNavHistory(state.base,isDemo);
  }
  if (!force && now-(navRequestedAt.get(base) ?? 0) < 15*60000) return;
  navBusy = true;
  navRequestedAt.set(base,now);
  const covered = count=>"过去一年估值 "+count+" / "+windowDays.length+" 天";
  navMessage = "正在补齐过去一年 · "+covered(windowDays.length-days.length);
  renderNavHistory(state.base,isDemo);
  try {
    const failures = [];
    const recentStart = navRangeDates("month",now).from;
    const recent = days.filter(row=>row.date>=recentStart);
    if (recent.length && recent.length<days.length) {
      await loadNavPrices(recent,base,failures);
      saveNavPoints(recent,base,new Set());
      navMessage = "正在补齐过去一年 · "+covered(navSavedPoints(base,windowDays).length);
      renderNavHistory(portfolio.base,demo);
    }
    const pending = navMissingDays(base,windowDays);
    const missing = new Set();
    const unavailable = failures.some(({error})=>error?.code==="scope" || error?.status===404);
    if (pending.length && !unavailable) {
      await loadNavPrices(pending,base,failures);
      saveNavPoints(pending,base,missing);
    }
    const count = navSavedPoints(base,windowDays).length;
    const unsupported = failures.some(({error})=>error?.code==="scope" || error?.status===404);
    const rejected = failures.find(({error})=>error?.code==="valuation" && error?.status===400);
    const shown = [...missing].slice(0,5).join("、")+(missing.size>5?" 等 "+missing.size+" 项":"");
    navMessage = unsupported ? "当前行情接口未提供历史估值，请更新行情 Worker。"
      : rejected ? covered(count)+(rejected.extended ? " · 一年回算需要新版行情 Worker。" : " · 行情接口拒绝了估值日期。")
      : count===windowDays.length ? ""
      : covered(count)+(shown?" · 缺少 "+shown:failures.length?" · 行情请求失败":"");
  } finally {
    navBusy = false;
    draw();
    if (navQueued) {
      navQueued = false;
      refreshNavHistory(portfolio,livePortfolio,demo,true);
    }
  }
}

// Only the reconciled book can establish investment performance. Quote-only days
// belong to the market-value view and never extend the time-weighted series.
// Track one independent cycle per measure. Snapshot the previous high and low
// before updating the watermark so that the recovery day keeps its full history.
function navCycle(cash) {
  let high, low, highDate, lowDate, streak=0, ties=0;
  const delta=(a,b)=>cash ? a-b : a/b-1;
  return (value,date,eps)=>{
    if (high===undefined) {
      high=low=value;
      highDate=lowDate=date;
      return {state:"start",high,highDate,lowDate,drawdown:0,rebound:0,needed:0,ratio:null};
    }
    const above=value>high+eps, atHigh=value>=high-eps, finished=atHigh && low<high;
    const reference=high, referenceDate=highDate;
    streak=above ? streak+1 : 0;
    ties=atHigh && !above && !finished ? ties+1 : 0;
    if (!atHigh && value<low-eps) { low=value; lowDate=date; }
    const atLow=!atHigh && value<=low+eps;
    const ratio=finished ? 1 : atHigh ? null : atLow ? 0 : (value-low)/(high-low);
    const state=finished ? (above?"breakout":"recovered") : above ? "record" : atHigh ? "flat"
      : atLow ? (date===lowDate?"low":"lowTie") : "below";
    const rebound=atLow || (atHigh && !finished) ? 0 : delta(atHigh?Math.max(value,high):value,low);
    const cycleLowDate=lowDate;
    if (atHigh) {
      high=low=above ? value : high;
      highDate=lowDate=date;
    }
    return {state,high,highDate,reference,referenceDate,streak,ties,
      lowDate:finished?cycleLowDate:lowDate,ratio,rebound,
      drawdown:atHigh?0:delta(value,high),needed:atHigh?0:delta(high,value),
      advance:above?delta(value,reference):0};
  };
}

function navRecoveryText(ratio) {
  if (!fnum(ratio)) return "—";
  if (ratio>0 && ratio<.00005) return "<0.01%";
  if (ratio<1 && ratio>=.99995) return ">99.99%";
  return fmt(ratio*100)+"%";
}

function navFlowWindow(book,series,base,range,now) {
  book=monetaryView(book,base);
  const ready = series.state==="ready";
  const full = range==="ledger" && ready;
  const requested = full ? {from:series.from,to:series.to} : navRangeDates(range==="ledger"?"year":range,now);
  if(ready && series.latest.source==="live" && series.to>requested.to)requested.to=series.to;
  const {from,to} = requested;
  const days = full ? [] : navDays(scopedPortfolio().navHistory,now,range==="ledger"?"year":range);
  const points = navSavedPoints(base,days).filter(row=>!ready || row.date<series.from || row.date>series.to);
  const result = {requested,expected:Math.max(0,(navCutoff(to)-navCutoff(from))/navDayMs+1),points,
    investment:{state:series.state,rows:[]}};
  if (!ready) return result;
  const flows = new Map(), rebuilt = new Set();
  for (const entry of book.entries) {
    if (entry.kind==="equity" && entry.currency===base && entry.note?.startsWith("重建估值")) rebuilt.add(entry.date);
    const direction = journalKinds[entry.kind]?.external;
    if (!direction || entry.date<=series.from || entry.date>series.to) continue;
    // reconciledRiskSeries has already validated dates and base amounts.
    const amounts = flows.get(entry.date) ?? {deposits:0,withdrawals:0};
    amounts[direction>0?"deposits":"withdrawals"] += entry.currency===base ? entry.amount : entry.conversion.amount;
    flows.set(entry.date,amounts);
  }
  const start = series.rows.findIndex(r=>r.date>=from && r.date<=to);
  if (start<0) {
    result.investment.state="outside";
    return result;
  }
  const first = Math.max(0,start-1);
  const rows = [];
  // Rebase returns and money at the selected opening. Drawdowns keep the full book's peak.
  const anchor=series.rows[first];
  const origin=series.rows[0];
  const returns=navCycle(false), profits=navCycle(true);
  let lifetimeFlow=0, netFlow=0;
  // Include earlier observations in both high-water marks, even for short windows.
  // Each low is the lowest observation SINCE its own last peak, up to the cursor date.
  for (let i=0;i<series.rows.length && series.rows[i].date<=to;i++) {
    const r=series.rows[i];
    if (i) lifetimeFlow+=r.flow;
    const profit=r.nav-origin.nav-lifetimeFlow;
    const returnCycle=returns(r.value,r.date,64*Number.EPSILON*r.value);
    const profitCycle=profits(profit,r.date,64*Number.EPSILON*Math.max(1,r.nav,origin.nav,Math.abs(lifetimeFlow)));
    // Rates shown in the context use the full history, regardless of the viewport.
    for (const key of ["high","reference"]) if (fnum(returnCycle[key])) returnCycle[key]=returnCycle[key]/origin.value-1;
    if (i<first) continue;
    const prev=i>first ? series.rows[i-1] : null;
    const gross=prev && flows.get(r.date);
    if (prev) netFlow+=r.flow;
    const row={...r,ledger:true,returnCycle,profitCycle,
      recoveryRatio:returnCycle.ratio,pnlRecoveryRatio:profitCycle.ratio,
      peakDate:returnCycle.highDate,peakReturn:returnCycle.high,drawdown:returnCycle.drawdown,
      troughDate:returnCycle.lowDate,rebound:returnCycle.rebound,recoveryNeeded:returnCycle.needed,
      pnlPeakDate:profitCycle.highDate,pnlPeak:profitCycle.high,pnlDrawdown:profitCycle.drawdown,
      pnlTroughDate:profitCycle.lowDate,pnlRebound:profitCycle.rebound,
      cumulativeReturn:r.value/anchor.value-1,cumulativePnl:r.nav-anchor.nav-netFlow,
      rebuilt:rebuilt.has(r.date),flow:prev?r.flow:0,
      deposits:gross?.deposits??0,withdrawals:gross?.withdrawals??0,
      priorNav:prev?.nav??null,pnl:prev?r.nav-prev.nav-r.flow:null,periodReturn:prev?r.value/prev.value-1:null};
    rows.push(row);
    if (i>=start) points.push({date:r.date,value:r.nav,ledger:true,source:r.source,rebuilt:row.rebuilt,
      deposits:row.deposits,withdrawals:row.withdrawals,pnl:row.pnl,flow:row.flow});
  }
  points.sort((a,b)=>a.date.localeCompare(b.date));
  const opening=rows[0], last=rows.at(-1);
  if (rows.length<2) {
    result.investment.state="short";
    return result;
  }
  const sum=key=>rows.reduce((total,row)=>total+row[key],0);
  const netDeposits=sum("flow");
  result.investment={state:"ready",from:opening.date,to:last.date,base,rows,
    summary:{opening:opening.nav,closing:last.nav,deposits:sum("deposits"),withdrawals:sum("withdrawals"),
      netDeposits,pnl:last.cumulativePnl,totalReturn:last.cumulativeReturn,
      recoveryRatio:last.recoveryRatio,pnlRecoveryRatio:last.pnlRecoveryRatio,
      drawdown:last.drawdown,maxDrawdown:rows.reduce((m,r)=>Math.min(m,r.drawdown),0),
      pnlDrawdown:last.pnlDrawdown,maxPnlDrawdown:rows.reduce((m,r)=>Math.min(m,r.pnlDrawdown),0),
      rebuilt:rows.some(row=>row.rebuilt)}};
  return result;
}

function renderNavBridge(investment) {
  const panel=by("nav-bridge"), s=investment.summary;
  panel.hidden=!s;
  if (!s) return;
  const {from,to,base,rows}=investment;
  by("nav-period").textContent=from+" → "+to+" · "+base
    +"　期初市值 "+fmt(s.opening)+"　期末市值 "+fmt(s.closing);
  const cash=navView.metric==="dd" && navView.ddunit==="amount";
  const stats=[
    ["入金",fmt(s.deposits)],["出金",fmt(s.withdrawals)],["净入金",plus(s.netDeposits)],
    ["累计净损益",plus(s.pnl),s.pnl],["时间加权收益率",pctText(100*s.totalReturn),s.totalReturn],
    ...(cash ? [["最新估算回撤 · "+base,navNumber("pnl",s.pnlDrawdown),s.pnlDrawdown],
      ["区间最深回撤 · "+base,navNumber("pnl",s.maxPnlDrawdown),s.maxPnlDrawdown]]
      : [["最新估算回撤",pctText(100*s.drawdown),s.drawdown],["区间最深回撤",pctText(100*s.maxDrawdown),s.maxDrawdown]])
  ];
  by("nav-stats").innerHTML=stats.map(([key,v,n])=>'<div><dt>'+key+'</dt><dd class="'+tone(n)+'">'+esc(v)+'</dd></div>').join("");
  const note=by("return-method");
  if(note)note.textContent="净损益按实际金额相加，收益率剔除出入金后逐期复合。"+(s.pnl*s.totalReturn<0?"本期两者方向不同，盈利和亏损发生时投入的本金不同。":"");
  const events=rows.filter(row=>row.deposits || row.withdrawals);
  by("nav-flows-label").textContent="出入金明细 · "+events.length+" 个资金变动日";
  table("nav-flows",["入账日","上期市值","入金","出金","净入金","期末市值","本期净损益","本期收益率"],
    events.reverse().map(r=>[td(esc(r.date)),td(fmt(r.priorNav)),td(fmt(r.deposits)),td(fmt(r.withdrawals)),
      td(plus(r.flow)),td(fmt(r.nav)),td(plus(r.pnl),tone(r.pnl)),td(pctText(100*r.periodReturn),tone(r.periodReturn))]),
    "该区间没有外部出入金");
}

function navWeekStart(date) {
  const weekday = new Date(Date.parse(date)).getUTCDay();
  return navCutoff(date)-(weekday+6)%7*navDayMs;
}

function navPlotRows(rows, mode, prior) {
  if (mode!=="week") {
    const point = row=>[navCutoff(row.date),row.value,null,null,null,row];
    const points = rows.map(point);
    if (mode==="line") return points;
    const firstPrevious = prior ? point(prior) : null;
    return points.flatMap((row,i)=>{
      const previous = points[i-1] ?? firstPrevious;
      if (!previous || navPointBreak(previous,row)) return [];
      const opening = previous[1], closing = row[1];
      return [[row[0],closing,opening,Math.max(opening,closing),Math.min(opening,closing),row[5]]];
    });
  }
  const weeks = [];
  for (const row of rows) {
    const monday = navWeekStart(row.date);
    let week = weeks.at(-1);
    if (week?.monday!==monday) {
      week = {monday,rows:[]};
      weeks.push(week);
    }
    week.rows.push(row);
  }
  return weeks.map(({monday,rows:group})=>{
    const last = group.at(-1);
    const values = group.map(row=>row.value);
    const estimated = group.some(row=>row.estimated);
    const mixed = estimated && group.some(row=>!row.estimated);
    return [monday+navWeekMs/2,last.value,values[0],Math.max(...values),Math.min(...values),
      {date:last.date,first:group[0].date,estimated,mixed}];
  });
}

function navPointBreak(previous,row) {
  if (previous[5].ledger && row[5].ledger) return false;
  return !!previous[5].estimated!==!!row[5].estimated || row[0]-previous[0]!==navDayMs;
}

function navNumber(metric,value) {
  if (!fnum(value)) return "—";
  const clean=Math.abs(value)<.005?0:value;
  if (metric==="market") return fmt(clean);
  return metric==="pnl" ? plus(clean) : pctText(clean);
}

function navSource(r) {
  if(r.source==="live")return "最新行情";
  if(r.source==="market")return "历史行情";
  if (r.ledger) return r.rebuilt ? "历史估算" : "录入估值";
  return r.estimated ? "持仓回算" : r.reconciled ? "对账持仓估值" : "持仓记录";
}

function navCashDrawdown() {
  return navView.activeMetric==="dd" && navView.ddunit==="amount";
}

// Recalculate the explanatory strip for the selected observation, never from future rows.
const navCycleNames={start:"期初基准",record:"创历史新高",flat:"与前高持平",recovered:"重回前高",
  breakout:"收复并创新高",low:"本轮新低",lowTie:"再触本轮低点",below:"回撤中"};

function showDrawdownContext(r) {
  const cash=navCashDrawdown(), base=portfolio.base;
  const c=cash?r.profitCycle:r.returnCycle;
  const unit=v=>cash?navNumber("pnl",v)+" "+base:navNumber("return",100*v);
  const title=cash?"累计净损益":"累计收益率";
  const dates=r.date+" 相对 "+c.referenceDate;
  const status=["当前状态",navCycleNames[c.state],r.date];
  const high=[title+"高点",unit(c.high),c.highDate];
  let cells;
  if (c.state==="start") {
    cells=[status,[title,unit(c.high),"首个估值点"]];
  } else if (c.ratio===null) {
    cells=[status,high,["上次高点",unit(c.reference),c.referenceDate],
      [cash?"较上次高点增加":"较上次高点涨幅",unit(c.advance),dates],
      c.streak ? ["连续创新高",c.streak+" 期","按估值记录统计"] : ["连续持平",c.ties+" 期","按估值记录统计"]];
  } else {
    const done=c.ratio===1;
    const gap=done ? [c.state==="breakout"?"超过前高":"重回前高用时",
      c.state==="breakout"?unit(c.advance):((navCutoff(r.date)-navCutoff(c.referenceDate))/navDayMs)+" 天",dates]
      : [cash?"回到前高还需赚":"回到前高还需涨",unit(c.needed),dates];
    cells=[[title+"前高",unit(c.reference),c.referenceDate],
      ["本轮低点",c.lowDate,"截至 "+r.date],
      [cash?"从低点回升":"从低点反弹",unit(c.rebound),"自 "+c.lowDate+" 起"],
      gap,["回撤修复比例",navRecoveryText(c.ratio),null]];
  }
  const panel=by("nav-dd-context");
  panel.dataset.state=c.state;
  panel.innerHTML=cells.map(([label,value,note])=>
    '<div><dt>'+esc(label)+'</dt><dd>'+esc(value)+'</dd><dd class="work-note">'+
      (note===null ? '<progress aria-label="回撤修复比例" max="1" value="'+c.ratio+'"></progress>' : esc(note).replace(/\d{4}-\d{2}-\d{2}/g,"<time>$&</time>"))+
      '</dd></div>').join("");
}

function showNavPoint() {
  const el=by("nav-history-readout"),metric=navView.activeMetric;
  const money=metric==="market" || metric==="pnl" || navCashDrawdown();
  plotPoint(navView,el,v=>navNumber(navCashDrawdown()?"pnl":metric,v));
  const plot=navView.plot;
  if (!plot) return;
  const index=Math.min(navView.selected??plot.points.length-1,plot.points.length-1);
  const point=plot.points[index], r=point[5];
  const flowKind=navFlowKind(r);
  plot.cursor.setAttribute("fill",navView.selected!==null && flowKind
    ? "var(--cash-"+flowKind+")" : "var(--chart-line)");
  const flowText=flowKind ? " · "+(flowKind==="in"?"净入金 ":"净出金 ")+fmt(Math.abs(r.flow))+" "+portfolio.base : "";
  if (money) {
    if (!plot.candle) el.append(" "+portfolio.base);
    if (navView.selected!==null) {
      plot.tipValue.append(" "+portfolio.base);
      placePlotTip(plot,plot.x(index),plot.y(point[1]));
    }
  }
  if (metric==="dd") {
    const cash=navCashDrawdown();
    const cycle=cash?r.profitCycle:r.returnCycle;
    el.append(" · "+navCycleNames[cycle.state]+(cycle.ratio!==null?" · 前高 "+cycle.referenceDate:""));
    if(flowText)el.append(flowText);
    showDrawdownContext(r);
    return;
  }
  if (!r.ledger || !fnum(r.pnl)) return;
  if (metric==="return") el.append(" · 本期收益率 "+navNumber("return",100*r.periodReturn));
  if (metric!=="market" || r.deposits || r.withdrawals) el.append(" · 本期净损益 "+navNumber("pnl",r.pnl)+" "+portfolio.base);
  if(flowText)el.append(flowText);
}

function navWeekAxis(from, to, dateLabel) {
  const start = navWeekStart(from), end = navWeekStart(to)+navWeekMs;
  const weeks = (end-start)/navWeekMs;
  return {timeDomain:[start,end],timeLabel:at=>dateLabel(at-navWeekMs/2),timeTicks:limit=>{
    const count = Math.min(limit,weeks);
    return Array.from({length:count},(_,i)=>{
      const week = count===1 ? 0 : Math.round(i*(weeks-1)/(count-1));
      return start+(week+.5)*navWeekMs;
    });
  }};
}

// Use evenly spaced ticks centred on break-even for signed percentages and P&L.
// Keep the shared chart scale and cursor positions intact.
function navPerformanceTicks(target,plot,metric) {
  const svg=target.querySelector("svg");
  if (!svg?.querySelectorAll) return;
  const zero=plot.y(0), unit=zero-plot.y(1);
  if (!(unit>0)) return;
  const extent=(plot.bottom-plot.top)/unit;
  const raw=Math.max(.01,extent/5);
  const power=10**Math.floor(Math.log10(raw));
  const step=[1,1.5,2,2.5,3,4,5,7.5,10].map(n=>n*power).find(n=>n>=raw);
  if (!step) return;
  const right=plot.width-70, money=metric==="pnl";
  // Only replace the horizontal grid and its right-axis labels.
  for (const node of svg.querySelectorAll("line[x1],text:not([text-anchor])")) node.remove();
  const lines=[];
  const bottom=Math.ceil((zero-plot.bottom)/unit/step),top=Math.floor((zero-plot.top)/unit/step);
  for(let i=bottom;i<=top;i++){
    const value=i*step,pos=plot.y(value);
    const label=i===0 ? (money?"0":"0%") : (money && Math.abs(value)>=10000
      ? navAxis.format(value) : fmt(value,Number.isInteger(step)?0:2)+(money?"":"%"));
    lines.push('<line x1="7" x2="'+right+'" y1="'+pos+'" y2="'+pos+'" stroke="'+(i?'var(--line)':'var(--chart-guide)')+'"'+(i?'':' stroke-dasharray="4 3"')+'/>'
      +'<text x="'+(right+6)+'" y="'+(pos+4)+'" font-size="11" fill="'+(i?'var(--muted)':'var(--ink)')+'"'+(i?'':' font-weight="650"')+'>'+label+'</text>');
  }
  svg.insertAdjacentHTML("afterbegin",lines.join(""));
}

// Use the same signed net amount for the marker, legend and active cursor.
function navFlowKind(row){
  if(!row || !Number.isFinite(row.flow))return null;
  const eps=32*Number.EPSILON*Math.max(1,row.deposits||0,row.withdrawals||0);
  return Math.abs(row.flow)<=eps ? null : row.flow>0 ? "in" : "out";
}
function navFlowMarkers(target,plot,rows,legendId){
  const key=by(legendId);
  if(!key)return;
  key.replaceChildren();
  key.hidden=true;
  const svg=target.querySelector('svg');
  if(!plot||!svg||!rows)return;
  const ns="http://www.w3.org/2000/svg";
  const labels={in:"净入金",out:"净出金"};
  const used=new Set();
  function symbol(kind,x,y){
    const shape=document.createElementNS(ns,"circle");
    shape.setAttribute("cx",x);
    shape.setAttribute("cy",y);
    shape.setAttribute("r","3.2");
    shape.setAttribute("fill","var(--cash-"+kind+")");
    shape.setAttribute("stroke","var(--page)");
    shape.setAttribute("stroke-width","1.2");
    shape.setAttribute("pointer-events","none");
    return shape;
  }
  plot.points.forEach((point,i)=>{
    const r=rows[i];
    const kind=navFlowKind(r);
    if(!kind)return;
    const marker=symbol(kind,plot.x(i),plot.y(point[1]));
    marker.setAttribute("data-flow",kind);
    marker.setAttribute("aria-label",r.date+" "+labels[kind]+" "+fmt(Math.abs(r.flow))+" "+portfolio.base);
    svg.insertBefore(marker,plot.guide);
    used.add(kind);
  });
  for(const [kind,label] of Object.entries(labels)){
    if(!used.has(kind))continue;
    const entry=document.createElement("span"), icon=document.createElementNS(ns,"svg");
    icon.setAttribute("width","15");icon.setAttribute("height","15");
    icon.setAttribute("viewBox","0 0 15 15");icon.setAttribute("aria-hidden","true");
    icon.append(symbol(kind,7.5,7.5));
    entry.append(icon,label);
    key.append(entry);
  }
  key.hidden=!used.size;
}

function drawNavPlot(rows, from, to, base) {
  const dd=navView.activeMetric==="dd", market=navView.activeMetric==="market";
  const axisMetric=navCashDrawdown()?"pnl":navView.activeMetric;
  const mode=dd?"line":navView.mode;
  const candle = mode!=="line", weekly = mode==="week";
  const target = by("nav-history-chart");
  const dateLabel = at => navDate(at).slice(5).replace("-","/");
  const timeAxis = weekly ? navWeekAxis(from,to,dateLabel) : {timeDomain:[navCutoff(from),navCutoff(to)],timeLabel:dateLabel,
    timeTicks:limit=>{
      const n=Math.min(limit,rows.length);
      return Array.from({length:n},(_,i)=>navCutoff(rows[n===1?0:Math.round(i*(rows.length-1)/(n-1))].date));
    }};
  const previousDay = market && !rows[0].ledger && mode==="day" ? navDay(scopedPortfolio().navHistory,navDate(navCutoff(from)-navDayMs)) : null;
  const prior = previousDay ? navSavedPoints(base,[previousDay])[0] : null;
  target.hidden = false;
  target.classList.toggle("nav-no-dip",dd && rows.every(r=>r.value===0));
  navView.plot = drawMarketPlot(target,navPlotRows(rows,mode,prior),{
    ...timeAxis,drawdown:dd,ddCurrency:axisMetric==="pnl",...(market?{}:{base:0}),candle,candleSlot:weekly?navWeekMs:navDayMs,
    axisLabel:row=>dateLabel(row[0]),axisFormat:value=>market ? navAxis.format(value)
      : axisMetric==="pnl" ? (Math.abs(value)>=10000?navAxis.format(value):fmt(value)) : fmt(value)+"%",axisWidth:70,
    estimated:row=>row[5].estimated,breakLine:navPointBreak,quietCursor:true,
    pointLabel:row=>{
      const info = row[5];
      return weekly && info.first!==info.date ? info.first+" – "+info.date : info.date;
    },
    comparison:(row,previous)=>candle ? row[2] : !market ? 0
      : previous && !navPointBreak(previous,row) ? previous[1] : null,
    formatDelta:market ? (value,before)=>"市值变动 "+plus(value-before) : null,
  });
  const plot=navView.plot;
  if (plot && !market && !dd) navPerformanceTicks(target,plot,axisMetric);
  navFlowMarkers(target,plot,candle?null:rows,"nav-flow-key");
  target.hidden = !plot;
  by("nav-history-chart-empty").hidden = Boolean(navView.plot);
  showNavPoint();
}

function restoreNavRange(){
  const next=localRead(analysisPreferencesKey,{}).navRange??"ledger";
  if(next===navView.range||!(next==="ledger"||Object.hasOwn(navRangeMonths,next)||["ytd","mtd"].includes(next)))return;
  navView.selected=null;
  analysisPreferences.navRange=next;
  syncAnalysisRanges();
  draw();
}
function initNavChart() {
  if(by("nav-history")||by("rr-range"))window.addEventListener("pageshow",e=>{if(e.persisted)restoreNavRange()});
  const chart = by("nav-history-chart");
  if (!chart) return;
  bindPlot(chart,navView,showNavPoint);
  const bindChoices = field => {
    const buttons = [...document.querySelectorAll("[data-nav-"+field+"]")];
    const selectedValue = button=>button.getAttribute("data-nav-"+field);
    for (const button of buttons) button.addEventListener("click",()=>{
      const value = selectedValue(button);
      if (navView[field]===value && (field!=="metric" || navView.activeMetric===value)) return;
      navView[field] = value;
      if (field==="range") saveAnalysisPreference("navRange",value);
      if (field!=="ddunit") navView.selected = null;
      for (const option of buttons) option.setAttribute("aria-pressed",String(selectedValue(option)===value));
      renderNavHistory(portfolio.base,demo);
    });
  };
  bindChoices("range");
  bindChoices("mode");
  bindChoices("metric");
  bindChoices("ddunit");
  new ResizeObserver(()=>{
    if (navView.plot && (chart.clientWidth!==navView.plot.width || chart.clientHeight!==navView.plot.height)) {
      renderNavHistory(portfolio.base,demo);
    }
  }).observe(chart);
}

function renderNavHistory(base, isDemo) {
  renderExportAvailability();
  if (!by("nav-history")) return;
  by("nav-history").hidden=isDemo;
  if (isDemo) return;
  const now=Date.now(), book=scopedJournal(), series=reconciledRiskSeries(book,base);
  const {points,investment,requested}=navFlowWindow(book,series,base,navView.range,now);
  renderNavBridge(investment);
  const s=investment.summary;
  const metric=s ? navView.metric : "market";
  navView.activeMetric=metric;
  const market=metric==="market", dd=metric==="dd";
  for (const option of document.querySelectorAll("[data-nav-metric]")) {
    const key=option.getAttribute("data-nav-metric");
    option.disabled=!s && key!=="market";
    option.setAttribute("aria-pressed",String(key===metric));
  }
  by("nav-modes").hidden=dd;
  const cash=navCashDrawdown();
  by("nav-dd-units").hidden=!dd;
  by("nav-dd-context").hidden=!dd;
  const rows=market ? points : investment.rows.map(r=>({...r,value:dd ? (cash?r.pnlDrawdown:100*r.drawdown)
    : metric==="pnl" ? r.cumulativePnl : 100*r.cumulativeReturn}));
  const last=rows.at(-1);
  const notices=[];
  if (!s) notices.push(series.state==="ready" ? "所选区间没有足够的估值记录，切换到「全期」查看投资表现。" : realRiskMessage(series)+" 仅展示账户市值。");
  else if (investment.to<requested.to) notices.push("投资表现截至 "+investment.to+"。后续行情仅用于账户市值。");
  if (market && navStorageError) notices.push("浏览器无法保存每日估值。");
  if (market && navMessage && (!s || requested.to>series.to || requested.from<series.from)) notices.push(navMessage);
  if (!last) notices.push("此区间暂无可显示的估值。");
  by("nav-history-status").textContent=notices.join(" ");
  by("nav-history-data").hidden=!last;
  const mode=dd?"line":navView.mode;
  const guidance={
    return:"区间起点为 0%。逐期剔除外部资金（"+(series.depositStart?"期初入金、期末出金":"期末出入金")+"），再把各期收益率复合计算。资金投入的时间和金额会影响净损益。",
    pnl:"累计净损益 ＝ 当前市值 − 区间期初市值 − 累计净入金。包括持仓浮盈浮亏，账户之间互转不计入出入金。",
    dd:(cash?"金额回撤为累计净损益减去此前最高累计净损益，已扣除外部净入金。"
      :"百分比回撤衡量剔除出入金后，组合从历史高点下跌的比例。")
      +" 两种模式各自从首条记录追踪高点，同高取最近一次。切换区间保留此前高点。修复比例在本轮低点为 0%，首次收复时为 100%。无回撤时显示高点状态。",
    market:"账户市值包含出入金。记录覆盖期外按新加坡时间 06:00 的可用行情估值，虚线表示按持仓回算。"
  };
  by("nav-history-method").textContent=guidance[metric]
    +(s?.rebuilt?" 部分估值根据券商结单和持仓估算，详见每日估值明细。":"")
    +(mode==="week"?" 周 K 取当周已有估值的首、高、低、末值。":mode==="day"?" 日 K 以相邻估值为开收，高低取两者范围。":"");
  if (!last) { by("nav-flow-key").hidden=true; navView.plot=null; by("nav-history-summary").textContent=""; by("nav-history-readout").textContent=""; return; }
  const from=rows[0].date, to=last.date;
  const title={market:"账户市值",dd:cash?"净损益回撤":"收益率回撤",pnl:"累计净损益",return:"累计收益率"}[metric];
  by("nav-history-summary").textContent=title+"　"+navNumber(cash?"pnl":metric,last.value)+(market || cash || metric==="pnl"?" "+base:"");
  by("nav-history-chart").setAttribute("aria-label",title+"，使用左右方向键查看估值");
  drawNavPlot(rows,from,to,base);
  by("nav-history-dates").textContent=from+" – "+to+" · "+rows.length+" 个估值点";
  by("nav-history-unit").textContent=market?"含出入金 · "+base:dd?(cash?"相对累计净损益前高 · "+base:"相对累计收益率前高"):metric==="pnl"?"剔除出入金 · "+base:"时间加权 · 剔除出入金";
  if (market) {
    table("nav-history-table",["估值日","账户市值 · "+base,"估值依据"],rows.slice().reverse().map(r=>{
      const sources=(r.sources??[]).filter(k=>Object.hasOwn(navPriceSources,k)).map(k=>navPriceSources[k]);
      return [td(esc(r.date)),td(fmt(r.value)),td(navSource(r)
        +(sources.length?" · 含"+sources.join("、"):""))];
    }));
  } else {
    table("nav-history-table",["估值日","账户市值 · "+base,"净入金","本期净损益","累计净损益","本期收益率","累计收益率","回撤率","收益率修复比例","回撤金额 · "+base,"金额修复比例","估值依据"],
      investment.rows.slice().reverse().map(r=>[td(esc(r.date)),td(fmt(r.nav)),td(fnum(r.priorNav)?plus(r.flow):"期初"),
        td(navNumber("pnl",r.pnl),tone(r.pnl)),td(navNumber("pnl",r.cumulativePnl),tone(r.cumulativePnl)),
        td(fnum(r.priorNav)?navNumber("return",100*r.periodReturn):"—",tone(r.periodReturn)),
        td(navNumber("return",100*r.cumulativeReturn),tone(r.cumulativeReturn)),
        td(navNumber("dd",100*r.drawdown),tone(r.drawdown)),td(esc(navRecoveryText(r.recoveryRatio))),
        td(navNumber("pnl",r.pnlDrawdown),tone(r.pnlDrawdown)),td(esc(navRecoveryText(r.pnlRecoveryRatio))),td(navSource(r))]));
  }
}
