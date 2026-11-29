// Vercel serverless function: GET /api/data
// Pulls live data (Yahoo Finance, CFTC, Google News, optional FRED), computes indicators + entry score.
const UA = { headers: { "User-Agent": "Mozilla/5.0" } };
const j = async (u) => (await fetch(u, UA)).json();
const t = async (u) => (await fetch(u, UA)).text();

async function yq(sym, range = "1y", interval = "1d") {
  const r = (await j(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=${range}&interval=${interval}`)).chart.result[0];
  const ts = r.timestamp, c = r.indicators.quote[0].close;
  const rows = ts.map((x, i) => [x * 1000, c[i]]).filter((x) => x[1] != null);
  return { price: r.meta.regularMarketPrice, closes: rows.map((x) => x[1]), rows };
}
const sma = (a, n) => a.slice(-n).reduce((s, x) => s + x, 0) / Math.min(n, a.length);
const chg = (a, n) => ((a[a.length - 1] / a[a.length - 1 - n]) - 1) * 100;
function rsi(a, n = 14) {
  let g = 0, l = 0;
  for (let i = a.length - n; i < a.length; i++) { const d = a[i] - a[i - 1]; d > 0 ? (g += d) : (l -= d); }
  return l === 0 ? 100 : 100 - 100 / (1 + g / l);
}
const clamp = (x) => Math.max(-1, Math.min(1, x));

async function cot(code) {
  const u = "https://publicreporting.cftc.gov/resource/72hh-3qpy.json?cftc_contract_market_code=" + code + "&$order=report_date_as_yyyy_mm_dd DESC&$limit=156";
  const d = await j(encodeURI(u));
  const net = d.map((x) => +x.m_money_positions_long_all - +x.m_money_positions_short_all);
  const lo = Math.min(...net), hi = Math.max(...net);
  return { date: d[0].report_date_as_yyyy_mm_dd.slice(0, 10), net: net[0], prev: net[1], pct: ((net[0] - lo) / (hi - lo)) * 100 };
}

async function news(m) {
  const q = encodeURIComponent(m + " price OR Federal Reserve OR Fed rate when:2d");
  const x = await t(`https://news.google.com/rss/search?q=${q}&hl=en-IN&gl=IN&ceid=IN:en`);
  const items = [...x.matchAll(/<item>[\s\S]*?<title>([\s\S]*?)<\/title>[\s\S]*?<link>([\s\S]*?)<\/link>/g)].slice(0, 12);
  const bull = /(rate cut|dovish|safe[- ]haven|rall(y|ies)|surge|jump|rises?|record|weak dollar|easing|buying)/i;
  const bear = /(rate hike|hawkish|slump|plunge|falls?|drops?|rout|sell-?off|strong dollar|higher for longer|selling)/i;
  return items.map((m) => {
    const title = m[1].replace(/<!\[CDATA\[|\]\]>/g, "").replace(/&amp;/g, "&").replace(/&#39;/g, "'");
    return { title, link: m[2].trim(), s: bull.test(title) ? 1 : bear.test(title) ? -1 : 0 };
  });
}

async function fred(id) {
  if (!process.env.FRED_API_KEY) return null;
  const d = await j(`https://api.stlouisfed.org/fred/series/observations?series_id=${id}&api_key=${process.env.FRED_API_KEY}&file_type=json&sort_order=desc&limit=25`);
  return d.observations.filter((o) => o.value !== ".").map((o) => +o.value);
}

function authOk(req) {
  const pw = process.env.ACCESS_PASSWORD; if (!pw) return true;
  const k = String((req.headers && req.headers["x-access-key"]) || ""); if (k.length !== pw.length) return false;
  let d = 0; for (let i = 0; i < k.length; i++) d |= k.charCodeAt(i) ^ pw.charCodeAt(i);
  return d === 0;
}
module.exports = async (req, res) => {
  if (!authOk(req)) { res.setHeader("Cache-Control", "no-store"); return res.status(401).json({ error: "auth" }); }
  const isSi = req.query.m === "silver", safe = (p) => p.catch(() => null);
  const [gc, dxy, y10, inr, vix, si, spx, etf, goldM, cotD, nws, tips] = await Promise.all([
    safe(yq("GC=F")), safe(yq("DX-Y.NYB")), safe(yq("^TNX")), safe(yq("INR=X")), safe(yq("^VIX")),
    safe(yq("SI=F")), safe(yq("^GSPC")), safe(yq(isSi ? "SILVERBEES.NS" : "GOLDBEES.NS")), safe(yq(isSi ? "SI=F" : "GC=F", "10y", "1mo")),
    safe(cot(isSi ? "084691" : "088691")), safe(news(isSi ? "silver" : "gold")), safe(fred("DFII10")),
  ]);
  const gold = isSi ? si : gc, silver = si;
  if (!gold) return res.status(502).json({ error: "Price feed unavailable" });

  const g = gold.closes, S = [];
  const add = (name, value, read, score, w) => S.push({ name, value, read, score: clamp(score), w });

  const r = rsi(g), m50 = sma(g, 50), m200 = sma(g, 200), hi = Math.max(...g), dd = (g[g.length - 1] / hi - 1) * 100;
  add("RSI (14)", r.toFixed(1), r < 35 ? "Oversold" : r > 70 ? "Overbought" : "Neutral", r < 35 ? 1 : r > 70 ? -1 : (50 - r) / 30, 2);
  add("Price vs 200-DMA", ((gold.price / m200 - 1) * 100).toFixed(1) + "%", gold.price > m200 ? "Long-term uptrend intact" : "Below long-term trend", gold.price > m200 ? 0.5 : -0.5, 1.5);
  add("Price vs 50-DMA", ((gold.price / m50 - 1) * 100).toFixed(1) + "%", gold.price > m50 ? "Short-term strength" : "Short-term weakness", (m50 - gold.price) / m50 * 10, 1);
  add("Drawdown from 1y high", dd.toFixed(1) + "%", dd < -10 ? "Deep correction (value zone)" : dd < -5 ? "Pullback" : "Near highs", clamp(-dd / 12) , 1.5);
  if (dxy) add("US Dollar Index 20d", chg(dxy.closes, 20).toFixed(2) + "%", chg(dxy.closes, 20) < 0 ? "Weaker USD supports gold" : "Stronger USD pressures gold", -chg(dxy.closes, 20) / 2, 2);
  if (y10) add("US 10Y yield 20d (bp)", ((y10.closes.at(-1) - y10.closes.at(-21)) * 10).toFixed(0), y10.closes.at(-1) < y10.closes.at(-21) ? "Falling yields support gold" : "Rising yields pressure gold", -(y10.closes.at(-1) - y10.closes.at(-21)) / 0.3, 2);
  if (tips) add("10Y real yield (FRED)", tips[0].toFixed(2) + "%", tips[0] < tips[tips.length - 1] ? "Falling real yields: bullish" : "Rising real yields: bearish", (tips[tips.length - 1] - tips[0]) / 0.25, 2.5);
  if (vix) add("VIX", vix.price.toFixed(1), vix.price > 22 ? "Risk-off: haven demand" : "Calm markets", (vix.price - 18) / 15, 0.75);
  if (gc && si) { const ra = gc.price / si.price; add("Gold/Silver ratio", ra.toFixed(1), ra > 85 ? "Silver cheap vs gold" : ra < 70 ? "Silver rich vs gold" : "Normal range", isSi ? (ra - 80) / 30 : (80 - ra) / 30, 0.75); }
  if (isSi && spx) add("S&P 500 20d (industrial demand)", chg(spx.closes, 20).toFixed(2) + "%", chg(spx.closes, 20) > 0 ? "Risk-on supports silver" : "Risk-off weighs on silver", chg(spx.closes, 20) / 5, 1.25);
  if (cotD) add("COT managed-money net (3y pctile)", cotD.pct.toFixed(0) + "%", cotD.pct < 30 ? "Speculators washed out (contrarian buy)" : cotD.pct > 80 ? "Crowded long" : "Mid-range", (50 - cotD.pct) / 40, 1.5);
  if (goldM) {
    const by = Array.from({ length: 12 }, () => []);
    for (let i = 1; i < goldM.rows.length; i++) by[new Date(goldM.rows[i][0]).getMonth()].push(goldM.rows[i][1] / goldM.rows[i - 1][1] - 1);
    const mo = new Date().getMonth(), a = by[mo], avg = (a.reduce((s, x) => s + x, 0) / a.length) * 100;
    add("Seasonality (this month, 10y)", avg.toFixed(2) + "%", `${Math.round((a.filter((x) => x > 0).length / a.length) * 100)}% of years up`, avg / 2, 0.75);
    var season = by.map((a) => +(((a.reduce((s, x) => s + x, 0) / a.length) * 100).toFixed(2)));
  }
  if (nws && nws.length) { const ns = nws.reduce((s, x) => s + x.s, 0) / nws.length; add("Headline sentiment (48h)", ns.toFixed(2), ns > 0.1 ? "Bullish tone" : ns < -0.1 ? "Bearish tone" : "Mixed", ns * 2, 0.75); }

  const W = S.reduce((s, x) => s + x.w, 0), raw = S.reduce((s, x) => s + x.score * x.w, 0) / W;
  const score = Math.round(50 + raw * 50);
  const verdict = score >= 65 ? "Favourable: staggered buying justified" : score >= 50 ? "Leaning positive: start small tranches" : score >= 35 ? "Neutral/cautious: wait for confirmation" : "Unfavourable: hold off";

  res.setHeader("Cache-Control", "s-maxage=60, stale-while-revalidate=120");
  res.json({
    ts: Date.now(), score, verdict, signals: S, season,
    mkt: { metal: isSi ? "silver" : "gold", xau: gold.price, usdinr: inr?.price, dxy: dxy?.price, y10: y10?.price, vix: vix?.price, silver: silver?.price, spx: spx?.price, goldbees: etf?.price, xauChg1d: chg(g, 1), xauChg5d: chg(g, 5), spark: g.slice(-90) },
    cot: cotD, news: nws || [], realYield: !!tips,
  });
};
