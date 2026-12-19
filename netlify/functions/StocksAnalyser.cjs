/**
 * Proxy IA & Moteur de Collecte Quantitative Multi-Sources (Netlify Function CJS)
 * Architecture : Cache Chaud Partagé + Résolution Ticker Euronext + OHLCV 1Y Quantitatif
 *               + Fondamentaux 2 Exercices (YoY) + Double RSS Dédupliqué + Macro Live + gemini-4-hydrogen
 */

const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

// Cache mémoire persistant sur conteneur chaud Netlify (partagé entre part1 / part2 / part3)
const DOSSIER_CACHE = new Map();
const MACRO_CACHE = { ts: 0, data: null };
const BENCHMARK_CACHE = { ts: 0, data: null };
const DOSSIER_TTL_MS = 180 * 1000;   // 3 minutes
const MACRO_TTL_MS = 300 * 1000;     // 5 minutes
const BENCHMARK_TTL_MS = 900 * 1000; // 15 minutes (CAC 40)

// Hiérarchie de fiabilité des sources de presse financière
const TIER1_SOURCES = /(reuters|bloomberg|financial times|les echos|les échos|zonebourse|amf|euronext|dow jones|afp|investir|agefi|alpha value|odd)/i;
const TIER2_SOURCES = /(boursorama|capital|la tribune|le revenu|easybourse|abcbourse|tradingsat|bfm|yahoo finance|morningstar|investing)/i;

function classifySourceTier(sourceName = "") {
  if (TIER1_SOURCES.test(sourceName)) return "TIER-1";
  if (TIER2_SOURCES.test(sourceName)) return "TIER-2";
  return "TIER-3";
}

function estimateAgeDays(dateStr) {
  if (!dateStr) return null;
  const ts = Date.parse(dateStr);
  if (!Number.isFinite(ts)) return null;
  return Math.max(0, Math.round((Date.now() - ts) / 86400000));
}

function escapeXmlAttr(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function roundTo(num, decimals = 2) {
  if (typeof num !== "number" || !Number.isFinite(num)) return null;
  const f = Math.pow(10, decimals);
  return Math.round((num + Number.EPSILON) * f) / f;
}

function formatCompactMoney(val, currency = "EUR") {
  if (typeof val !== "number" || !Number.isFinite(val)) return null;
  const abs = Math.abs(val);
  const sign = val < 0 ? "-" : "";
  const unit = currency === "USD" ? "$" : currency === "GBP" ? "£" : "€";
  if (abs >= 1e9) return `${sign}${(abs / 1e9).toFixed(2)} Md${unit}`;
  if (abs >= 1e6) return `${sign}${(abs / 1e6).toFixed(1)} M${unit}`;
  return `${sign}${Math.round(abs).toLocaleString("fr-FR")} ${unit}`;
}

function calcPctChange(current, previous) {
  if (typeof current !== "number" || typeof previous !== "number" || !Number.isFinite(current) || !Number.isFinite(previous) || previous === 0) {
    return null;
  }
  return roundTo(((current - previous) / Math.abs(previous)) * 100, 1);
}

function normalizeCacheKey(query) {
  return String(query || "").toLowerCase().replace(/\s+/g, " ").trim();
}

function normalizeHeadlineKey(title) {
  return String(title || "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, 42);
}

async function fetchJsonWithTimeout(url, timeoutMs = 1150) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": USER_AGENT,
        "Accept": "application/json, text/plain, */*"
      },
      signal: controller.signal
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    clearTimeout(timer);
    return null;
  }
}

async function fetchTextWithTimeout(url, timeoutMs = 950) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": USER_AGENT,
        "Accept": "application/rss+xml, application/xml, text/xml, text/html, */*"
      },
      signal: controller.signal
    });
    clearTimeout(timer);
    if (!res.ok) return "";
    return await res.text();
  } catch {
    clearTimeout(timer);
    return "";
  }
}

function chartDataCurrencyGuess(quote) {
  const sym = String(quote?.symbol || "").toUpperCase();
  if (sym.endsWith(".PA") || sym.endsWith(".AS") || sym.endsWith(".BR") || sym.endsWith(".DE") || sym.endsWith(".MI") || sym.endsWith(".LS")) return "EUR";
  if (sym.endsWith(".L")) return "GBP";
  return "EUR";
}

/**
 * 1. Résolution du ticker Euronext / Europe & actualités Yahoo Finance associées
 */
async function resolveInstrumentAndNews(query) {
  const cleanQuery = String(query || "").trim();
  if (!cleanQuery) return { bestQuote: null, news: [] };

  // Extraction d'un ticker éventuel entre parenthèses ex: "LVMH (MC)" -> "MC"
  const tickerMatch = cleanQuery.match(/\(([A-Z0-9.\-]{1,10})\)/i);
  const searchTerms = tickerMatch ? tickerMatch[1] : cleanQuery;

  const url = `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(searchTerms)}&quotesCount=6&newsCount=6&enableFuzzyQuery=false&lang=fr-FR&region=FR`;
  const json = await fetchJsonWithTimeout(url, 1000);
  const quotes = Array.isArray(json?.quotes) ? json.quotes : [];
  const rawNews = Array.isArray(json?.news) ? json.news : [];

  // Priorité aux places Euronext Paris (.PA), puis autres places européennes
  const isEuronextPa = (q) => String(q?.symbol || "").toUpperCase().endsWith(".PA");
  const isEuropean = (q) => /\.(PA|AS|BR|DE|MI|LS|L)$/i.test(String(q?.symbol || ""));
  const isEquity = (q) => !q?.quoteType || q.quoteType === "EQUITY" || q.quoteType === "ETF";

  const bestQuote =
    quotes.find((q) => isEquity(q) && isEuronextPa(q)) ||
    quotes.find((q) => isEquity(q) && isEuropean(q)) ||
    quotes.find((q) => isEquity(q)) ||
    quotes[0] ||
    null;

  const news = rawNews
    .map((n) => ({
      title: String(n?.title || "").trim(),
      source: String(n?.publisher || "Yahoo Finance").trim(),
      pubDate: n?.providerPublishTime
        ? new Date(n.providerPublishTime * 1000).toUTCString().slice(0, 16)
        : ""
    }))
    .filter((n) => n.title.length > 0);

  return { bestQuote, news };
}

/**
 * 2. Contexte macro rapide (VIX, US10Y + Courbes Souveraines BCE Bund/OAT 10Y) mis en cache 5 minutes
 */
async function fetchEcbSdmxLastValue(flowRef, key) {
  const url = `https://data-api.ecb.europa.eu/service/data/${flowRef}/${key}?lastNObservations=1&format=jsondata`;
  const json = await fetchJsonWithTimeout(url, 850);
  const series = json?.dataSets?.[0]?.series;
  if (!series) return null;
  const firstKey = Object.keys(series)[0];
  const obs = series[firstKey]?.observations;
  if (!obs) return null;
  const obsKey = Object.keys(obs)[0];
  const val = parseFloat(obs[obsKey]?.[0]);
  return Number.isFinite(val) ? roundTo(val, 2) : null;
}

async function fetchMacroContext() {
  if (MACRO_CACHE.data && Date.now() - MACRO_CACHE.ts < MACRO_TTL_MS) {
    return MACRO_CACHE.data;
  }
  const [vixJson, tnxJson, bund10y, oat10y] = await Promise.all([
    fetchJsonWithTimeout("https://query1.finance.yahoo.com/v8/finance/chart/%5EVIX?interval=1d&range=5d", 700),
    fetchJsonWithTimeout("https://query1.finance.yahoo.com/v8/finance/chart/%5ETNX?interval=1d&range=5d", 700),
    fetchEcbSdmxLastValue("YC", "B.DE.EUR.4F.G_N_A.SV_C_YM.SR_10Y"),
    fetchEcbSdmxLastValue("YC", "B.FR.EUR.4F.G_N_A.SV_C_YM.SR_10Y")
  ]);

  const vix = roundTo(vixJson?.chart?.result?.[0]?.meta?.regularMarketPrice, 2);
  const us10y = roundTo(tnxJson?.chart?.result?.[0]?.meta?.regularMarketPrice, 2);
  const oatBundSpreadBps = oat10y !== null && bund10y !== null ? Math.round((oat10y - bund10y) * 100) : null;
  const data = { vix, us10y, bund10y, oat10y, oatBundSpreadBps };
  if (vix !== null || us10y !== null || bund10y !== null || oat10y !== null) {
    MACRO_CACHE.ts = Date.now();
    MACRO_CACHE.data = data;
  }
  return data;
}

/**
 * 2b. Benchmark CAC 40 (^FCHI) mis en cache 15 minutes pour Bêta, Corrélation & Force Relative
 */
async function fetchCac40Benchmark() {
  if (BENCHMARK_CACHE.data && Date.now() - BENCHMARK_CACHE.ts < BENCHMARK_TTL_MS) {
    return BENCHMARK_CACHE.data;
  }
  const json = await fetchJsonWithTimeout(
    "https://query1.finance.yahoo.com/v8/finance/chart/%5EFCHI?interval=1d&range=1y",
    900
  );
  const result = json?.chart?.result?.[0];
  const timestamps = result?.timestamp || [];
  const rawCloses = result?.indicators?.quote?.[0]?.close || [];
  const byDate = new Map();
  const closes = [];
  for (let i = 0; i < timestamps.length; i++) {
    const c = rawCloses[i];
    if (typeof c === "number" && Number.isFinite(c)) {
      const dayKey = new Date(timestamps[i] * 1000).toISOString().slice(0, 10);
      byDate.set(dayKey, c);
      closes.push(c);
    }
  }
  if (closes.length < 30) return null;
  const last = closes[closes.length - 1];
  const data = {
    byDate,
    perf1m: closes.length > 21 ? calcPctChange(last, closes[closes.length - 22]) : null,
    perf3m: closes.length > 63 ? calcPctChange(last, closes[closes.length - 64]) : null,
    perf1y: calcPctChange(last, closes[0])
  };
  BENCHMARK_CACHE.ts = Date.now();
  BENCHMARK_CACHE.data = data;
  return data;
}

/**
 * 2c. API Officielle Open Data AMF BDIF (Déclarations Dirigeants DD & Positions Courtes Nettes PCN)
 */
async function fetchAmfBdifSignals(companyName) {
  const cleanName = String(companyName || "")
    .replace(/\b(s\.?a\.?|se|nv|group|groupe|holding|corp|inc)\b/gi, "")
    .trim();
  if (!cleanName || cleanName.length < 2) return { insiders: [], shorts: [], ok: false };

  const url = `https://bdif.amf-france.org/back/api/v1/informations?texte=${encodeURIComponent(cleanName)}&typesInformation=DD,PCN&size=6&from=0`;
  const json = await fetchJsonWithTimeout(url, 950);
  const hits = Array.isArray(json?.result) ? json.result : (Array.isArray(json?.hits) ? json.hits : []);
  const insiders = [];
  const shorts = [];

  for (const h of hits) {
    const type = String(h?.typeInformation || h?.type || "").toUpperCase();
    const date = String(h?.datePublication || h?.date || "").slice(0, 10);
    const title = String(h?.titre || h?.objet || h?.raisonSociale || "").trim();
    const entry = { date, type, summary: title.slice(0, 140) };
    if (type.includes("PCN") || /courte|short/i.test(title)) shorts.push(entry);
    else insiders.push(entry);
  }
  return { insiders: insiders.slice(0, 3), shorts: shorts.slice(0, 3), ok: hits.length > 0 };
}

/**
 * 3. Moteur Quantitatif OHLCV 1 An : Ichimoku + RSI(14) + SMA 20/50/200 + Volatilité + Max Drawdown + Volume Relatif + Bêta vs CAC 40
 */
async function fetchChartAndQuantMetrics(symbol, benchmarkData = null) {
  if (!symbol) return null;
  const json = await fetchJsonWithTimeout(
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=1y`,
    1150
  );
  const result = json?.chart?.result?.[0];
  if (!result) return null;

  const meta = result.meta || {};
  const timestamps = result.timestamp || [];
  const quote = result.indicators?.quote?.[0] || {};
  const rawHighs = quote.high || [];
  const rawLows = quote.low || [];
  const rawCloses = quote.close || [];
  const rawVols = quote.volume || [];

  // Filtrage aligné sur les bougies valides
  const bars = [];
  for (let i = 0; i < rawCloses.length; i++) {
    const c = rawCloses[i];
    const h = rawHighs[i];
    const l = rawLows[i];
    if (typeof c === "number" && Number.isFinite(c) && typeof h === "number" && typeof l === "number") {
      bars.push({
        dayKey: timestamps[i] ? new Date(timestamps[i] * 1000).toISOString().slice(0, 10) : null,
        high: h,
        low: l,
        close: c,
        volume: typeof rawVols[i] === "number" && Number.isFinite(rawVols[i]) ? rawVols[i] : 0
      });
    }
  }
  if (bars.length < 2) return null;

  const highs = bars.map((b) => b.high);
  const lows = bars.map((b) => b.low);
  const closes = bars.map((b) => b.close);
  const vols = bars.map((b) => b.volume);

  const price = roundTo(meta.regularMarketPrice ?? closes[closes.length - 1], 2);
  const prevClose = roundTo(meta.chartPreviousClose ?? closes[closes.length - 2] ?? price, 2);
  const dailyChangePct = calcPctChange(price, closes[closes.length - 2] ?? prevClose);

  // Performances multi-horizons
  const perf1m = closes.length > 21 ? calcPctChange(price, closes[closes.length - 22]) : null;
  const perf3m = closes.length > 63 ? calcPctChange(price, closes[closes.length - 64]) : null;
  const perf6m = closes.length > 126 ? calcPctChange(price, closes[closes.length - 127]) : null;
  const perf1y = closes.length > 20 ? calcPctChange(price, closes[0]) : null;

  // Moyennes mobiles simples (SMA)
  const calcSma = (arr, p) => (arr.length >= p ? roundTo(arr.slice(-p).reduce((a, b) => a + b, 0) / p, 2) : null);
  const sma20 = calcSma(closes, 20);
  const sma50 = calcSma(closes, 50);
  const sma200 = calcSma(closes, 200);

  let trendSignal = "Neutre";
  if (sma50 !== null && sma200 !== null) {
    if (price > sma50 && sma50 > sma200) trendSignal = "Haussière forte (Golden Cross)";
    else if (price < sma50 && sma50 < sma200) trendSignal = "Baissière (Death Cross)";
    else if (price > sma200) trendSignal = "Haussière de fond (> SMA200)";
    else trendSignal = "Consolidation / Rebond technique";
  }

  // RSI (14) Wilder simplifié
  let rsi14 = null;
  if (closes.length >= 15) {
    let gains = 0;
    let losses = 0;
    for (let i = closes.length - 14; i < closes.length; i++) {
      const diff = closes[i] - closes[i - 1];
      if (diff >= 0) gains += diff;
      else losses += Math.abs(diff);
    }
    const avgGain = gains / 14;
    const avgLoss = losses / 14;
    rsi14 = avgLoss === 0 ? 100 : roundTo(100 - 100 / (1 + avgGain / avgLoss), 1);
  }

  // Volatilité annualisée 30 jours (%)
  let volatility30dPct = null;
  if (closes.length >= 31) {
    const returns = [];
    for (let i = closes.length - 30; i < closes.length; i++) {
      if (closes[i - 1] > 0) returns.push(Math.log(closes[i] / closes[i - 1]));
    }
    if (returns.length > 5) {
      const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
      const variance = returns.reduce((acc, r) => acc + Math.pow(r - mean, 2), 0) / returns.length;
      volatility30dPct = roundTo(Math.sqrt(variance) * Math.sqrt(252) * 100, 1);
    }
  }

  // Max Drawdown sur 1 an (%)
  let maxPeak = closes[0];
  let maxDrawdown = 0;
  for (const c of closes) {
    if (c > maxPeak) maxPeak = c;
    const dd = maxPeak > 0 ? ((c - maxPeak) / maxPeak) * 100 : 0;
    if (dd < maxDrawdown) maxDrawdown = dd;
  }

  // Volume relatif vs moyenne 20 jours
  const lastVol = vols[vols.length - 1] || 0;
  const avgVol20 = vols.length >= 21 ? vols.slice(-21, -1).reduce((a, b) => a + b, 0) / 20 : 0;
  const relVolume = avgVol20 > 0 ? roundTo(lastVol / avgVol20, 2) : null;

  // Bêta, Corrélation & Force Relative vs CAC 40
  let betaCac40 = null;
  let corrCac40 = null;
  if (benchmarkData?.byDate) {
    const sRet = [];
    const mRet = [];
    for (let i = 1; i < bars.length; i++) {
      const dPrev = bars[i - 1].dayKey;
      const dCurr = bars[i].dayKey;
      if (!dPrev || !dCurr) continue;
      const mPrev = benchmarkData.byDate.get(dPrev);
      const mCurr = benchmarkData.byDate.get(dCurr);
      if (mPrev > 0 && mCurr > 0 && bars[i - 1].close > 0) {
        sRet.push((bars[i].close - bars[i - 1].close) / bars[i - 1].close);
        mRet.push((mCurr - mPrev) / mPrev);
      }
    }
    if (sRet.length >= 30) {
      const meanS = sRet.reduce((a, b) => a + b, 0) / sRet.length;
      const meanM = mRet.reduce((a, b) => a + b, 0) / mRet.length;
      let cov = 0, varM = 0, varS = 0;
      for (let i = 0; i < sRet.length; i++) {
        const ds = sRet[i] - meanS;
        const dm = mRet[i] - meanM;
        cov += ds * dm;
        varM += dm * dm;
        varS += ds * ds;
      }
      if (varM > 0) betaCac40 = roundTo(cov / varM, 2);
      if (varM > 0 && varS > 0) corrCac40 = roundTo(cov / Math.sqrt(varM * varS), 2);
    }
  }
  const rs1mVsCac = perf1m !== null && benchmarkData?.perf1m !== null ? roundTo(perf1m - benchmarkData.perf1m, 1) : null;
  const rs3mVsCac = perf3m !== null && benchmarkData?.perf3m !== null ? roundTo(perf3m - benchmarkData.perf3m, 1) : null;
  const rs1yVsCac = perf1y !== null && benchmarkData?.perf1y !== null ? roundTo(perf1y - benchmarkData.perf1y, 1) : null;

  // Position dans le range 52 semaines
  const high52 = roundTo(meta.fiftyTwoWeekHigh ?? Math.max(...highs), 2);
  const low52 = roundTo(meta.fiftyTwoWeekLow ?? Math.min(...lows), 2);
  const range52PosPct = high52 > low52 && price !== null
    ? roundTo(((price - low52) / (high52 - low52)) * 100, 0)
    : null;

  // Ichimoku Kinko Hyo
  const calcMidpoint = (period) => {
    if (highs.length < period || lows.length < period) return null;
    return roundTo((Math.max(...highs.slice(-period)) + Math.min(...lows.slice(-period))) / 2, 2);
  };
  const tenkan = calcMidpoint(9);
  const kijun = calcMidpoint(26);
  const senkouB = calcMidpoint(52);
  const senkouA = tenkan !== null && kijun !== null ? roundTo((tenkan + kijun) / 2, 2) : null;
  const close26Ago = closes.length >= 26 ? roundTo(closes[closes.length - 26], 2) : null;

  const kumoTop = senkouA !== null && senkouB !== null ? Math.max(senkouA, senkouB) : null;
  const kumoBottom = senkouA !== null && senkouB !== null ? Math.min(senkouA, senkouB) : null;
  const kumoPosition = price !== null && kumoTop !== null && kumoBottom !== null
    ? (price > kumoTop ? "Au-dessus du Kumo (Haussier)" : price < kumoBottom ? "Sous le Kumo (Baissier)" : "Dans le Kumo (Neutre)")
    : null;

  // ATR 14 & Niveaux d'exécution
  let atr14 = null;
  if (bars.length >= 15) {
    let trSum = 0;
    for (let i = bars.length - 14; i < bars.length; i++) {
      trSum += Math.max(
        bars[i].high - bars[i].low,
        Math.abs(bars[i].high - bars[i - 1].close),
        Math.abs(bars[i].low - bars[i - 1].close)
      );
    }
    atr14 = roundTo(trSum / 14, 2);
  }

  const suggestedSL = price && atr14 ? roundTo(Math.max(price * 0.84, price - 2 * atr14), 2) : (price ? roundTo(price * 0.91, 2) : null);
  const suggestedTP1 = price && atr14 ? roundTo(price + 3 * atr14, 2) : (price ? roundTo(price * 1.14, 2) : null);
  const suggestedTP2 = price && atr14 ? roundTo(price + 5 * atr14, 2) : (price ? roundTo(price * 1.24, 2) : null);
  const risk = price && suggestedSL && price > suggestedSL ? price - suggestedSL : null;
  const rr1 = risk && suggestedTP1 ? roundTo((suggestedTP1 - price) / risk, 2) : null;

  return {
    symbol,
    currency: meta.currency || "EUR",
    exchangeName: meta.fullExchangeName || meta.exchangeName || "Euronext",
    price,
    dailyChangePct,
    perf1m,
    perf3m,
    perf6m,
    perf1y,
    rs1mVsCac,
    rs3mVsCac,
    rs1yVsCac,
    betaCac40,
    corrCac40,
    high52,
    low52,
    range52PosPct,
    sma20,
    sma50,
    sma200,
    trendSignal,
    rsi14,
    volatility30dPct,
    maxDrawdown1yPct: roundTo(maxDrawdown, 1),
    relVolume,
    tenkan,
    kijun,
    senkouA,
    senkouB,
    kumoPosition,
    chikouStatus: price && close26Ago ? (price > close26Ago ? `Au-dessus des prix (${close26Ago})` : `Sous les prix (${close26Ago})`) : null,
    atr14,
    suggestedSL,
    suggestedTP1,
    suggestedTP2,
    rr1
  };
}

/**
 * 4. Fondamentaux comptables sur 2 exercices annuels + calculs YoY & ratios dérivés
 */
async function fetchFundamentalsDeep(symbol, currency = "EUR") {
  if (!symbol) return null;
  const types = [
    "annualTotalRevenue",
    "annualEBITDA",
    "annualOperatingIncome",
    "annualNetIncome",
    "annualFreeCashFlow",
    "annualTotalDebt",
    "annualCashAndCashEquivalents",
    "annualNetDebt",
    "annualStockholdersEquity",
    "annualBasicEPS",
    "annualDilutedAverageShares",
    "trailingMarketCap"
  ].join(",");

  const period2 = Math.floor(Date.now() / 1000);
  const period1 = period2 - 86400 * 1150; // ~38 mois pour capter 2 exercices annuels complets
  const url = `https://query1.finance.yahoo.com/ws/fundamentals-timeseries/v1/finance/timeseries/${encodeURIComponent(symbol)}?type=${types}&period1=${period1}&period2=${period2}`;
  const json = await fetchJsonWithTimeout(url, 1200);
  const results = json?.timeseries?.result;
  if (!Array.isArray(results)) return null;

  const extractLastTwo = (key) => {
    const seriesObj = results.find((r) => Array.isArray(r[key]) && r[key].length > 0);
    if (!seriesObj) return { last: null, prev: null };
    const arr = seriesObj[key];
    const toItem = (node) => ({
      raw: typeof node?.reportedValue?.raw === "number" && Number.isFinite(node.reportedValue.raw) ? node.reportedValue.raw : null,
      asOfDate: node?.asOfDate || null
    });
    return {
      last: toItem(arr[arr.length - 1]),
      prev: arr.length >= 2 ? toItem(arr[arr.length - 2]) : null
    };
  };

  const rev = extractLastTwo("annualTotalRevenue");
  const ebitda = extractLastTwo("annualEBITDA");
  const opInc = extractLastTwo("annualOperatingIncome");
  const netInc = extractLastTwo("annualNetIncome");
  const fcf = extractLastTwo("annualFreeCashFlow");
  const totalDebt = extractLastTwo("annualTotalDebt");
  const cash = extractLastTwo("annualCashAndCashEquivalents");
  const netDebtObj = extractLastTwo("annualNetDebt");
  const equity = extractLastTwo("annualStockholdersEquity");
  const eps = extractLastTwo("annualBasicEPS");
  const shares = extractLastTwo("annualDilutedAverageShares");
  const mcap = extractLastTwo("trailingMarketCap");

  const netDebtRaw = netDebtObj.last?.raw !== null && netDebtObj.last?.raw !== undefined
    ? netDebtObj.last.raw
    : (totalDebt.last?.raw !== null && cash.last?.raw !== null ? totalDebt.last.raw - cash.last.raw : null);

  const mcapRaw = mcap.last?.raw ?? null;
  const evRaw = mcapRaw !== null && netDebtRaw !== null ? mcapRaw + netDebtRaw : null;

  const ebitdaMargin = rev.last?.raw && ebitda.last?.raw ? roundTo((ebitda.last.raw / rev.last.raw) * 100, 1) : null;
  const operatingMargin = rev.last?.raw && opInc.last?.raw ? roundTo((opInc.last.raw / rev.last.raw) * 100, 1) : null;
  const netMargin = rev.last?.raw && netInc.last?.raw ? roundTo((netInc.last.raw / rev.last.raw) * 100, 1) : null;
  const fcfConversion = netInc.last?.raw && netInc.last.raw > 0 && fcf.last?.raw !== null ? roundTo((fcf.last.raw / netInc.last.raw) * 100, 0) : null;
  const roe = equity.last?.raw && equity.last.raw > 0 && netInc.last?.raw !== null ? roundTo((netInc.last.raw / equity.last.raw) * 100, 1) : null;
  const debtToEbitda = netDebtRaw !== null && ebitda.last?.raw && ebitda.last.raw > 0 ? roundTo(netDebtRaw / ebitda.last.raw, 2) : null;

  const evToEbitda = evRaw !== null && ebitda.last?.raw && ebitda.last.raw > 0 ? roundTo(evRaw / ebitda.last.raw, 1) : null;
  const evToSales = evRaw !== null && rev.last?.raw && rev.last.raw > 0 ? roundTo(evRaw / rev.last.raw, 2) : null;
  const pFcf = mcapRaw !== null && fcf.last?.raw && fcf.last.raw > 0 ? roundTo(mcapRaw / fcf.last.raw, 1) : null;
  const fcfYield = mcapRaw !== null && mcapRaw > 0 && fcf.last?.raw !== null ? roundTo((fcf.last.raw / mcapRaw) * 100, 1) : null;

  return {
    periodDate: rev.last?.asOfDate || netInc.last?.asOfDate || "Dernier exercice",
    revenueFormatted: formatCompactMoney(rev.last?.raw, currency),
    revenueYoY: calcPctChange(rev.last?.raw, rev.prev?.raw),
    ebitdaFormatted: formatCompactMoney(ebitda.last?.raw, currency),
    ebitdaYoY: calcPctChange(ebitda.last?.raw, ebitda.prev?.raw),
    netIncomeFormatted: formatCompactMoney(netInc.last?.raw, currency),
    netIncomeYoY: calcPctChange(netInc.last?.raw, netInc.prev?.raw),
    fcfFormatted: formatCompactMoney(fcf.last?.raw, currency),
    fcfYoY: calcPctChange(fcf.last?.raw, fcf.prev?.raw),
    fcfMillions: fcf.last?.raw !== null && fcf.last?.raw !== undefined ? roundTo(fcf.last.raw / 1e6, 1) : null,
    grossDebtFormatted: formatCompactMoney(totalDebt.last?.raw, currency),
    cashFormatted: formatCompactMoney(cash.last?.raw, currency),
    netDebtFormatted: formatCompactMoney(netDebtRaw, currency),
    netDebtMillions: netDebtRaw !== null ? roundTo(netDebtRaw / 1e6, 1) : null,
    marketCapFormatted: formatCompactMoney(mcapRaw, currency),
    evFormatted: formatCompactMoney(evRaw, currency),
    epsFormatted: eps.last?.raw !== null && eps.last?.raw !== undefined ? `${roundTo(eps.last.raw, 2)} ${currency === "USD" ? "$" : currency === "GBP" ? "£" : "€"}` : null,
    epsRaw: eps.last?.raw ?? null,
    sharesMillions: shares.last?.raw ? roundTo(shares.last.raw / 1e6, 2) : null,
    ebitdaMargin: ebitdaMargin !== null ? `${ebitdaMargin}%` : null,
    operatingMargin: operatingMargin !== null ? `${operatingMargin}%` : null,
    netMargin: netMargin !== null ? `${netMargin}%` : null,
    fcfConversion: fcfConversion !== null ? `${fcfConversion}%` : null,
    roe: roe !== null ? `${roe}%` : null,
    debtToEbitda: debtToEbitda !== null ? `${debtToEbitda}x` : null,
    evToEbitda: evToEbitda !== null ? `${evToEbitda}x` : null,
    evToSales: evToSales !== null ? `${evToSales}x` : null,
    pFcf: pFcf !== null ? `${pFcf}x` : null,
    fcfYield: fcfYield !== null ? `${fcfYield}%` : null
  };
}

/**
 * 5. Collecte RSS Google News FR (Actualités + Signaux faibles / Bruits de marché)
 */
async function fetchGoogleNewsRss(queryString, limit = 6) {
  const rssUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(queryString)}&hl=fr&gl=FR&ceid=FR:fr`;
  const xml = await fetchTextWithTimeout(rssUrl, 900);
  if (!xml) return [];
  const items = [];
  const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
  let match;
  while ((match = itemRegex.exec(xml)) !== null && items.length < limit) {
    const block = match[1];
    const titleMatch = block.match(/<title><!\[CDATA\[([\s\S]*?)\]\]><\/title>|<title>([\s\S]*?)<\/title>/i);
    const sourceMatch = block.match(/<source[^>]*>([\s\S]*?)<\/source>/i);
    const dateMatch = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i);
    const rawTitle = (titleMatch?.[1] || titleMatch?.[2] || "")
      .replace(/&amp;/g, "&")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .trim();
    if (rawTitle) {
      items.push({
        title: rawTitle,
        source: (sourceMatch?.[1] || "Presse Financière").trim(),
        pubDate: (dateMatch?.[1] || "").slice(0, 16)
      });
    }
  }
  return items;
}

function deduplicateNews(list, maxItems = 8) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const key = normalizeHeadlineKey(item?.title);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const tier = classifySourceTier(item?.source);
    const ageDays = estimateAgeDays(item?.pubDate);
    out.push({ ...item, tier, ageDays });
  }
  // Tri intelligent : TIER-1 en priorité puis fraîcheur
  const tierRank = { "TIER-1": 0, "TIER-2": 1, "TIER-3": 2 };
  out.sort((a, b) => {
    const tDiff = (tierRank[a.tier] ?? 2) - (tierRank[b.tier] ?? 2);
    if (tDiff !== 0) return tDiff;
    return (a.ageDays ?? 999) - (b.ageDays ?? 999);
  });
  return out.slice(0, maxItems);
}

/**
 * 5b. Calcul déterministe du WACC Européen & DCF Lite (évite les hallucinations de valorisation)
 */
function computeDeterministicValuation(macro, chartData, fundamentals) {
  if (!fundamentals?.fcfMillions || !fundamentals?.sharesMillions || fundamentals.sharesMillions <= 0) return null;
  const rf = macro?.oat10y ?? macro?.bund10y ?? macro?.us10y ?? 3.1;
  const beta = Math.min(1.85, Math.max(0.55, chartData?.betaCac40 ?? 1.0));
  const erp = 5.5; // Prime de risque actions Europe
  const ke = rf + beta * erp;
  const waccPct = roundTo(Math.min(13.5, Math.max(6.5, ke * 0.85 + 3.2 * 0.15)), 2);

  // Taux de croissance prudence : ancré entre 2% et 10% sur base FCF/CA YoY
  const rawGrowth = fundamentals.revenueYoY ?? fundamentals.fcfYoY ?? 4.0;
  const g5Pct = roundTo(Math.min(10.0, Math.max(1.5, rawGrowth * 0.65)), 1);
  const gPerpPct = 2.0;

  const r = waccPct / 100;
  const g = g5Pct / 100;
  const gPerp = gPerpPct / 100;
  if (r <= gPerp) return null;

  let pvSum = 0;
  let fcfT = fundamentals.fcfMillions;
  for (let t = 1; t <= 5; t++) {
    fcfT *= (1 + g);
    pvSum += fcfT / Math.pow(1 + r, t);
  }
  const tv = (fcfT * (1 + gPerp)) / (r - gPerp);
  const ev = pvSum + tv / Math.pow(1 + r, 5);
  const netDebt = fundamentals.netDebtMillions ?? 0;
  const equityVal = ev - netDebt;
  const intrinsicPrice = roundTo(equityVal / fundamentals.sharesMillions, 2);
  const marginOfSafetyPct = chartData?.price > 0
    ? roundTo(((intrinsicPrice - chartData.price) / chartData.price) * 100, 1)
    : null;

  return { rf: roundTo(rf, 2), beta, waccPct, g5Pct, gPerpPct, intrinsicPrice, marginOfSafetyPct };
}

/**
 * 6. Orchestrateur principal avec Cache Chaud Partagé, Recoupement AMF/BCE & Alpha Quantitatif
 */
async function collectStructuredFinancialDossier(query) {
  const cacheKey = normalizeCacheKey(query);
  const cached = DOSSIER_CACHE.get(cacheKey);
  if (cached && Date.now() - cached.ts < DOSSIER_TTL_MS) {
    return cached.xml.replace('cache_hit="NO"', 'cache_hit="YES"');
  }

  const startedAt = Date.now();
  const [{ bestQuote, news: yahooNews }, benchmarkData, macro] = await Promise.all([
    resolveInstrumentAndNews(query),
    fetchCac40Benchmark(),
    fetchMacroContext()
  ]);
  const resolvedSymbol = bestQuote?.symbol || "";
  const displayName = bestQuote?.shortname || bestQuote?.longname || query;
  const currencyGuess = chartDataCurrencyGuess(bestQuote);

  const [chartData, fundamentals, coreNews, signalNews, amfSignals] = await Promise.all([
    fetchChartAndQuantMetrics(resolvedSymbol, benchmarkData),
    fetchFundamentalsDeep(resolvedSymbol, currencyGuess),
    fetchGoogleNewsRss(`${displayName} (site:zonebourse.com OR site:lesechos.fr OR site:boursorama.com OR site:reuters.com OR résultats)`, 6),
    fetchGoogleNewsRss(`${displayName} (OPA OR contrat OR AMF OR rumeur OR "objectif de cours" OR relèvement OR short)`, 5),
    fetchAmfBdifSignals(displayName)
  ]);

  const currency = chartData?.currency || currencyGuess;
  const price = chartData?.price ?? null;
  const computedPe = price && fundamentals?.epsRaw && fundamentals.epsRaw > 0
    ? `${roundTo(price / fundamentals.epsRaw, 1)}x`
    : null;

  const detValuation = computeDeterministicValuation(macro, chartData, fundamentals);
  const dedupedCore = deduplicateNews([...coreNews, ...yahooNews], 6);
  const dedupedSignals = deduplicateNews(signalNews, 5);
  const tier1Count = [...dedupedCore, ...dedupedSignals].filter((n) => n.tier === "TIER-1").length;
  const elapsedMs = Date.now() - startedAt;

  const sourcesOk = [
    Boolean(resolvedSymbol),
    Boolean(chartData),
    Boolean(fundamentals),
    Boolean(benchmarkData),
    Boolean(macro?.bund10y || macro?.oat10y || macro?.vix),
    amfSignals?.ok,
    dedupedCore.length > 0,
    dedupedSignals.length > 0
  ].filter(Boolean).length;

  const xml = `<verified_financial_dossier subject="${escapeXmlAttr(query)}">
  <data_quality_manifest sources_ok="${sourcesOk}/8" tier1_headlines="${tier1Count}" amf_official="${amfSignals?.ok ? "YES" : "NO"}" elapsed_ms="${elapsedMs}" cache_hit="NO" />
  <macro_context vix="${macro?.vix ?? ""}" us10y_pct="${macro?.us10y ?? ""}" bund10y_pct="${macro?.bund10y ?? ""}" oat10y_pct="${macro?.oat10y ?? ""}" oat_bund_spread_bps="${macro?.oatBundSpreadBps ?? ""}" />
  <instrument>
    <name>${escapeXmlAttr(bestQuote?.longname || displayName)}</name>
    <ticker>${escapeXmlAttr(resolvedSymbol || query.toUpperCase())}</ticker>
    <exchange>${escapeXmlAttr(chartData?.exchangeName || bestQuote?.exchDisp || "Euronext Paris")}</exchange>
    <sector>${escapeXmlAttr(bestQuote?.sectorDisp || bestQuote?.industryDisp || "")}</sector>
    <currency>${escapeXmlAttr(currency)}</currency>
  </instrument>
  <quant_market_and_technicals>
    <current_price>${price ?? ""}</current_price>
    <daily_change_pct>${chartData?.dailyChangePct !== null && chartData?.dailyChangePct !== undefined ? chartData.dailyChangePct + "%" : ""}</daily_change_pct>
    <perf_horizons m1="${chartData?.perf1m ?? ""}%" m3="${chartData?.perf3m ?? ""}%" m6="${chartData?.perf6m ?? ""}%" y1="${chartData?.perf1y ?? ""}%" />
    <relative_vs_cac40 rs_1m="${chartData?.rs1mVsCac ?? ""}%" rs_3m="${chartData?.rs3mVsCac ?? ""}%" rs_1y="${chartData?.rs1yVsCac ?? ""}%" beta="${chartData?.betaCac40 ?? ""}" corr="${chartData?.corrCac40 ?? ""}" />
    <range_52w low="${chartData?.low52 ?? ""}" high="${chartData?.high52 ?? ""}" position_pct="${chartData?.range52PosPct ?? ""}%" />
    <moving_averages sma20="${chartData?.sma20 ?? ""}" sma50="${chartData?.sma50 ?? ""}" sma200="${chartData?.sma200 ?? ""}" signal="${escapeXmlAttr(chartData?.trendSignal || "")}" />
    <momentum_risk rsi14="${chartData?.rsi14 ?? ""}" vol30d_pct="${chartData?.volatility30dPct ?? ""}%" max_dd_1y_pct="${chartData?.maxDrawdown1yPct ?? ""}%" rel_volume="${chartData?.relVolume ?? ""}x" />
    <ichimoku tenkan="${chartData?.tenkan ?? ""}" kijun="${chartData?.kijun ?? ""}" ssa="${chartData?.senkouA ?? ""}" ssb="${chartData?.senkouB ?? ""}" kumo="${escapeXmlAttr(chartData?.kumoPosition || "")}" chikou="${escapeXmlAttr(chartData?.chikouStatus || "")}" />
    <execution_levels atr14="${chartData?.atr14 ?? ""}" entry="${price ?? ""}" stop_loss="${chartData?.suggestedSL ?? ""}" tp1="${chartData?.suggestedTP1 ?? ""}" tp2="${chartData?.suggestedTP2 ?? ""}" rr_tp1="1:${chartData?.rr1 ?? ""}" />
  </quant_market_and_technicals>
  <deterministic_valuation_anchor>
    <wacc_eu rf_pct="${detValuation?.rf ?? ""}" beta="${detValuation?.beta ?? ""}" wacc_pct="${detValuation?.waccPct ?? ""}" g5_pct="${detValuation?.g5Pct ?? ""}" g_perp_pct="${detValuation?.gPerpPct ?? ""}" />
    <dcf_lite intrinsic_price="${detValuation?.intrinsicPrice ?? ""}" margin_of_safety_pct="${detValuation?.marginOfSafetyPct ?? ""}" />
  </deterministic_valuation_anchor>
  <accounting_fundamentals period="${escapeXmlAttr(fundamentals?.periodDate || "")}">
    <revenue value="${escapeXmlAttr(fundamentals?.revenueFormatted || "")}" yoy="${fundamentals?.revenueYoY ?? ""}%" />
    <ebitda value="${escapeXmlAttr(fundamentals?.ebitdaFormatted || "")}" yoy="${fundamentals?.ebitdaYoY ?? ""}%" margin="${escapeXmlAttr(fundamentals?.ebitdaMargin || "")}" />
    <net_income value="${escapeXmlAttr(fundamentals?.netIncomeFormatted || "")}" yoy="${fundamentals?.netIncomeYoY ?? ""}%" margin="${escapeXmlAttr(fundamentals?.netMargin || "")}" />
    <free_cash_flow value="${escapeXmlAttr(fundamentals?.fcfFormatted || "")}" yoy="${fundamentals?.fcfYoY ?? ""}%" conversion_of_ni="${escapeXmlAttr(fundamentals?.fcfConversion || "")}" numeric_m="${fundamentals?.fcfMillions ?? ""}" />
    <operating_margin>${escapeXmlAttr(fundamentals?.operatingMargin || "")}</operating_margin>
    <roe>${escapeXmlAttr(fundamentals?.roe || "")}</roe>
    <eps>${escapeXmlAttr(fundamentals?.epsFormatted || "")}</eps>
    <balance_sheet gross_debt="${escapeXmlAttr(fundamentals?.grossDebtFormatted || "")}" cash="${escapeXmlAttr(fundamentals?.cashFormatted || "")}" net_debt="${escapeXmlAttr(fundamentals?.netDebtFormatted || "")}" net_debt_m="${fundamentals?.netDebtMillions ?? ""}" debt_to_ebitda="${escapeXmlAttr(fundamentals?.debtToEbitda || "")}" />
    <valuation_ratios market_cap="${escapeXmlAttr(fundamentals?.marketCapFormatted || "")}" ev="${escapeXmlAttr(fundamentals?.evFormatted || "")}" pe="${escapeXmlAttr(computedPe || "")}" ev_ebitda="${escapeXmlAttr(fundamentals?.evToEbitda || "")}" ev_sales="${escapeXmlAttr(fundamentals?.evToSales || "")}" p_fcf="${escapeXmlAttr(fundamentals?.pFcf || "")}" fcf_yield="${escapeXmlAttr(fundamentals?.fcfYield || "")}" shares_m="${fundamentals?.sharesMillions ?? ""}" />
  </accounting_fundamentals>
  <amf_official_regulatory_filings>
${(amfSignals?.insiders || []).map((i) => `    <insider_dd date="${escapeXmlAttr(i.date)}">${escapeXmlAttr(i.summary)}</insider_dd>`).join("\n")}
${(amfSignals?.shorts || []).map((s) => `    <short_pcn date="${escapeXmlAttr(s.date)}">${escapeXmlAttr(s.summary)}</short_pcn>`).join("\n")}
  </amf_official_regulatory_filings>
  <recent_certified_news>
${dedupedCore.map((n) => `    <headline tier="${n.tier}" age_days="${n.ageDays ?? ""}" source="${escapeXmlAttr(n.source)}" date="${escapeXmlAttr(n.pubDate)}">${escapeXmlAttr(n.title)}</headline>`).join("\n")}
  </recent_certified_news>
  <market_rumors_and_signals>
${dedupedSignals.map((n) => `    <signal tier="${n.tier}" age_days="${n.ageDays ?? ""}" source="${escapeXmlAttr(n.source)}" date="${escapeXmlAttr(n.pubDate)}">${escapeXmlAttr(n.title)}</signal>`).join("\n")}
  </market_rumors_and_signals>
</verified_financial_dossier>`;

  DOSSIER_CACHE.set(cacheKey, { ts: Date.now(), xml });
  if (DOSSIER_CACHE.size > 40) {
    const oldestKey = DOSSIER_CACHE.keys().next().value;
    DOSSIER_CACHE.delete(oldestKey);
  }
  return xml;
}

/**
 * Extraction et nettoyage déterministe du JSON renvoyé par gemini-4-hydrogen (avec réparation si tronqué)
 */
function parseAndCleanModelJson(rawText) {
  if (!rawText) return null;
  const cleaned = String(rawText)
    .replace(/```json\s*/gi, "")
    .replace(/```\s*/g, "")
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start !== -1 && end !== -1 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1));
      } catch {}
    }
    if (start !== -1) {
      let candidate = cleaned.slice(start).replace(/,\s*$/, "");
      const quoteCount = (candidate.match(/(?<!\\)"/g) || []).length;
      if (quoteCount % 2 !== 0) candidate += '"';
      const openBraces = (candidate.match(/\{/g) || []).length - (candidate.match(/\}/g) || []).length;
      const openBrackets = (candidate.match(/\[/g) || []).length - (candidate.match(/\]/g) || []).length;
      if (openBrackets > 0) candidate += "]".repeat(openBrackets);
      if (openBraces > 0) candidate += "}".repeat(openBraces);
      try {
        return JSON.parse(candidate);
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * Appel principal vers l'API gemini-4-hydrogen avec gestion stricte de la deadline Netlify
 */
async function callGeminiWithFallback(apiKey, primaryModel, payload, deadlineMs = Date.now() + 9200) {
  const targetModel = primaryModel || "gemini-4-hydrogen";
  const useSearchTool = Boolean(payload?.tools?.length);
  const remainingForModel = deadlineMs - Date.now();
  if (remainingForModel < 1500) {
    return { ok: false, status: 504, error: "Budget temps Netlify atteint avant la synthèse." };
  }

  const baseGenConfig = {
    temperature: 0,
    maxOutputTokens: 1650,
    thinkingConfig: { thinkingBudget: 0 },
    ...(payload?.generationConfig || {})
  };

  if (useSearchTool) delete baseGenConfig.responseMimeType;
  else baseGenConfig.responseMimeType = "application/json";

  const effectivePayload = {
    ...payload,
    tools: useSearchTool ? payload.tools : undefined,
    generationConfig: baseGenConfig
  };

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(targetModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const controller = new AbortController();
  const timeoutMs = Math.max(3200, remainingForModel - 200);
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(effectivePayload),
      signal: controller.signal
    });
    clearTimeout(timer);
    const data = await res.json();
    if (res.ok) {
      const parts = data?.candidates?.[0]?.content?.parts || [];
      const mergedText = parts.map((p) => p?.text || "").filter(Boolean).join("\n");
      const parsedJson = parseAndCleanModelJson(mergedText);
      if (parsedJson && data?.candidates?.[0]?.content) {
        data.candidates[0].content.parts = [{ text: JSON.stringify(parsedJson) }];
        data.parsedJson = parsedJson;
        return { ok: true, status: 200, data };
      }
      return { ok: false, status: 502, error: `Réponse JSON non exploitable sur ${targetModel}` };
    }
    const rawMsg = data?.error?.message || `Erreur API (${targetModel})`;
    if (/prepayment credits|billing|quota|resource_exhausted/i.test(rawMsg) || res.status === 402 || res.status === 429) {
      return {
        ok: false,
        status: res.status,
        error: "Crédits prépayés Google AI Studio épuisés ou quota dépassé."
      };
    }
    return { ok: false, status: res.status, error: rawMsg };
  } catch (err) {
    clearTimeout(timer);
    return {
      ok: false,
      status: 504,
      error: err.name === "AbortError" ? `Délai dépassé sur ${targetModel} (${timeoutMs} ms)` : err.message
    };
  }
}

/**
 * Handler Netlify Serverless (POST /.netlify/functions/StocksAnalyser)
 */
exports.handler = async function (event) {
  const netlifyDeadlineMs = Date.now() + 9400;
  const headers = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Content-Type": "application/json; charset=utf-8"
  };

  if (event.httpMethod === "OPTIONS") return { statusCode: 204, headers, body: "" };
  if (event.httpMethod !== "POST") return { statusCode: 405, headers, body: JSON.stringify({ error: "Méthode non autorisée." }) };

  const apiKey = process.env.StocksAnalyserKey;
  if (!apiKey) {
    return { statusCode: 500, headers, body: JSON.stringify({ error: "Clé API StocksAnalyserKey manquante dans Netlify." }) };
  }

  try {
    const body = JSON.parse(event.body || "{}");
    const modelId = body.model || process.env.GEMINI_MODEL || "gemini-4-hydrogen";
    const mode = body.mode || "legacy";
    const subjectQuery = String(body.subjectQuery || "").trim();

    // Mode 1 : Audit fondamental & quantitatif complet avec dossier XML vérifié + cache chaud
    if ((mode === "stock_analysis" || mode === "stock_analysis_part1" || mode === "stock_analysis_part2" || mode === "stock_analysis_part3") && subjectQuery) {
      const structuredDossier = await collectStructuredFinancialDossier(subjectQuery);

      const extractionPrompt = `${body.userPrompt || `Analyse complète de ${subjectQuery}`}

CONSIGNE IMPÉRATIVE DE COMPLÉTUDE & PRÉCISION :
1. Ancrage absolu : reprends exactement les métriques calculées du bloc <verified_financial_dossier> (cours, performances, RSI, SMA, Ichimoku, volatilité, drawdown, CA/EBITDA/RN/FCF et leurs croissances YoY, multiples EV/EBITDA, PER, P/FCF, FCF Yield, ROE, dette nette, actualités et signaux).
2. Complète les champs qualitatifs et complémentaires (ISIN, actionnaires principaux, consensus, risques, catalyseurs) avec des données cohérentes et précises. Ne laisse JAMAIS de champ vide, null ou "--".

${structuredDossier}`;

      const geminiResult = await callGeminiWithFallback(
        apiKey,
        modelId,
        {
          systemInstruction: body.systemInstruction || undefined,
          contents: [{ parts: [{ text: extractionPrompt }] }],
          generationConfig: { temperature: 0, maxOutputTokens: 1650, responseMimeType: "application/json" }
        },
        netlifyDeadlineMs
      );

      if (!geminiResult.ok) return { statusCode: geminiResult.status, headers, body: JSON.stringify({ error: geminiResult.error }) };
      return { statusCode: 200, headers, body: JSON.stringify(geminiResult.data) };
    }

    // Mode 2 : Appels ciblés (Scan Gérants, Radar Rumeurs, Comparateur VS, Deep Dive)
    let enrichedContents = body.contents || [];
    if (Array.isArray(enrichedContents) && enrichedContents[0]?.parts?.[0]?.text) {
      const targetSubject = subjectQuery || "Euronext Paris CAC 40 OPA contrats AMF";
      const [rssItems, signalItems, yahooSearch] = await Promise.all([
        fetchGoogleNewsRss(targetSubject, 5),
        fetchGoogleNewsRss(`${targetSubject} (OPA OR contrat OR AMF OR rumeur OR recommandation)`, 4),
        resolveInstrumentAndNews(targetSubject)
      ]);
      const mergedDigest = deduplicateNews([...signalItems, ...rssItems, ...(yahooSearch.news || [])], 9)
        .map((n) => `- [${n.source} | ${n.pubDate}] ${n.title}`)
        .join("\n");

      if (mergedDigest) {
        enrichedContents = [
          {
            ...enrichedContents[0],
            parts: [
              {
                text: `${enrichedContents[0].parts[0].text}\n\nFLUX ACTUALITÉS & SIGNAUX FAIBLES EN DIRECT (DÉDUPLIQUÉS) :\n${mergedDigest}`
              }
            ]
          }
        ];
      }
    }

    const geminiResult = await callGeminiWithFallback(
      apiKey,
      modelId,
      {
        systemInstruction: body.systemInstruction || undefined,
        contents: enrichedContents,
        tools: body.tools,
        generationConfig: { temperature: 0, maxOutputTokens: 2000, ...(body.generationConfig || {}) }
      },
      netlifyDeadlineMs
    );

    if (!geminiResult.ok) return { statusCode: geminiResult.status, headers, body: JSON.stringify({ error: geminiResult.error }) };
    return { statusCode: 200, headers, body: JSON.stringify(geminiResult.data) };
  } catch (error) {
    return { statusCode: 500, headers, body: JSON.stringify({ error: error.message || "Erreur interne StocksAnalyser." }) };
  }
};
