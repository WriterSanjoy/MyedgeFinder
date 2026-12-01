// GET /api/signals: live indicator values for the terminal (Yahoo, FRED, CFTC, Google News RSS)
const UA = { headers: { "User-Agent": "Mozilla/5.0" } };
const C = new Map();
const memo = (k, ttl, fn) => { const h = C.get(k); if (h && Date.now() - h.t < ttl) return h.p; const p = fn(); C.set(k, { t: Date.now(), p }); p.catch(() => C.delete(k)); return p; };
const get = async (u) => {
  for (let i = 0; i < 3; i++) {
    const r = await fetch(u, UA), tx = await r.text();
    if (r.ok) return tx;
    if (i === 2 || ![429, 500, 502, 503].includes(r.status)) throw new Error("HTTP " + r.status + " " + tx.slice(0, 50));
    await new Promise((z) => setTimeout(z, 400 * (i + 1)));
  }
};
// prices refresh fast (15 s); weekly/monthly series 5 min; FRED, CFTC, news 10 min
const ttlFor = (u) => (/twelvedata/.test(u) ? 60000 : /range=1y&interval=1d/.test(u) || /stooq|gold-api/.test(u) ? 15000 : /yahoo/.test(u) ? 300000 : 600000);
// Twelve Data free plan = 800 calls/day: cached 60 s and capped per day (TD_DAILY_LIMIT, default 700); over the cap the free sources take over
let tdDay = "", tdCount = 0;
const tdAllowed = () => { const d = new Date().toISOString().slice(0, 10); if (d !== tdDay) { tdDay = d; tdCount = 0; } return ++tdCount <= (+process.env.TD_DAILY_LIMIT || 700); };
const t = (u) => memo(u, ttlFor(u), () => get(u));
const j = async (u) => { const tx = await t(u); try { return JSON.parse(tx); } catch (e) { throw new Error("bad JSON: " + tx.slice(0, 60)); } };
// SPDR Gold Shares (GLD) daily tonnes in trust, issuer archive. Best effort: if the layout changes it fails loudly in diag.
async function gldFlow() {
  const tx = await t("https://www.spdrgoldshares.com/assets/dynamic/GLD/GLD_US_archive_EN.csv");
  const lines = tx.split(/\r?\n/).map((l) => l.replace(/"([^"]*)"/g, (m, g) => g.replace(/,/g, ""))), hi = lines.findIndex((l) => /date/i.test(l) && /tonne/i.test(l));
  if (hi < 0) throw new Error("GLD csv: header not found");
  const ci = lines[hi].split(",").findIndex((c) => /tonne/i.test(c));
  const rows = lines.slice(hi + 1).map((l) => l.split(",")).map((c) => [Date.parse(c[0]), parseFloat(c[ci])]).filter((r) => r[0] > 0 && r[1] > 0).sort((a, b) => a[0] - b[0]);
  if (rows.length < 30) throw new Error("GLD csv: too few rows");
  const last = rows[rows.length - 1], prev = rows[rows.length - 21];
  return { t: last[1], chg20: last[1] - prev[1], time: last[0], date: new Date(last[0]).toISOString().slice(0, 10) };
}
// Stooq CSV (Date,Open,High,Low,Close): second free spot source
async function stooq(sym, i, keep) {
  const rows = (await t(`https://stooq.com/q/d/l/?s=${sym}&i=${i}`)).trim().split("\n").slice(1).map((l) => l.split(",")).filter((c) => c.length >= 5 && +c[4] > 0).slice(-keep).map((c) => [Date.parse(c[0]), +c[4], +c[2], +c[3]]);
  if (rows.length < 5) throw new Error("stooq: no rows");
  return { price: rows[rows.length - 1][1], time: rows[rows.length - 1][0], closes: rows.map((r) => r[1]), highs: rows.map((r) => r[2]), lows: rows.map((r) => r[3]), rows };
}
const safe = (p) => p.catch(() => null);
const sma = (a, n) => a.slice(-n).reduce((s, x) => s + x, 0) / Math.min(n, a.length);
const pc = (a, n) => (a[a.length - 1] / a[a.length - 1 - n] - 1) * 100;
const fmtN = (x) => Number(x).toLocaleString("en-US", { maximumFractionDigits: 1 });
const sg = (x, d = 1) => (x >= 0 ? "+" : "") + x.toFixed(d);
const tr = (d, e = 0) => (d > e ? "UP" : d < -e ? "DOWN" : "FLAT");
const cl = (x) => Math.max(-2, Math.min(2, Math.round(x)));

async function yq(sym, range = "1y", interval = "1d") {
  const ch = (await j(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=${range}&interval=${interval}`)).chart;
  if (!ch || !ch.result || !ch.result[0]) throw new Error((ch && ch.error && (ch.error.description || ch.error.code)) || "no data");
  const r = ch.result[0];
  const q = r.indicators.quote[0], rows = r.timestamp.map((x, i) => [x * 1000, q.close[i], (q.high || [])[i], (q.low || [])[i]]).filter((x) => x[1] != null);
  return { price: r.meta.regularMarketPrice, time: (r.meta.regularMarketTime || 0) * 1000, closes: rows.map((x) => x[1]), highs: rows.map((x) => x[2] ?? x[1]), lows: rows.map((x) => x[3] ?? x[1]), rows };
}
function rsi(a, n = 14) {
  let g = 0, l = 0;
  for (let i = a.length - n; i < a.length; i++) { const d = a[i] - a[i - 1]; d > 0 ? (g += d) : (l -= d); }
  return l === 0 ? 100 : 100 - 100 / (1 + g / l);
}
async function fred(id, n) {
  if (!process.env.FRED_API_KEY) return null;
  const d = await j(`https://api.stlouisfed.org/fred/series/observations?series_id=${id}&api_key=${process.env.FRED_API_KEY}&file_type=json&sort_order=desc&limit=${n}`);
  return d.observations.filter((o) => o.value !== ".").map((o) => +o.value); // newest first
}
async function cot(code) {
  const d = await j(encodeURI("https://publicreporting.cftc.gov/resource/72hh-3qpy.json?cftc_contract_market_code=" + code + "&$order=report_date_as_yyyy_mm_dd DESC&$limit=156"));
  const net = d.map((x) => +x.m_money_positions_long_all - +x.m_money_positions_short_all);
  const lo = Math.min(...net), hi = Math.max(...net);
  const sn = d.map((x) => +x.nonrept_positions_long_all - +x.nonrept_positions_short_all).filter(Number.isFinite), sl = Math.min(...sn), sh = Math.max(...sn);
  return { date: d[0].report_date_as_yyyy_mm_dd.slice(0, 10), net: net[0], prev: net[1], peak: hi, pct: ((net[0] - lo) / (hi - lo)) * 100, small: sn.length > 20 && sh > sl ? { net: sn[0], prev: sn[1], pct: ((sn[0] - sl) / (sh - sl)) * 100 } : null };
}
const dov = /(rate cuts?|cuts?|eas(e|ing)|dovish|lower rates|downside risks|labor market (weak|soft|cool))/i;
const hawk = /(hike|hawkish|no rush|patien|higher for longer|sticky|inflation (risk|pressure)|hold|restrictive|premature)/i;
async function speaker(id, name) {
  const x = await t(`https://news.google.com/rss/search?q=${encodeURIComponent('"' + name + '" Fed when:14d')}&hl=en-US&gl=US&ceid=US:en`);
  const m = x.match(/<item>[\s\S]*?<title>([\s\S]*?)<\/title>[\s\S]*?<link>([\s\S]*?)<\/link>[\s\S]*?<pubDate>([\s\S]*?)<\/pubDate>/);
  if (!m) return null;
  const title = m[1].replace(/<!\[CDATA\[|\]\]>/g, "").replace(/&amp;/g, "&").replace(/&#39;/g, "'");
  return { id, score: dov.test(title) && !hawk.test(title) ? 1 : hawk.test(title) && !dov.test(title) ? -1 : 0, quote: title, link: m[2].trim(), date: new Date(m[3]).toISOString().slice(0, 10) };
}

async function headlines(w) {
  const x = await t(`https://news.google.com/rss/search?q=${encodeURIComponent(w + " price OR Federal Reserve OR Fed rate hike when:2d")}&hl=en-US&gl=US&ceid=US:en`);
  const bull = /(rate cuts?|dovish|safe[- ]haven|rall(y|ies)|surge|jumps?|rises?|record|weak dollar|easing|buying)/i;
  const bear = /(rate hikes?|hawkish|slump|plunge|falls?|drops?|rout|sell-?off|strong dollar|higher for longer|selling|lowest|one-year low)/i;
  const it = [...x.matchAll(/<item>[\s\S]*?<title>([\s\S]*?)<\/title>/g)].slice(0, 15).map((m) => m[1].replace(/<!\[CDATA\[|\]\]>/g, "").replace(/&amp;/g, "&").replace(/&#39;/g, "'"));
  const sc = it.map((h) => (bull.test(h) && !bear.test(h) ? 1 : bear.test(h) && !bull.test(h) ? -1 : 0));
  return { avg: sc.reduce((a, b) => a + b, 0) / (sc.length || 1), n: it.length, top: it.slice(0, 2) };
}
async function relDates(id) {
  if (!process.env.FRED_API_KEY) return null;
  const today = new Date().toISOString().slice(0, 10);
  const d = await j(`https://api.stlouisfed.org/fred/release/dates?release_id=${id}&api_key=${process.env.FRED_API_KEY}&file_type=json&realtime_start=${today}&include_release_dates_with_no_data=true&sort_order=asc&limit=5`);
  return d.release_dates.map((x) => x.date).find((x) => x >= today) || null;
}
// Official FOMC schedule (federalreserve.gov): [first day, decision day]. Update when the Fed publishes new dates.
const FOMC = [["2026-12-08", "2026-12-09"], ["2027-01-26", "2027-01-27"], ["2027-03-16", "2027-03-17"], ["2027-04-27", "2027-04-28"], ["2027-06-08", "2027-06-09"]];
function fomcNext() {
  const today = new Date().toISOString().slice(0, 10), m = FOMC.find((x) => x[1] >= today);
  if (!m) return null;
  const d1 = new Date(m[0] + "T00:00:00Z"), bs = new Date(d1), be = new Date(m[1] + "T00:00:00Z");
  bs.setUTCDate(d1.getUTCDate() - ((d1.getUTCDay() + 1) % 7) - 7); be.setUTCDate(be.getUTCDate() + 1);
  const f = (d) => d.toISOString().slice(0, 10);
  return { decision: m[1], blackoutFrom: f(bs), blackoutTo: f(be) };
}

// Optional shared password: set ACCESS_PASSWORD in Vercel and every data request must send it in the x-access-key header
function authOk(req) {
  const pw = process.env.ACCESS_PASSWORD; if (!pw) return true;
  const k = String((req.headers && req.headers["x-access-key"]) || ""); if (k.length !== pw.length) return false;
  let d = 0; for (let i = 0; i < k.length; i++) d |= k.charCodeAt(i) ^ pw.charCodeAt(i);
  return d === 0;
}

module.exports = async (req, res) => {
  if (!authOk(req)) { res.setHeader("Cache-Control", "no-store"); return res.status(401).json({ error: "auth" }); }
  const isSi = (req.query && req.query.m) === "silver", nm = isSi ? "Silver" : "Gold", SP = isSi ? "XAGUSD=X" : "XAUUSD=X", FT = isSi ? "SI=F" : "GC=F"; // spot symbol, futures fallback
  const diag = [], sf = (n, p) => p.then((v) => { diag.push({ s: n, ok: true, price: v.price ?? v.t, age: v.time ? Math.round((Date.now() - v.time) / 1000) : null }); return v; }).catch((e) => { diag.push({ s: n, ok: false, err: String((e && e.message) || e).slice(0, 90) }); return null; }); // ?m=gold|silver
  const [sd, sw, sm, fd, dxy, inr, inrM, vix, cotD, tips, tU, tL, eff, pce, unr, pay, hy, dgs2, dgs10, be10, nws, relC, relN, og, etf, spx, brent, gld, ...spk] = await Promise.all([
    sf("Yahoo " + SP, yq(SP)), safe(yq(SP, "2y", "1wk")), safe(yq(SP, "10y", "1mo")), sf("Yahoo " + FT, yq(FT)), safe(yq("DX-Y.NYB")), safe(yq("INR=X")), safe(yq("INR=X", "2y", "1mo")), safe(yq("^VIX")),
    safe(cot(isSi ? "084691" : "088691")), safe(fred("DFII10", 25)), safe(fred("DFEDTARU", 130)), safe(fred("DFEDTARL", 2)), safe(fred("DFF", 2)),
    safe(fred("PCEPILFE", 14)), safe(fred("UNRATE", 3)), safe(fred("PAYEMS", 3)), safe(fred("BAMLH0A0HYM2", 25)), safe(fred("DGS2", 70)), safe(fred("DGS10", 3)), safe(fred("T10YIE", 3)), safe(headlines(nm.toLowerCase())), safe(relDates(10)), safe(relDates(50)), safe(yq(isSi ? "XAUUSD=X" : "XAGUSD=X")), safe(yq(isSi ? "SILVERBEES.NS" : "GOLDBEES.NS", "1mo")), safe(yq("^GSPC")), safe(yq("BZ=F")), isSi ? null : sf("SPDR GLD holdings", gldFlow()),
    ...[["powell", "Jerome Powell"], ["waller", "Christopher Waller"], ["williams", "John Williams"], ["bowman", "Michelle Bowman"], ["goolsbee", "Austan Goolsbee"]].map(([i, n]) => safe(speaker(i, n))),
  ]);
  // Use the spot price (what ICE/LBMA quote). Chain: Yahoo spot -> Stooq spot -> COMEX futures (+ live spot price from gold-api).
  const near = (x) => !fd || Math.abs(x.price / fd.price - 1) < 0.03;
  let gd, gw, gm, src;
  if (sd && near(sd)) { gd = sd; gw = sw; gm = sm; src = "Spot (Yahoo " + SP + ")"; }
  else {
    const st = isSi ? "xagusd" : "xauusd", [d2, w2, m2] = await Promise.all([sf("Stooq " + st, stooq(st, "d", 400)), safe(stooq(st, "w", 110)), safe(stooq(st, "m", 125))]);
    if (d2 && near(d2)) { gd = d2; gw = w2; gm = m2; src = "Spot (Stooq " + st + ")"; }
    else if (fd) {
      gd = fd; gw = await safe(yq(FT, "2y", "1wk")); gm = await safe(yq(FT, "10y", "1mo")); src = "COMEX futures (spot feeds unavailable)";
      const lp = await sf("gold-api " + (isSi ? "XAG" : "XAU"), j("https://api.gold-api.com/price/" + (isSi ? "XAG" : "XAU")).then((x) => { if (!(x && +x.price > 0)) throw new Error("no price"); return { price: +x.price, time: x.updatedAt ? Date.parse(x.updatedAt) : Date.now() }; }));
      if (lp && near(lp)) { gd = Object.assign({}, fd, { price: lp.price }); src = "Spot price (gold-api.com) on COMEX history"; }
    }
  }
  if (gd && process.env.TWELVE_DATA_KEY && req.query && req.query.live === "1") {  // optional: real-time spot price from Twelve Data, history stays as chosen above
    if (!tdAllowed()) diag.push({ s: "Twelve Data " + (isSi ? "XAG" : "XAU"), ok: false, err: "daily budget reached, using free sources" });
    else { const td = await sf("Twelve Data " + (isSi ? "XAG" : "XAU"), j(`https://api.twelvedata.com/price?symbol=${isSi ? "XAG" : "XAU"}/USD&apikey=${process.env.TWELVE_DATA_KEY}`).then((x) => { if (!(+x.price > 0)) throw new Error(x.message || "no price"); return { price: +x.price, time: Date.now() }; }));
    if (td && near(td)) { gd = Object.assign({}, gd, { price: td.price, time: td.time }); src = "Spot (Twelve Data real-time)"; } }
  }
  let oth = og;  // other metal's price, for the gold/silver ratio
  if (!oth) oth = await sf("Stooq " + (isSi ? "xauusd" : "xagusd"), stooq(isSi ? "xauusd" : "xagusd", "d", 5));
  if (!oth) oth = await sf("Yahoo " + (isSi ? "GC=F" : "SI=F"), yq(isSi ? "GC=F" : "SI=F"));
  if (!gd) return res.status(502).json({ error: nm + " feed unavailable" });
  const g = gd.closes, ind = [], add = (o) => ind.push(o);
  const hi52 = Math.max(...gd.highs), lo52 = Math.min(...gd.lows), m200 = sma(g, 200), dist = (gd.price / m200 - 1) * 100;
  const ath = Math.max(hi52, ...(gm ? gm.highs : [])), dd = (gd.price / ath - 1) * 100;
  const athRow = gm ? gm.rows.reduce((a, r) => ((r[2] ?? r[1]) > (a[2] ?? a[1]) ? r : a)) : null, athDate = athRow ? new Date(athRow[0]).toLocaleString("en", { month: "short", year: "numeric" }) : "52w";
  const wc = gw ? gw.closes.slice(-15) : [], atrW = wc.length > 1 ? wc.slice(1).reduce((q, x, i) => q + Math.abs(x - wc[i]), 0) / (wc.length - 1) : gd.price * 0.04;

  if (tips) add({ id: "tips_yield", reading: tips[0].toFixed(2) + "%", benchmark: "2.00% neutral", trend: tr(tips[0] - tips[tips.length - 1], 0.03),
    score: tips[0] > 2.2 ? -2 : tips[0] > 1.8 ? -1 : tips[0] > 1.2 ? 0 : tips[0] > 0.7 ? 1 : 2, logic: `10Y real yield ${tips[0].toFixed(2)}% (${sg(tips[0] - tips[tips.length - 1], 2)} pts over ~1 month): the main opportunity-cost driver for gold.${dgs10 ? ` Nominal 10Y ${dgs10[0].toFixed(2)}%${be10 ? `, breakeven ${be10[0].toFixed(2)}%` : ""}.` : ""}` });
  if (dxy) { const ds = sma(dxy.closes, 200), dd2 = (dxy.price / ds - 1) * 100;
    add({ id: "dxy_index", reading: dxy.price.toFixed(2), benchmark: ds.toFixed(2) + " (200D SMA)", trend: tr(pc(dxy.closes, 20), 0.3), score: cl(-dd2 / 1.5), logic: `DXY is ${sg(dd2)}% versus its 200-day average; a weaker dollar helps XAU/USD.` }); }
  if (tU && tL && eff) { const d = tU[0] - tU[tU.length - 1];
    add({ id: "fed_funds", reading: `${tL[0].toFixed(2)}%–${tU[0].toFixed(2)}%`, benchmark: `Eff: ${eff[0].toFixed(2)}%`, trend: d < 0 ? "DOWN" : d > 0 ? "UP" : "FLAT", score: d < 0 ? 1 : d > 0 ? -1 : 0, logic: d < 0 ? "Target ceiling lower than 6 months ago: easing cycle active." : d > 0 ? "Target ceiling higher than 6 months ago: tightening." : "No change in the target range over 6 months." }); }
  if (pce && pce.length > 12) { const y = (pce[0] / pce[12] - 1) * 100;
    add({ id: "us_core_pce", reading: y.toFixed(1) + "% YoY", benchmark: "2.0% Fed target", trend: tr(pce[0] / pce[1] - pce[1] / pce[2], 0), score: y > 3.2 ? -1 : y < 2.5 ? 1 : 0, logic: `Core PCE at ${y.toFixed(1)}% YoY: ${y > 3.2 ? "sticky inflation limits Fed cuts" : y < 2.5 ? "cooling inflation leaves room for cuts" : "inflation roughly in the middle range"}.` }); }
  if (pay && unr) { const n = pay[0] - pay[1];
    add({ id: "us_nfp", reading: `${sg(n, 0)}k / ${unr[0]}%`, benchmark: `Unemp. 2 months ago ${unr[2]}%`, trend: unr[0] > unr[2] ? "UP" : unr[0] < unr[2] ? "DOWN" : "FLAT", score: n < 75 || unr[0] > unr[2] ? 1 : n > 200 ? -1 : 0, logic: "Weaker jobs data raises odds of Fed cuts, which supports gold; very strong data does the opposite." }); }
  if (hy) add({ id: "hy_spread", pillar: "US_MACRO", name: "US HY Credit Spread (Market Spreads)", reading: hy[0].toFixed(2) + "%", benchmark: "4.0% stress line", trend: tr(hy[0] - hy[hy.length - 1], 0.1), score: hy[0] > 5 ? 2 : hy[0] > 4 ? 1 : hy[0] < 3.2 ? -1 : 0, logic: "Widening credit spreads signal stress and haven demand; very tight spreads mean complacency." });
  if (cotD) {
    add({ id: "cot_net", reading: `${sg(cotD.net, 0).replace(/\B(?=(\d{3})+(?!\d))/g, ",")} Cts`, benchmark: `3Y peak ${cotD.peak.toLocaleString("en-US")}`, trend: tr(cotD.net - cotD.prev), score: cotD.pct < 20 ? 2 : cotD.pct < 35 ? 1 : cotD.pct < 65 ? 0 : cotD.pct < 80 ? -1 : -2, logic: `Managed-money net longs (CFTC report ${cotD.date}). Low readings mean speculators have already sold.` });
    add({ id: "cot_index", reading: cotD.pct.toFixed(1) + " / 100", benchmark: "<30 oversold, >80 crowded", trend: tr(cotD.net - cotD.prev), score: cotD.pct < 20 ? 2 : cotD.pct < 35 ? 1 : cotD.pct < 65 ? 0 : cotD.pct < 80 ? -1 : -2, logic: "Position of net longs within its 3-year range." });
  }
  add({ id: "dist_200dma", reading: `${sg(dist)}% ${dist < 0 ? "Below" : "Above"}`, benchmark: `200DMA: $${Math.round(m200).toLocaleString("en-US")}`, trend: tr(pc(g, 20), 1), score: dist < -8 ? -2 : dist < 0 ? -1 : dist < 8 ? 1 : 2, logic: `${nm} is ${Math.abs(dist).toFixed(1)}% ${dist < 0 ? "below" : "above"} its 200-day average; 52-week range $${Math.round(lo52)}–$${Math.round(hi52)}.` });
  if (gw) { const r = rsi(gw.closes);
    add({ id: "weekly_rsi", reading: `${r.toFixed(1)} (52w low $${Math.round(lo52).toLocaleString("en-US")})`, benchmark: "30 oversold, 70 overbought", trend: tr(gw.closes.at(-1) - gw.closes.at(-4)), score: r < 35 ? 1 : r > 70 ? -1 : 0, logic: `Weekly RSI ${r.toFixed(1)}: ${r < 35 ? "oversold, a possible base zone" : r > 70 ? "overbought" : "neutral"}.` }); }
  if (gm) { const by = Array.from({ length: 12 }, () => []), cm = new Date().getMonth(), win = [0, 1, 2, 3].map((k) => (cm + k) % 12);
    for (let i = 1; i < gm.rows.length; i++) by[new Date(gm.rows[i][0]).getMonth()].push(gm.rows[i][1] / gm.rows[i - 1][1] - 1);
    const all = win.flatMap((m) => by[m]), w = (all.reduce((s, x) => s + x, 0) / all.length) * 400, wr = Math.round((all.filter((x) => x > 0).length / all.length) * 100);
    const mn = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    add({ id: "seasonality_nov_feb", name: `${mn[win[0]]}–${mn[win[3]]} Seasonal Window (10Y)`, reading: `${sg(w)}% 4M avg`, benchmark: `${wr}% of months up`, trend: tr(w), score: w > 2 ? 2 : w > 0.5 ? 1 : w < -1 ? -1 : 0, logic: `Average gold return over the next four calendar months across the last 10 years.` }); }
  if (inr) { const c = pc(inr.closes, 60), l30 = inr.closes.slice(-30);
    add({ id: "usd_inr_trend", reading: "₹" + inr.price.toFixed(2), benchmark: `60d ${sg(c)}%`, trend: tr(c, 0.3), score: c > 3 ? 2 : c > 1 ? 1 : c < -1 ? -1 : 0, logic: `Rupee weakness (USD/INR ${sg(c)}% over 60 days) cushions Indian gold holders against a falling XAU/USD.` }); }
  if (vix) add({ id: "vix_risk", pillar: "TECHNICAL", name: "VIX Risk-On / Risk-Off Gauge", reading: vix.price.toFixed(1), benchmark: "20 = risk-off line", trend: tr(pc(vix.closes, 20), 3), score: vix.price > 25 ? 2 : vix.price > 20 ? 1 : vix.price < 14 ? -1 : 0, logic: "Rising fear gauge increases demand for gold as a haven; very low readings reduce it." });

  if (g.length > 200) { const r12 = (g[g.length - 1] / g[0] - 1) * 100;  // trend: the one rule that held up in the 2008-2026 back-test
    add({ id: "mom_12m", pillar: "TECHNICAL", name: "12-Month Return (trend)", reading: `${sg(r12)}%`, benchmark: "+5% / -5% trend lines", trend: tr(r12, 2), score: r12 > 15 ? 2 : r12 > 5 ? 1 : r12 < -15 ? -2 : r12 < -5 ? -1 : 0, logic: "Back-test 2008-2026 (gold): after a strongly positive 12-month return the next 6-12 months were stronger on average, after a return below -10% they were weaker." }); }
  { const r = rsi(g); add({ id: "daily_rsi", pillar: "TECHNICAL", name: "Daily RSI (14)", reading: r.toFixed(1), benchmark: "30 oversold, 70 overbought", trend: tr(g.at(-1) - g.at(-6)), score: r < 30 ? 2 : r < 40 ? 1 : r > 75 ? -2 : r > 65 ? -1 : 0, logic: `Daily RSI ${r.toFixed(1)}: ${r < 40 ? "oversold-leaning, short-term bounce odds improve" : r > 65 ? "overbought-leaning, chasing is risky" : "neutral"}.` }); }
  { const m5 = sma(g, 50), d50 = (gd.price / m5 - 1) * 100; add({ id: "dist_50dma", pillar: "TECHNICAL", name: "Price vs 50-Day Average", reading: `${sg(d50)}% ${d50 < 0 ? "Below" : "Above"}`, benchmark: `50DMA: ${m5.toFixed(isSi ? 2 : 0)}`, trend: tr(pc(g, 10), 1), score: d50 < -6 ? 1 : d50 > 6 ? -1 : 0, logic: "Mean-reversion read: stretched below the 50-day average favours buying dips; stretched above means chasing." }); }
  if (oth) { const ra = isSi ? oth.price / gd.price : gd.price / oth.price;  // gold/silver ratio, same reading for both metals
    add({ id: "gsr", pillar: "TECHNICAL", name: "Gold/Silver Ratio", reading: ra.toFixed(1), benchmark: "2008-2026: median 74, range 32-120", trend: tr(ra - 74, 3), score: ra >= 90 ? 2 : ra >= 75 ? 1 : ra < 50 ? -2 : ra < 60 ? -1 : 0, logic: `Ratio ${ra.toFixed(1)}. Back-test 2008-2026: weeks with the ratio at 75-90 were followed by gains in both metals (silver +11% over 26 weeks, 75% up at 52 weeks), 90 and over by much larger gains, under 60 by losses (silver -15% over 52 weeks). It rests on a few episodes and overlaps with other stress signals.` }); }
  if (isSi && spx) { const c = pc(spx.closes, 20); add({ id: "spx_risk", pillar: "US_MACRO", name: "S&P 500 20d (industrial demand)", reading: sg(c, 2) + "%", benchmark: "0% flat", trend: tr(c, 1), score: cl(c / 4), logic: "Silver is part industrial metal: rising equities support demand, falling equities weigh on it." }); }
  if (brent && brent.closes.length > 25) { const c = pc(brent.closes, 20);
    add({ id: "crude_oil", pillar: "INDIA_FX", name: "Brent Crude (rupee pressure, experimental)", reading: `$${brent.price.toFixed(1)} (${sg(c)}% 20d)`, benchmark: "±10% in 20 days = big move", trend: tr(c, 2), score: c > 10 ? 1 : c < -10 ? -1 : 0, logic: "India imports most of its oil: a sharp rise in crude pressures the rupee, which lifts the rupee price of gold. The effect on dollar gold is unclear, so this row is experimental and mainly affects the India leg." }); }
  if (gld) add({ id: "global_etf", name: "GLD Holdings: 20-Day Flow (SPDR archive)", reading: `${sg(gld.chg20)}t (GLD ${fmtN(gld.t)}t)`, benchmark: "±15t over 20 days = strong", trend: tr(gld.chg20, 2), score: gld.chg20 > 15 ? 2 : gld.chg20 > 5 ? 1 : gld.chg20 < -15 ? -2 : gld.chg20 < -5 ? -1 : 0, logic: `GLD tonnes held changed ${sg(gld.chg20)}t over 20 trading days (to ${gld.date}). GLDM, IAU and non-US funds are not included.` });
  if (cotD && cotD.small) add({ id: "retail_contrarian", name: "Small-Trader Positioning (CFTC, contrarian)", reading: `${cotD.small.pct.toFixed(0)}th pctile (net ${sg(cotD.small.net, 0)})`, benchmark: ">85 crowded long, <15 washed out", trend: tr(cotD.small.net - cotD.small.prev), score: cotD.small.pct > 85 ? -2 : cotD.small.pct > 70 ? -1 : cotD.small.pct < 15 ? 2 : cotD.small.pct < 30 ? 1 : 0, logic: "Non-reportable (small) futures traders, 3-year percentile. Contrarian: a crowded long is a warning, washed-out positioning is supportive." });
  if (dgs2 && dgs2.length > 60) { const c = (dgs2[0] - dgs2[60]) * 100;  // same sign in both halves of the back-test, for gold and for silver
    add({ id: "y2_chg_60", pillar: "US_MACRO", name: "2-Year Yield, 60-Day Change", reading: `${sg(c, 0)} bp`, benchmark: "±15 bp = a move that mattered", trend: tr(c, 5), score: c > 40 ? -2 : c > 15 ? -1 : c < -40 ? 2 : c < -15 ? 1 : 0, logic: "Back-test 2008-2026: after the 2-year yield rose over the prior 60 trading days the next 6-12 months were weaker for gold and silver, after it fell they were stronger. Weak, but the same sign in both halves for both metals." }); }
  if (dgs2 && eff) { const sp = (dgs2[0] - eff[0]) * 100;
    add({ id: "fomc_cut_prob", name: "Market-Implied Fed Path (2Y yield vs Fed Funds)", reading: `${sg(sp, 0)} bps (2Y ${dgs2[0].toFixed(2)}%)`, benchmark: `Fed Funds ${eff[0].toFixed(2)}%`, trend: tr(sp, 10), score: sp > 25 ? -2 : sp > 10 ? -1 : sp < -25 ? 2 : sp < -10 ? 1 : 0, logic: sp > 10 ? "2Y yield sits above the policy rate: markets are pricing further hikes, a headwind for gold." : sp < -10 ? "2Y yield below the policy rate: markets are pricing cuts, a tailwind for gold." : "2Y yield near the policy rate: no strong move priced." }); }
  if (nws && nws.n) add({ id: "news_tone", pillar: "FED_SPEAK", name: "Gold & Fed Headline Tone (48h)", reading: `${sg(nws.avg, 2)} (${nws.n} headlines)`, benchmark: "0.00 neutral", trend: tr(nws.avg, 0.1), score: nws.avg > 0.4 ? 2 : nws.avg > 0.15 ? 1 : nws.avg < -0.4 ? -2 : nws.avg < -0.15 ? -1 : 0, logic: "Keyword tone of the latest gold/Fed headlines. Latest: " + nws.top.join(" | ") });

  const mon = gm ? gm.rows.slice(-11) : [], im = inrM ? inrM.rows.slice(-11) : [];
  const monthly = mon.map((r, i) => { const d = new Date(r[0]); return { l: d.toLocaleString("en", { month: "short" }) + " ’" + String(d.getFullYear()).slice(2), xau: r[1], inr: im[i] ? im[i][1] : inr?.price }; });
  res.setHeader("Cache-Control", "s-maxage=15");
  res.json({ ts: Date.now(), m: isSi ? "silver" : "gold", src, diag, dist200: dist, ret12: g.length > 200 ? (g[g.length - 1] / g[0] - 1) * 100 : null, vix: vix ? vix.price : null, brent: brent ? brent.price : null, brentChg20: brent && brent.closes.length > 25 ? pc(brent.closes, 20) : null, priceTime: gd.time || null, fut: fd ? fd.price : null, ath, athDate, atrW, rsi14: rsi(g), m50: sma(g, 50), gsr: oth ? (isSi ? oth.price / gd.price : gd.price / oth.price) : null, etf: etf ? { price: etf.price, chg: pc(etf.closes, 1) } : null, cot: cotD, xau: gd.price, xauHi: hi52, xauLo: lo52, dd, usdinr: inr?.price, inrLo: inr ? Math.min(...inr.closes.slice(-30)) : null, inrHi: inr ? Math.max(...inr.closes.slice(-30)) : null,
    tips: tips?.[0], dxy: dxy?.price, dxySma: dxy ? sma(dxy.closes, 200) : null, tgt: tU && tL ? `${tL[0].toFixed(2)}%–${tU[0].toFixed(2)}%` : null, effr: eff?.[0],
    ind, speakers: spk.filter(Boolean), monthly, events: { fomc: fomcNext(), cpi: relC, nfp: relN }, fred: !!process.env.FRED_API_KEY });
};
