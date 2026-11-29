#!/usr/bin/env python3
"""Refresh GitHub Pages' public end-of-day snapshot with independent sources."""

import argparse
import csv
import json
import math
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, datetime, time, timedelta, timezone
from pathlib import Path
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "dist" / "assets" / "market-data.json"
ET = ZoneInfo("America/New_York")
FOCUS_ETFS = ("SPYM", "SPY", "VOO", "QQQ", "QQQM")
EQUITY_INDICES = {key: "^" + key for key in ("DJI", "GSPC", "NDX", "IXIC", "RUT")}
FOCUS_SYMBOLS = (*FOCUS_ETFS, "DJI")
EXTENDED_DAILY = {*FOCUS_SYMBOLS, *EQUITY_INDICES}
TICKERS = {
    **{symbol: symbol for symbol in FOCUS_ETFS}, **EQUITY_INDICES, "RSP": "RSP", "IWM": "IWM",
    "HYG": "HYG", "JNK": "JNK", "KRE": "KRE", "VIX": "^VIX",
    "DXY": "DX-Y.NYB", "GOLD": "GC=F", "WTI": "CL=F",
}
FUTURES = {"GOLD", "WTI"}
FRED = {"OAS": "BAMLH0A0HYM2", "IGOAS": "BAMLC0A0CM", "DGS10": "DGS10"}


def request(url, **headers):
    request_headers = {
        "User-Agent": "Mozilla/5.0 (compatible; USMarketMonitor/1.0)",
        "Accept": "*/*",
        **headers,
    }
    with urlopen(Request(url, headers=request_headers), timeout=12) as response:
        return response.read().decode("utf-8-sig")


def number(raw):
    try:
        value = float(raw)
        return round(value, 6) if math.isfinite(value) else None
    except (ValueError, TypeError):
        return None


def date_key(raw):
    return date.fromisoformat(raw).isoformat()


def csv_rows(content, header, parse):
    reader = csv.DictReader(content.splitlines())
    if not reader.fieldnames or header not in reader.fieldnames:
        raise ValueError("unexpected CSV layout")
    rows = []
    for fields in reader:
        try:
            row = parse(fields)
        except (TypeError, ValueError):
            continue
        if row is not None:
            rows.append(row)
    return rows


def final_daily_date(day, now):
    if day > now.date():
        return False
    if day < now.date():
        return True
    return now.time() >= time(16, 20)


def trading_date(stamp, key, zone):
    local = datetime.fromtimestamp(stamp, tz=zone)
    day = local.date()
    if key in FUTURES and local.hour >= 17:
        day += timedelta(days=1)
    return day


def yahoo_chart(symbol, endpoint, **params):
    ticker = quote(TICKERS[symbol], safe="")
    query = urlencode({**params, "includePrePost": "false"})
    payload = json.loads(request(f"https://{endpoint}/v8/finance/chart/{ticker}?{query}"))
    return payload["chart"]["result"][0]


def intraday_reading(chart, span):
    raw = chart["indicators"]["quote"][0]
    points = {}
    for i, stamp in enumerate(chart["timestamp"]):
        values = [number(raw[field][i]) for field in ("close", "open", "high", "low")]
        if values[0] is not None:
            points[stamp * 1000] = values
    rows = [[stamp, *points[stamp]] for stamp in sorted(points)]
    if not rows:
        return None
    if span == "5d":
        days = list(dict.fromkeys(datetime.fromtimestamp(row[0] / 1000, ET).date() for row in rows))[-5:]
        return {"asOf": rows[-1][0],
                "rows": [row for row in rows if datetime.fromtimestamp(row[0] / 1000, ET).date() >= days[0]]}

    meta = chart["meta"]
    when = meta["regularMarketTime"]
    date = datetime.fromtimestamp(when, ET).date()
    regular = meta.get("currentTradingPeriod", {}).get("regular", {})
    session = regular if datetime.fromtimestamp(regular.get("start", 0), ET).date() == date else {}
    start, end = session.get("start"), session.get("end")
    bars = [row for row in rows if datetime.fromtimestamp(row[0] / 1000, ET).date() == date
            and (not start or row[0] >= start * 1000) and (not end or row[0] <= end * 1000)]
    if not bars:
        return None
    price = number(meta.get("regularMarketPrice"))
    if price is None or price <= 0:
        return None
    stamp = min(when, end) * 1000 if end and meta.get("instrumentType") == "INDEX" else when * 1000
    if stamp >= bars[-1][0]:
        if stamp == bars[-1][0]:
            bars[-1][1] = price
        else:
            bars.append([stamp, price])
    else:
        stamp, price = bars[-1][:2]
    return {"source": "yahoo", "date": date.isoformat(), "price": price, "time": stamp,
            "previous": number(meta.get("previousClose") or meta.get("chartPreviousClose")), "open": bars[0][2],
            "high": number(meta.get("regularMarketDayHigh")), "low": number(meta.get("regularMarketDayLow")),
            "sessionStart": start * 1000 if start else bars[0][0], "sessionEnd": end * 1000 if end else None,
            "interval": 1, "bars": bars}


def intraday_snapshot(symbol, span):
    interval = "1m" if span == "1d" else "5m"
    for host in ("query1.finance.yahoo.com", "query2.finance.yahoo.com"):
        try:
            reading = intraday_reading(yahoo_chart(symbol, host, interval=interval, range=span), span)
            if reading:
                return reading
        except (OSError, ValueError, KeyError, IndexError, TypeError):
            continue
    return None


def yahoo_once(key, now, endpoint):
    result = yahoo_chart(key, endpoint, interval="1d", range="2y" if key in EXTENDED_DAILY else "3mo")
    metadata = result["meta"]
    zone = ZoneInfo(metadata["exchangeTimezoneName"])
    bars = result["indicators"]["quote"][0]
    rows = []
    for i, timestamp in enumerate(result["timestamp"]):
        day = trading_date(timestamp, key, zone)
        if not final_daily_date(day, now):
            continue
        values = [number(bars[field][i]) for field in ("close", "open", "high", "low")]
        if values[0] is None:
            continue
        if any(value is None for value in values[1:]):
            rows.append([day.isoformat(), values[0]])
        else:
            rows.append([day.isoformat(), *values])
    return rows


def trend_snapshot(symbol, now):
    end = int(now.timestamp())
    query = urlencode({"interval": "1d", "period1": end - 3 * 365 * 86400,
                       "period2": end, "includePrePost": "false"})
    for host in ("query1.finance.yahoo.com", "query2.finance.yahoo.com"):
        try:
            url = f"https://{host}/v8/finance/chart/{quote(TICKERS[symbol], safe='')}?{query}"
            chart = json.loads(request(url))["chart"]["result"][0]
            metadata = chart["meta"]
            zone = ZoneInfo(metadata["exchangeTimezoneName"])
            local_now = now.astimezone(zone)
            today = local_now.date()
            regular_end = metadata.get("currentTradingPeriod", {}).get("regular", {}).get("end", 0)
            closed = regular_end <= end and datetime.fromtimestamp(regular_end, zone).date() == today
            raw = chart["indicators"]["quote"][0]
            adjusted = raw["close"] if metadata.get("instrumentType") == "INDEX" else chart["indicators"]["adjclose"][0]["adjclose"]
            samples = {}
            for i, stamp in enumerate(chart["timestamp"]):
                day = datetime.fromtimestamp(stamp, zone).date()
                close, adj = raw["close"][i], adjusted[i]
                if day > today or not close or not adj or close <= 0 or adj <= 0:
                    continue
                samples[day] = (adj / close, [raw[field][i] for field in ("close", "open", "high", "low")])
            if not samples:
                continue
            basis_day = max(samples)
            basis = samples[basis_day][0]
            rows = [[day.isoformat(), *(number(value * factor / basis) if value is not None else None for value in values)]
                    for day, (factor, values) in sorted(samples.items()) if day < today or closed]
            if rows:
                return {"source": "yahoo", "basisDate": basis_day.isoformat(), "currency": metadata["currency"], "rows": rows}
        except (OSError, ValueError, KeyError, IndexError, TypeError):
            continue
    return None


def breadth_snapshot(now):
    path = "/advance-decline/ma_percentage_historical.json"
    for host in ("https://r2.deanfi.com", "https://raw.githubusercontent.com/DeanFinancials/deanfi-data/main"):
        try:
            payload = json.loads(request(host + path))
            series = {}
            for size in (50, 200):
                rows = {}
                for item in payload["data"]:
                    day = date_key(item["date"])
                    share = number((item.get(f"ma_{size}") or {}).get("percentage_above"))
                    if share is not None and 0 <= share <= 100 and day <= now.date().isoformat():
                        rows[day] = share
                if rows:
                    series[f"BREADTH{size}"] = {"source": "deanfi",
                        "timestamp": payload.get("metadata", {}).get("generated_at"), "rows": sorted(rows.items())[-55:]}
            if series:
                return series
        except (OSError, ValueError, KeyError, TypeError):
            continue
    return {}


def stooq(key, now):
    after = (now.date() - timedelta(days=100)).strftime("%Y%m%d")
    query = urlencode({"s": key.lower() + ".us", "i": "d", "d1": after})
    content = request("https://stooq.com/q/d/l/?" + query)

    def parse(fields):
        day = date.fromisoformat(fields["Date"])
        close = number(fields.get("Close"))
        return [day.isoformat(), close] if close is not None and final_daily_date(day, now) else None

    # This fallback can use dividend-adjusted values. Preserve the price basis
    # of the SPYM chart and the matched SPY/RSP market breadth series.
    return csv_rows(content, "Date", parse)


def yahoo(key, now):
    for host in ("query1.finance.yahoo.com", "query2.finance.yahoo.com"):
        try:
            rows = yahoo_once(key, now, host)
            if rows:
                return "yahoo", rows, None
        except (OSError, ValueError, KeyError, IndexError, TypeError):
            continue
    if key in {"IWM", "HYG", "JNK", "KRE"}:
        rows = stooq(key, now)
        if rows:
            return "stooq", rows, None
    raise ValueError("Yahoo chart unavailable")


def vix(now):
    try:
        content = request("https://cdn.cboe.com/api/global/us_indices/daily_prices/VIX_History.csv")
        def parse(fields):
            day = datetime.strptime(fields["DATE"], "%m/%d/%Y").date()
            value = number(fields.get("CLOSE"))
            return [day.isoformat(), value] if value is not None and final_daily_date(day, now) else None
        rows = csv_rows(content, "DATE", parse)
        if rows:
            return "cboe", rows, None
    except (OSError, ValueError):
        pass
    return yahoo("VIX", now)


def fred(key, now):
    code = FRED[key]
    after = now.date() - timedelta(days=100)
    params = urlencode({"id": code, "cosd": after.isoformat()})
    content = request("https://fred.stlouisfed.org/graph/fredgraph.csv?" + params)

    def parse(fields):
        value = number(fields.get(code))
        if value is None:
            return None
        day = date_key(fields.get("observation_date") or fields.get("DATE"))
        return [day, value] if day <= now.date().isoformat() else None

    return "fred", csv_rows(content, code, parse), None


def cnn(now):
    payload = json.loads(request(
        "https://production.dataviz.cnn.io/index/fearandgreed/graphdata",
        Referer="https://www.cnn.com/markets/fear-and-greed",
        Accept="application/json",
    ))
    reading = payload["fear_and_greed"]
    value = number(reading["score"])
    timestamp = datetime.fromisoformat(reading["timestamp"].replace("Z", "+00:00"))
    if value is None or not 0 <= value <= 100 or timestamp > now + timedelta(minutes=5):
        raise ValueError("invalid CNN reading")
    day = timestamp.astimezone(ET).date().isoformat()
    rows = []
    for point in payload.get("fear_and_greed_historical", {}).get("data", []):
        score = number(point.get("y"))
        stamp = number(point.get("x"))
        if score is None or stamp is None or not 0 <= score <= 100:
            continue
        observed = datetime.fromtimestamp(stamp / 1000, timezone.utc).date().isoformat()
        if observed <= day:
            rows.append([observed, score])
    rows.append([day, value])
    return "cnn", rows, timestamp.astimezone(timezone.utc).isoformat()


def pull(key, now):
    if key == "VIX":
        return vix(now)
    if key in FRED:
        return fred(key, now)
    if key == "FEAR":
        return cnn(now)
    return yahoo(key, now)


def merge(existing, results, now, row_limit=90):
    if results is None:
        return {**existing, "status": "retained"}
    source, rows, timestamp = results
    if not rows:
        return {**existing, "status": "retained"}
    previous = existing.get("rows", [])
    newest = max(row[0] for row in rows)
    if previous and newest < previous[-1][0]:
        return {**existing, "status": "retained"}
    if timestamp and existing.get("timestamp"):
        if datetime.fromisoformat(timestamp.replace("Z", "+00:00")) < datetime.fromisoformat(existing["timestamp"].replace("Z", "+00:00")):
            return {**existing, "status": "retained"}
    matching_basis = source == existing.get("source") or source == "yahoo" and existing.get("source") == "investing"
    combined = {row[0]: row for row in previous} if matching_basis else {}
    combined.update({row[0]: row for row in rows})
    updated = {
        "source": source,
        "status": "fetched",
        "rows": [combined[day] for day in sorted(combined)[-row_limit:]],
        "fetchedAt": now.astimezone(timezone.utc).isoformat(),
    }
    if timestamp:
        updated["timestamp"] = timestamp
    return updated


def write_snapshot(data):
    payload = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
    for path, text in ((DATA, payload + "\n"), (DATA.with_name("initial-data.js"), "window.MARKET_DATA = " + payload + ";\n")):
        temporary = path.with_suffix(path.suffix + ".tmp")
        temporary.write_text(text, encoding="utf-8")
        temporary.replace(path)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check-only", action="store_true", help="check sources without writing the snapshot")
    args = parser.parse_args()
    now = datetime.now(ET).replace(microsecond=0)
    data = json.loads(DATA.read_text(encoding="utf-8"))
    for key in dict.fromkeys(("IGOAS", *FOCUS_SYMBOLS, *EQUITY_INDICES)):
        data["series"].setdefault(key, {"rows": []})
    errors = []
    with ThreadPoolExecutor(max_workers=8) as pool:
        pending = {pool.submit(pull, key, now): key for key in data["series"]}
        trends = {symbol: pool.submit(trend_snapshot, symbol, now) for symbol in FOCUS_SYMBOLS}
        charts = {(symbol, span): pool.submit(intraday_snapshot, symbol, span)
                  for symbol in FOCUS_SYMBOLS for span in ("1d", "5d")}
        breadth = pool.submit(breadth_snapshot, now)
        for future in as_completed(pending):
            key = pending[future]
            try:
                results = future.result()
            except (OSError, ValueError, KeyError, IndexError, TypeError) as exc:
                print(f"{key}: {type(exc).__name__}: {exc}")
                results = None
            data["series"][key] = merge(data["series"][key], results, now, 310 if key in EXTENDED_DAILY else 90)
            status = data["series"][key]["status"]
            if status == "retained":
                errors.append(key)
            print(f"{key}: {status} {data['series'][key]['rows'][-1][0] if data['series'][key]['rows'] else '—'}")
        for key, future in trends.items():
            updated_trend = future.result()
            prior = data.get("trend", {}).get(key, {})
            if updated_trend and updated_trend["basisDate"] >= prior.get("basisDate", ""):
                data.setdefault("trend", {})[key] = updated_trend
        for (symbol, span), future in charts.items():
            updated = future.result()
            if not updated:
                continue
            entry = data.setdefault("etfCharts", {}).setdefault(symbol, {})
            key, stamp = ("quote", "time") if span == "1d" else ("fiveDays", "asOf")
            if updated[stamp] >= entry.get(key, {}).get(stamp, 0):
                entry[key] = updated
        for key, updated in breadth.result().items():
            saved = data.setdefault("breadth", {}).get(key, {}).get("rows", [])
            if not saved or updated["rows"][-1][0] >= saved[-1][0]:
                data["breadth"][key] = updated
    data["checkedAt"] = now.astimezone(timezone.utc).isoformat()
    if not args.check_only:
        write_snapshot(data)
    if len(errors) == len(data["series"]):
        raise SystemExit("No source supplied a usable observation.")
    if errors:
        print("Retained: " + ", ".join(sorted(errors)))


if __name__ == "__main__":
    main()
