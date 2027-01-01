"use strict";

const currencyList = ["AUD","CAD","CHF","CNH","CNY","EUR","GBP","HKD","JPY","KRW","SGD","TWD","USD"];
const assetKinds = {stock:"个股", etf:"ETF", crypto:"加密现货", stable:"稳定币", cash:"现金"};
const equitySectorNames = {
  technology:"信息技术",financials:"金融",communication:"通讯服务",health:"医疗保健",
  discretionary:"非必需消费",industrial:"工业",staples:"必需消费",energy:"能源",
  utilities:"公用事业",realestate:"房地产",materials:"原材料",
};
const stockSectorValue = value => Object.hasOwn(equitySectorNames,value) ? value : "";
const buckets = {
  core:"核心股票", tech:"科技成长", bank:"金融", equity:"其他股票", gold:"黄金",
  duration:"长久期债券", reserve:"现金替代", cash:"现金",
  btc:"比特币",eth:"以太坊",crypto:"其他加密及相关股票",stable:"稳定币",
};
const cryptoScenarios = [
  {name:"加密市场回调",btc:-20,eth:-30,crypto:-25},
  {name:"加密熊市",btc:-50,eth:-65,crypto:-60},
  {name:"全球风险资产抛售",btc:-35,eth:-45,crypto:-40,core:-15,tech:-20,bank:-20,equity:-15},
];
const defaultScenarios = [
  {name:"全球股市回调", core:-12, tech:-20, bank:-15, equity:-12, gold:5, duration:4, reserve:0, cash:0, fx:0},
  {name:"银行信用承压", core:-8, tech:-10, bank:-22, equity:-8, gold:5, duration:4, reserve:0, cash:0, fx:0},
  {name:"利率再上行", core:-8, tech:-14, bank:-6, equity:-7, gold:-6, duration:-12, reserve:0, cash:0, fx:0},
  {name:"外币走弱", core:0, tech:0, bank:0, equity:0, gold:0, duration:0, reserve:0, cash:0, fx:-5},
];
const defaultPortfolioName = "我的投资组合";
const portfolioNameLimit = 60;
const blankPortfolio = () => ({name:defaultPortfolioName,base:"USD", date:"", positions:[], weights:[], rates:{}, scenarios:structuredClone([...defaultScenarios,...cryptoScenarios])});
const numeric = value => typeof value === "number" && Number.isFinite(value);
const numberFromInput = value => value !== "" && value != null && Number.isFinite(Number(value)) ? Number(value) : null;
const cleanText = (value, limit = 90) => String(value ?? "").trim().slice(0, limit);
const normalizePortfolioName = name => (typeof name === "string" && cleanText(name.replace(/[\u0000-\u001f\u007f]/g," "),portfolioNameLimit)) || defaultPortfolioName;
const symbolValid = symbol => /^\^?[A-Z0-9][A-Z0-9.=^\-]{0,18}$/.test(symbol);
const currencyValid = currency => currencyList.includes(currency);
const requiredText = (value, field) => {
  const text = cleanText(value);
  if (!text) throw new Error("请填写" + field);
  return text;
};
const orderAssets = {
  SPYM:["etf","core"], SPY:["etf","core"], VOO:["etf","core"], IVV:["etf","core"], RSP:["etf","core"],
  QQQ:["etf","tech"], QQQM:["etf","tech"], SMH:["etf","tech"], SCHD:["etf","core"], VTI:["etf","core"],
  GLD:["etf","gold"], GLDM:["etf","gold"], IAU:["etf","gold"],
  TLT:["etf","duration"], BOXX:["etf","reserve"], SGOV:["etf","reserve"], BIL:["etf","reserve"],
  BAC:["stock","bank"], HSBC:["stock","bank"], IBKR:["stock","bank"], SMFG:["stock","bank"],
  "O39.SI":["stock","bank"], "D05.SI":["stock","bank"],
  NVDA:["stock","tech"], TSM:["stock","tech"], AAPL:["stock","tech"], MSFT:["stock","tech"],
};

function normalizePortfolio(raw) {
  if (!raw || !Array.isArray(raw.positions) || raw.positions.length > 400) throw new Error("持仓文件格式有误，或超过 400 项");
  const positions = raw.positions.map((row, i) => {
    if (!row || typeof row !== "object") throw new Error("第 " + (i+1) + " 行持仓格式有误");
    const account = requiredText(row.account, "账户");
    let kind = Object.hasOwn(assetKinds,row.kind) ? row.kind : "stock";
    const currency = cleanText(row.currency,3).toUpperCase();
    if (!currencyValid(currency)) throw new Error("请检查 " + account + " 的币种");
    let symbol = kind === "cash" ? currency : cleanText(row.symbol,19).toUpperCase();
    if (kind==="stock" && Object.hasOwn(cryptoFunds,symbol)) kind = "etf";
    if (privateCoin({kind})) {
      const code = symbol.replace(/-USD$/,"");
      if (!/^[A-Z0-9]{2,12}$/.test(code) || currency!=="USD") throw new Error("加密现货与稳定币请填写币种代码及 USD 报价");
      if (cryptoStable.has(code)) kind = "stable";
      symbol = code+"-USD";
    }
    if (!symbolValid(symbol)) throw new Error("请检查 " + account + " 的代码");
    const quantity = numberFromInput(row.quantity);
    const price = kind === "cash" ? 1 : numberFromInput(row.price);
    const previous = kind === "cash" ? 1 : numberFromInput(row.previous);
    const cost = kind === "cash" ? 1 : numberFromInput(row.cost);
    if (!numeric(quantity) || quantity < 0 || [price,previous,cost].some(x => numeric(x) && x < 0)) {
      throw new Error("请检查 " + symbol + " 的数量、价格和成本");
    }
    const bucket = cryptoAsset({kind,symbol})?.bucket ?? (kind === "cash" ? "cash"
      : Object.hasOwn(buckets,row.bucket) && !["cash","btc","eth","crypto","stable"].includes(row.bucket) ? row.bucket
      : orderAssets[symbol]?.[1] || "equity");
    const availableQuantity = numberFromInput(row.availableQuantity), staked = numberFromInput(row.staked);
    if (privateCoin({kind}) && [availableQuantity,staked].some(value=>value!==null && (value<0 || value>quantity))) {
      throw new Error(symbol+" 的可用及质押数量须介于 0 和持有数量之间");
    }
    const privateDetails = privateCoin({kind}) ? {platform:cleanText(row.platform), walletLabel:cleanText(row.walletLabel),
      network:cleanText(row.network), custody:cleanText(row.custody), staked, availableQuantity} : {};
    return {account, kind, currency, symbol, quantity, price, previous, cost, bucket,
      name: cleanText(row.name), role: cleanText(row.role), available: row.available !== false,
      ...(kind === "stock" && stockSectorValue(row.sector) ? {sector:row.sector} : {}), ...privateDetails};
  });
  const weights = (Array.isArray(raw.weights) ? raw.weights.slice(0,800) : []).map(row => {
    const fund = cleanText(row?.fund,19).toUpperCase();
    const member = cleanText(row?.member,19).toUpperCase();
    const weight = numberFromInput(row?.weight);
    if (!symbolValid(fund) || !symbolValid(member) || !numeric(weight) || weight <= 0 || weight > 100 || fund === member) {
      throw new Error("ETF 成分请填写有效的代码以及 0 至 100 之间的权重");
    }
    return {fund, member, weight, date:cleanText(row.date,10), source:cleanText(row.source,130)};
  });
  const fundTotals = new Map();
  const repeated = new Set();
  for (const row of weights) {
    const key = row.fund + "/" + row.member;
    if (repeated.has(key)) throw new Error("重复的 ETF 成分 " + key);
    repeated.add(key);
    const total = (fundTotals.get(row.fund) ?? 0) + row.weight;
    if (total > 100.01) throw new Error(row.fund + " 的成分权重合计超过 100%");
    fundTotals.set(row.fund,total);
  }
  const rates = {};
  for (const currency of currencyList.filter(x => x !== "USD")) {
    const rate = raw.rates?.[currency];
    const now = numberFromInput(rate?.now), prev = numberFromInput(rate?.prev);
    if ([now,prev].some(x => numeric(x) && x <= 0)) throw new Error(currency + " 的汇率需要大于 0");
    if (numeric(now) || numeric(prev)) rates[currency] = {now,prev};
  }
  const savedScenarios = Array.isArray(raw.scenarios) ? raw.scenarios.slice(0,12) : defaultScenarios;
  const listedScenarios = raw.cryptoScenariosConfigured ? savedScenarios : [
    ...savedScenarios,...cryptoScenarios.filter(item=>!savedScenarios.some(row=>row?.name===item.name))
  ].slice(0,12);
  const scenarios = listedScenarios.map(row => {
    const name = requiredText(row?.name, "情景名称");
    const result = {name};
    for (const field of [...Object.keys(buckets),"fx"]) {
      const value = numberFromInput(row?.[field]) ?? 0;
      if (value < -100 || value > 1000) throw new Error(name + " 的冲击需在 −100% 至 +1000% 之间");
      result[field] = value;
    }
    return result;
  });
  const navHistory = raw.navHistory ? normalizeNavHistory(raw.navHistory) : null;
  const journalId = /^[a-f0-9]{32}$/.test(raw.journalId ?? "") ? raw.journalId : null;
  return {name:normalizePortfolioName(raw.name),base:currencyValid(raw.base) ? raw.base : "USD",
    date:/^\d{4}-\d{2}-\d{2}$/.test(raw.date) ? raw.date : "",
    positions, weights, rates, scenarios, cryptoScenariosConfigured:true, ...(cryptoLocalBook(raw) || positions.some(privateCoin) ? {localOnly:true} : {}), ...(navHistory ? {navHistory} : {}), ...(journalId ? {journalId} : {})};
}

function effectiveRates(auto, manual) {
  const rows = {USD:{now:1,prev:1}};
  for (const currency of currencyList.filter(x => x !== "USD")) {
    const live = auto[currency], saved = manual[currency];
    rows[currency] = {now:saved?.now ?? live?.now, prev:saved?.prev ?? live?.prev};
  }
  return rows;
}

function fxFactor(rates, base, currency, period) {
  if (base === currency) return 1;
  const quote = rates[base]?.[period], original = rates[currency]?.[period];
  return quote > 0 && original > 0 ? quote / original : null;
}

function valueAssets(positions, base, rates) {
  return positions.filter(row => row.quantity > 0).map(row => {
    const now = fxFactor(rates,base,row.currency,"now");
    const prev = fxFactor(rates,base,row.currency,"prev");
    const marketValue = numeric(now) && numeric(row.price) ? row.quantity * row.price * now : null;
    const priceImpact = numeric(now) && numeric(row.price) && numeric(row.previous) ? row.quantity * (row.price-row.previous) * now : null;
    const fxImpact = numeric(now) && numeric(prev) && numeric(row.previous) ? row.quantity * row.previous * (now-prev) : null;
    const totalImpact = numeric(priceImpact) && numeric(fxImpact) ? priceImpact + fxImpact : null;
    const previousValue = numeric(prev) && numeric(row.previous) ? row.quantity * row.previous * prev : null;
    const unrealized = row.kind !== "cash" && numeric(now) && numeric(row.price) && numeric(row.cost)
      ? row.quantity * (row.price - row.cost) * now : null;
    return {...row, marketValue, priceImpact, fxImpact, totalImpact, previousValue, unrealized};
  });
}

function sum(values, key) {
  const valid = values.map(row => row[key]).filter(numeric);
  return valid.length ? valid.reduce((total,value) => total+value,0) : null;
}

function mergeAssets(values) {
  const groups = new Map();
  for (const row of values) {
    const key = [row.kind,row.symbol,row.currency].join("/");
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(row);
  }
  return [...groups.values()].map(rows => {
    const first = rows[0];
    const totalImpact = rows.every(row => numeric(row.totalImpact)) ? sum(rows,"totalImpact") : null;
    const name = rows.find(row => row.name)?.name || "";
    return {...first, name, quantity:sum(rows,"quantity"), marketValue:sum(rows,"marketValue"),
      totalImpact, priceImpact:sum(rows,"priceImpact"), fxImpact:sum(rows,"fxImpact"),
      accounts:[...new Set(rows.map(row => row.account))],
      roles:[...new Set(rows.map(row => row.role || buckets[row.bucket]))],
      incomplete:rows.some(row => !numeric(row.marketValue) || !numeric(row.totalImpact))};
  });
}

function cashClass(row) {
  if (row.kind === "cash") return "book";
  return row.bucket === "reserve" ? "equivalent" : null;
}

const attributionAsset = row => row.kind !== "cash" && row.symbol !== "BOXX";

function isEquityFund(row) {
  return row.kind === "etf" && ["core","tech","bank","equity"].includes(row.bucket);
}

function analyze(positions, state, rates, weights = state.weights, statement=false) {
  const values = valueAssets(positions,state.base,rates);
  // The statement adds penny-rounded line items, including fractional shares.
  if(statement) for(const row of values) if(numeric(row.marketValue))row.marketValue=Math.round(row.marketValue/Number(statement)*100)/100*Number(statement);
  const valid = values.filter(row => numeric(row.marketValue));
  const nav = sum(valid,"marketValue");
  const accounted = values.filter(row => attributionAsset(row) && numeric(row.totalImpact));
  const individual = new Map(), exposure = new Map();
  const equityFunds = valid.filter(isEquityFund);
  const entry = key => {
    if (!exposure.has(key)) exposure.set(key,{symbol:key,direct:0,indirect:0,funds:new Map()});
    return exposure.get(key);
  };
  for (const row of valid.filter(row => row.kind === "stock")) {
    entry(row.symbol).direct += row.marketValue;
    individual.set(row.symbol,(individual.get(row.symbol) ?? 0)+row.marketValue);
  }
  let covered = 0;
  for (const fund of equityFunds) {
    for (const member of weights.filter(row => row.fund === fund.symbol)) {
      const amount = member.weight * fund.marketValue / 100;
      const underlying = entry(member.member);
      underlying.indirect += amount;
      underlying.funds.set(fund.symbol,(underlying.funds.get(fund.symbol) ?? 0)+amount);
      covered += amount;
    }
  }
  const underlying = [...exposure.values()].map(row => ({...row,total:row.direct+row.indirect})).sort((a,b)=>b.total-a.total);
  const holdings = [...individual.entries()].sort((a,b)=>b[1]-a[1]);
  const accounts = new Map();
  const cashAssets = {book:0,equivalent:0,available:0,saleable:0};
  for (const row of valid) {
    accounts.set(row.account,(accounts.get(row.account) ?? 0)+row.marketValue);
    const type = cashClass(row);
    if (!type) continue;
    cashAssets[type] += row.marketValue;
    if (row.available) cashAssets[type==="book" ? "available" : "saleable"] += row.marketValue;
  }
  return {values, nav, validCount:valid.length, accountedCount:accounted.length,
    daily:sum(accounted,"totalImpact"), prior:sum(accounted,"previousValue"),
    priceImpact:sum(accounted,"priceImpact"), fxImpact:sum(accounted,"fxImpact"), unrealized:sum(valid,"unrealized"),
    unrealizedCount:valid.filter(row => numeric(row.unrealized)).length,
    cashAssets:valid.length ? cashAssets : null,
    concentration:nav > 0 ? ((holdings[0]?.[1] ?? 0)/nav)*100 : null,
    largest:holdings[0]?.[0],
    topFive:nav > 0 ? holdings.slice(0,5).reduce((a,row)=>a+row[1],0)/nav*100 : null,
    overlap:nav > 0 ? underlying.filter(row=>row.direct>0).reduce((a,row)=>a+row.indirect,0)/nav*100 : null,
    underlying, coverage:equityFunds.length ? covered/sum(equityFunds,"marketValue")*100 : null, accounts};
}

function stressResult(analysis, scenario, base) {
  if (!analysis.validCount || analysis.validCount!==analysis.values.length) return null;
  return analysis.values.reduce((total,row)=>{
    if (!numeric(row.marketValue)) return total;
    const asset = (scenario[row.bucket] ?? 0)/100;
    const fx = row.currency === base ? 0 : (scenario.fx ?? 0)/100;
    return total + row.marketValue*((1+asset)*(1+fx)-1);
  },0);
}

function jointStressScenario(scenarios) {
  return Object.fromEntries([...Object.keys(buckets),"fx"].map(key => {
    const shocks = scenarios.map(row => row[key] ?? 0).filter(value=>value!==0);
    return [key,shocks.length ? Math.min(...shocks) : 0];
  }));
}

function orderSymbol(value, currency, classification) {
  const symbol = cleanText(value,19).toUpperCase();
  const [kind] = String(classification ?? "").split("/");
  const code = coinCode(symbol);
  const inferredCoin = cryptoCoins.has(code) || privateCoin({kind});
  return {symbol:inferredCoin && /^[A-Z0-9]{2,12}$/.test(code) && currency==="USD" ? code+"-USD" : symbol, inferredCoin};
}

function simulate(positions, orders, exchanges = [], rates = {}) {
  const after = positions.map(row => ({...row}));
  const errors = [], cashChanges = new Map(), funding = [];
  let incomplete = false;
  let executed = 0;
  const accounts = new Set(positions.map(row => row.account));
  const addCash = (account,currency,trade,exchange,fee) => {
    const key = JSON.stringify([account,currency]);
    const item = cashChanges.get(key) ?? {trade:0,bought:0,sold:0,exchange:0,fee:0};
    item.bought += Math.max(0,-trade);
    item.sold += Math.max(0,trade);
    item.trade += trade;
    item.exchange += exchange;
    item.fee += fee;
    cashChanges.set(key,item);
  };
  for (const order of orders) {
    const account = cleanText(order.account), currency = order.currency;
    const {symbol, inferredCoin} = orderSymbol(order.symbol, currency, order.classification);
    const [specifiedKind,specifiedBucket] = String(order.classification ?? "").split("/");
    const quantity = numberFromInput(order.quantity), price = numberFromInput(order.price), fee = numberFromInput(order.fee) ?? 0;
    if (!["buy","sell"].includes(order.side) || !accounts.has(account) || !symbol || !numeric(quantity) || !numeric(price) || !numeric(fee) || quantity <= 0 || price <= 0 || !numeric(quantity*price) || fee < 0 || !currencyValid(currency) || !symbolValid(symbol) || (inferredCoin && currency!=="USD")) {
      incomplete = true;
      errors.push("请补齐每笔操作的账户、方向、代码、数量和成交价。");
      continue;
    }
    const matches = after.filter(row => row.kind !== "cash" && row.account === account && row.currency === currency && row.symbol === symbol);
    const isSell = order.side === "sell";
    if (isSell && matches.reduce((value,row)=>value+row.quantity,0) < quantity-1e-8) {
      incomplete = true;
      errors.push(account + " 的 " + symbol + " 持仓不足。");
      continue;
    }
    if (isSell) {
      let sold = 0;
      for (const row of matches) {
        const take = Math.min(row.quantity,quantity-sold);
        row.quantity -= take;
        sold += take;
      }
    } else {
      const other = matches[0] ?? after.find(row => row.kind !== "cash" && row.symbol === symbol && row.currency === currency);
      const [kind,bucket] = orderAssets[symbol] || ["stock","equity"];
      const type = other?.kind ?? (inferredCoin ? (cryptoStable.has(code) || specifiedKind==="stable" ? "stable" : "crypto")
        : Object.hasOwn(cryptoFunds,symbol) ? "etf"
        : Object.hasOwn(assetKinds,specifiedKind) && specifiedKind!=="cash" ? specifiedKind : kind);
      const group = cryptoAsset({kind:type,symbol})?.bucket ?? other?.bucket
        ?? (Object.hasOwn(buckets,specifiedBucket) && specifiedBucket!=="cash" ? specifiedBucket : bucket);
      const sector = type === "stock" ? stockSectorValue(order.sector) || other?.sector : "";
      after.push({account,currency,symbol,quantity,price:other?.price ?? order.referencePrice ?? price,previous:null,cost:price,
        kind:type,bucket:group,...(sector ? {sector} : {}),
        name:other?.name || "",role:other?.role || "",available:true});
    }
    addCash(account,currency,(isSell ? 1 : -1)*quantity*price,0,fee);
    executed++;
  }
  for (const exchange of exchanges) {
    const {account,from,to} = exchange;
    const amount = numberFromInput(exchange.amount), fee = numberFromInput(exchange.fee) ?? 0;
    const rate = numberFromInput(exchange.rate) ?? fxFactor(rates,to,from,"now");
    if (!accounts.has(account) || !currencyValid(from) || !currencyValid(to) || from === to
      || !(amount > 0) || !(rate > 0) || !(fee >= 0) || !numeric(amount*rate)) {
      incomplete = true;
      errors.push("请核对换汇账户、币种、金额及汇率。");
      continue;
    }
    addCash(account,from,0,-amount,fee);
    addCash(account,to,0,amount*rate,0);
    executed++;
  }
  const projected = after.filter(row => row.kind !== "cash").map(row => ({...row}));
  for (const row of positions) {
    if (row.kind === "cash" && row.quantity > 0) addCash(row.account,row.currency,0,0,0);
  }
  for (const [key,{trade,bought,sold,exchange,fee}] of cashChanges) {
    const [account,currency] = JSON.parse(key);
    const cash = after.filter(row => row.kind === "cash" && row.account === account && row.currency === currency && row.available);
    const available = sum(cash, "quantity") ?? 0;
    const change = trade + exchange - fee;
    const total = available + change;
    const shortfall = total < -1e-8 ? -total : 0;
    funding.push({account,currency,available,trade,bought,sold,exchange,fee,change,remaining:total,shortfall});
    if (!trade && !exchange && !fee) continue;
    if (total < -1e-8) {
      errors.push(account + " 的 " + currency + " 现金不足 " + (-total).toFixed(2) + "。");
      continue;
    }
    for (const row of cash) row.quantity = 0;
    after.push({account,currency,symbol:currency,kind:"cash",quantity:Math.max(0,total),price:1,previous:1,cost:1,bucket:"cash",available:true});
  }
  return {positions:errors.length ? null : after, errors:[...new Set(errors)], executed, funding, incomplete, projected};
}
