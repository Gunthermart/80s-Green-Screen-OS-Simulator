/**
 * Proxy IA & Moteur de Collecte Quantitative Multi-Sources V2 (Netlify Function CJS)
 * Architecture : Cache Chaud Partagé + Résolution Ticker Euronext + OHLCV 1Y Quantitatif
 *               + Fondamentaux 2 Exercices (YoY) + Clustering Sémantique & Score Sf
 *               + AMF BDIF élargi (DD/PCN/DS/RA) + Anomalies & Contradictions + gemini-4-hydrogen
 */

const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

// Cache mémoire persistant sur conteneur chaud Netlify (partagé entre part1 / part2 / part3)
const DOSSIER_CACHE = new Map();
const MACRO_CACHE = { ts: 0, data: null };
const BENCHMARK_CACHE = { ts: 0, data: null };
const DOSSIER_TTL_MS = 180 * 1000;   // 3 minutes
const MACRO_TTL_MS = 300 * 1000;     // 5 minutes
const BENCHMARK_TTL_MS = 900 * 1000; // 15 minutes (CAC 40)

// Hiérarchie épistémique V2 des sources de presse et registres officiels
const TIER0_SOURCES = /\b(amf|bdif|balo|bodacc|boamp|bce|ecb|euronext|insee|eurostat|communiqué officiel|business wire|globenewswire|actu news)\b/i;
const TIER1_SOURCES = /(reuters|bloomberg|financial times|les echos|les échos|zonebourse|dow jones|afp|investir|agefi|cfnews|mergermarket|alpha value|oddo|odd)/i;
const TIER2_SOURCES = /(boursorama|capital|la tribune|le revenu|easybourse|abcbourse|tradingsat|bfm|yahoo finance|morningstar|investing)/i;

// Mots vides français/anglais pour le clustering sémantique (Jaccard)
const STOPWORDS = new Set([
  "le", "la", "les", "de", "du", "des", "un", "une", "et", "ou", "en", "au", "aux", "par", "pour", "sur",
  "dans", "avec", "sans", "plus", "moins", "vers", "chez", "sous", "entre", "est", "sont", "ete", "etre",
  "avoir", "fait", "faire", "son", "ses", "leur", "leurs", "qui", "que", "quoi", "dont", "mais", "donc",
  "the", "and", "for", "with", "from", "that", "this", "are", "was", "has", "have", "will", "not", "its"
]);

// Expressions d'incertitude (rumeurs) vs événements structurants
const RUMOR_CUE_REGEX = /(rumeur|selon nos informations|pourrait|envisage|étudierait|etudierait|options stratégiques|mandat de vente|discussion|approche|spéculation|speculation|bruit de couloir|retrait de la cote|opa)/i;
const CONSENSUS_CUE_REGEX = /(objectif de cours|recommandation|relève|releve|abaisse|surpondérer|neutre|achat|vente|consensus|analyste|broker|note de|initiation)/i;
const EVENT_PRECISION_REGEX = /(\d+[.,]?\d*\s?(%|m€|md€|meur|b€|€|\$|millions|milliards|bps)|\b(t1|t2|t3|t4|s1|s2|q1|q2|q3|q4|202\d)\b)/i;

function classifySourceAuthority(sourceName = "") {
  if (TIER0_SOURCES.test(sourceName)) return { tier: "TIER-0", score: 1.0 };
  if (TIER1_SOURCES.test(sourceName)) return { tier: "TIER-1", score: 0.8 };
  if (TIER2_SOURCES.test(sourceName)) return { tier: "TIER-2", score: 0.5 };
  return { tier: "TIER-3", score: 0.15 };
}

function estimateAgeDays(dateStr) {
  if (!dateStr) return null;
  const ts = Date.parse(dateStr);
  if (!Number.isFinite(ts)) return null;
  return Math.max(0, Math.round((Date.now() - ts) / 86400000));
}

function tokenizeHeadline(title = "") {
  return String(title || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !STOPWORDS.has(t));
}

function jaccardSimilarity(tokensA, tokensB) {
  if (!tokensA.length || !tokensB.length) return 0;
  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  let intersection = 0;
  for (const t of setA) {
    if (setB.has(t)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union > 0 ? intersection / union : 0;
}

function inferEpistemicStatus(title = "", tier = "TIER-2", isMarketSignal = false) {
  if (isMarketSignal) return "SIGNAL_QUANTITATIF";
  if (tier === "TIER-0") return "FAIT_VÉRIFIÉ";
  if (RUMOR_CUE_REGEX.test(title)) return "RUMEUR_NON_CORROBORÉE";
  if (CONSENSUS_CUE_REGEX.test(title)) return "ANTICIPATION_CONSENSUS";
  if (/gérant|gerant|fonds|gestion|interview|lettre mensuelle|conviction/i.test(title)) return "OPINION_GÉRANT";
  return tier === "TIER-1" ? "FAIT_VÉRIFIÉ" : "ANTICIPATION_CONSENSUS";
}

/**
 * Calcul déterministe du Score de Fiabilité Sf ∈ [0, 100]
 * Sf = 100 * (0.35 * As + 0.25 * Ft + 0.25 * Ck + 0.15 * Ph)
 */
function computeReliabilityScore({ authorityScore, ageDays, corroborationCount, title, status }) {
  const halfLife = status === "RUMEUR_NON_CORROBORÉE" ? 4 : status === "OPINION_GÉRANT" ? 30 : 14;
  const lambda = Math.LN2 / halfLife;
  const freshness = ageDays === null ? 0.55 : Math.exp(-lambda * Math.max(0, ageDays));
  const corroboration = authorityScore >= 1.0 ? 1.0 : corroborationCount >= 3 ? 1.0 : corroborationCount === 2 ? 0.6 : 0.2;
  const hasPrecision = EVENT_PRECISION_REGEX.test(title || "");
  const precision = hasPrecision ? 1.0 : 0.45;

  const raw = 100 * (0.35 * authorityScore + 0.25 * freshness + 0.25 * corroboration + 0.15 * precision);
  return Math.round(Math.max(5, Math.min(100, raw)));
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
 * 2c. API Officielle Open Data AMF BDIF élargie (DD, PCN, Franchissements de seuils DS/FS, Rachats RA)
 */
async function fetchAmfBdifSignals(companyName) {
  const cleanName = String(companyName || "")
    .replace(/\b(s\.?a\.?|se|nv|group|groupe|holding|corp|inc)\b/gi, "")
    .trim();
  if (!cleanName || cleanName.length < 2) {
    return { insiders: [], shorts: [], thresholds: [], buybacks: [], ok: false };
  }

  const url = `https://bdif.amf-france.org/back/api/v1/informations?texte=${encodeURIComponent(cleanName)}&typesInformation=DD,PCN,DS,FS,RA&size=12&from=0`;
  const json = await fetchJsonWithTimeout(url, 1000);
  const hits = Array.isArray(json?.result) ? json.result : (Array.isArray(json?.hits) ? json.hits : []);
  const insiders = [];
  const shorts = [];
  const thresholds = [];
  const buybacks = [];

  for (const h of hits) {
    const type = String(h?.typeInformation || h?.type || "").toUpperCase();
    const date = String(h?.datePublication || h?.date || "").slice(0, 10);
    const title = String(h?.titre || h?.objet || h?.raisonSociale || "").trim();
    const ageDays = estimateAgeDays(date);
    const entry = {
      date,
      type,
      status: "FAIT_VÉRIFIÉ",
      sf: computeReliabilityScore({ authorityScore: 1.0, ageDays, corroborationCount: 1, title, status: "FAIT_VÉRIFIÉ" }),
      summary: title.slice(0, 150)
    };
    if (type.includes("PCN") || /courte|short/i.test(title)) shorts.push(entry);
    else if (type.includes("DS") || type.includes("FS") || /seuil/i.test(title)) thresholds.push(entry);
    else if (type.includes("RA") || /rachat/i.test(title)) buybacks.push(entry);
    else insiders.push(entry);
  }
  return {
    insiders: insiders.slice(0, 3),
    shorts: shorts.slice(0, 3),
    thresholds: thresholds.slice(0, 3),
    buybacks: buybacks.slice(0, 2),
    ok: hits.length > 0
  };
}

/**
  // Volume relatif vs moyenne 20 jours
  const lastVol = vols[vols.length - 1] || 0;
  const avgVol20 = vols.length >= 21 ? vols.slice(-21, -1).reduce((a, b) => a + b, 0) / 20 : 0;
  const relVolume = avgVol20 > 0 ? roundTo(lastVol / avgVol20, 2) : null;

  // Z-Score de la variation journalière vs volatilité quotidienne 30j
  let dailyZScore = null;
  if (volatility30dPct && volatility30dPct > 0 && dailyChangePct !== null) {
    const dailyVolPct = volatility30dPct / Math.sqrt(252);
    if (dailyVolPct > 0) dailyZScore = roundTo(dailyChangePct / dailyVolPct, 2);
  }

  // Bêta, Corrélation & Force Relative vs CAC 40
    "annualStockholdersEquity",
    rsi14,
    volatility30dPct,
    maxDrawdown1yPct: roundTo(maxDrawdown, 1),
    relVolume,
    dailyZScore,
    tenkan,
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
 * Clustering sémantique (Jaccard > 0.50) + Calcul du Score de Fiabilité Sf & Taxonomie Épistémique
 */
function clusterAndScoreNews(list, maxItems = 8) {
  const clusters = [];

  for (const item of list) {
    const title = String(item?.title || "").trim();
    if (!title) continue;
    const tokens = tokenizeHeadline(title);
    const { tier, score: authorityScore } = classifySourceAuthority(item?.source);
    const ageDays = estimateAgeDays(item?.pubDate);

    // Recherche d'un cluster existant sémantiquement proche
    let matchedCluster = null;
    for (const c of clusters) {
      if (jaccardSimilarity(tokens, c.tokens) >= 0.5) {
        matchedCluster = c;
        break;
      }
    }

    if (matchedCluster) {
      matchedCluster.corroborationCount += 1;
      matchedCluster.sources.add(String(item?.source || "Presse").trim());
      if (authorityScore > matchedCluster.authorityScore) {
        matchedCluster.authorityScore = authorityScore;
        matchedCluster.tier = tier;
        matchedCluster.source = String(item?.source || "Presse").trim();
        matchedCluster.title = title;
      }
      if (ageDays !== null && (matchedCluster.ageDays === null || ageDays < matchedCluster.ageDays)) {
        matchedCluster.ageDays = ageDays;
        matchedCluster.pubDate = String(item?.pubDate || "");
      }
    } else {
      clusters.push({
        title,
        source: String(item?.source || "Presse Financière").trim(),
        sources: new Set([String(item?.source || "Presse Financière").trim()]),
        pubDate: String(item?.pubDate || ""),
        tier,
        authorityScore,
        ageDays,
        tokens,
        corroborationCount: 1
      });
    }
  }

  const enriched = clusters.map((c) => {
    const status = inferEpistemicStatus(c.title, c.tier, false);
    const sf = computeReliabilityScore({
      authorityScore: c.authorityScore,
      ageDays: c.ageDays,
      corroborationCount: c.sources.size,
      title: c.title,
      status
    });
    return {
      title: c.title,
      source: c.source,
      pubDate: c.pubDate,
      tier: c.tier,
      status,
      sf,
      corroborationCount: c.sources.size,
      ageDays: c.ageDays
    };
  });

  // Tri par Score de Fiabilité Sf décroissant, puis fraîcheur
  enriched.sort((a, b) => (b.sf - a.sf) || ((a.ageDays ?? 999) - (b.ageDays ?? 999)));
  return enriched.slice(0, maxItems);
}

/**
 * Détecteur déterministe d'anomalies quantitatives & Matrice des Contradictions V2
 */
function detectAnomaliesAndContradictions(chartData, macro, amfSignals, signalClusters) {
  const anomalies = [];
  const contradictions = [];

  if (chartData?.relVolume && chartData.relVolume >= 2.2) {
    anomalies.push({
      type: "VOLUME_ANORMAL",
      severity: chartData.relVolume >= 3.0 ? "HAUTE" : "MODÉRÉE",
      detail: `Volume relatif à ${chartData.relVolume}x la moyenne 20j (${chartData.dailyChangePct >= 0 ? "+" : ""}${chartData.dailyChangePct ?? 0}%).`
    });
  }
  if (chartData?.dailyZScore !== null && chartData?.dailyZScore !== undefined && Math.abs(chartData.dailyZScore) >= 2.0) {
    anomalies.push({
      type: "ZSCORE_MOUVEMENT",
      severity: Math.abs(chartData.dailyZScore) >= 2.8 ? "HAUTE" : "MODÉRÉE",
      detail: `Écart statistique anormal de ${chartData.dailyZScore}σ sur la séance.`
    });
  }
  const hasHighVelocityRumor = (signalClusters || []).some((n) => n.status === "RUMEUR_NON_CORROBORÉE" && n.corroborationCount >= 2);
  if (hasHighVelocityRumor && chartData?.relVolume && chartData.relVolume >= 2.0) {
    anomalies.push({
      type: "ECHO_RUMEUR_ET_VOLUME",
      severity: "HAUTE",
      detail: "Rumeur corroborée par plusieurs médias simultanément à un pic de volume boursier."
    });
  }

  // Contradiction 1 : Achats dirigeants (DD) vs Positions courtes (PCN)
  if (amfSignals?.insiders?.length > 0 && amfSignals?.shorts?.length > 0) {
    contradictions.push({
      axis: "INSIDERS_VS_SHORTS",
      detail: `Présence simultanée de ${amfSignals.insiders.length} déclaration(s) dirigeant(s) (DD) et ${amfSignals.shorts.length} position(s) courte(s) nette(s) (PCN) AMF.`
    });
  }
  // Contradiction 2 : Momentum actions positif vs Tension souveraine OAT/Bund
  if (chartData?.perf1m !== null && chartData.perf1m > 5 && macro?.oatBundSpreadBps && macro.oatBundSpreadBps >= 75) {
    contradictions.push({
      axis: "ACTIONS_VS_SOUVERAIN",
      detail: `Le titre progresse (+${chartData.perf1m}% sur 1 mois) malgré un spread souverain OAT/Bund tendu (${macro.oatBundSpreadBps} bps).`
    });
  }
  // Contradiction 3 : Proche des plus hauts 52 sem avec RSI essoufflé
  if (chartData?.range52PosPct !== null && chartData.range52PosPct >= 82 && chartData?.rsi14 !== null && chartData.rsi14 < 48) {
    contradictions.push({
      axis: "PRIX_VS_MOMENTUM",
      detail: `Cours situé dans le haut du range 52 sem (${chartData.range52PosPct}%) mais RSI(14) en perte d'élan (${chartData.rsi14}).`
    });
  }

  return { anomalies, contradictions };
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
    fetchGoogleNewsRss(`${displayName} (site:zonebourse.com OR site:lesechos.fr OR site:boursorama.com OR site:reuters.com OR résultats)`, 7),
    fetchGoogleNewsRss(`${displayName} (OPA OR contrat OR AMF OR "options stratégiques" OR "cession d'actifs" OR "profit warning" OR OCABSA OR "négociations exclusives")`, 6),
    fetchAmfBdifSignals(displayName)
  ]);

  const currency = chartData?.currency || currencyGuess;
  const price = chartData?.price ?? null;
  const computedPe = price && fundamentals?.epsRaw && fundamentals.epsRaw > 0
    ? `${roundTo(price / fundamentals.epsRaw, 1)}x`
    : null;

  const detValuation = computeDeterministicValuation(macro, chartData, fundamentals);
  const dedupedCore = clusterAndScoreNews([...coreNews, ...yahooNews], 6);
  const dedupedSignals = clusterAndScoreNews(signalNews, 5);
  const { anomalies, contradictions } = detectAnomaliesAndContradictions(chartData, macro, amfSignals, dedupedSignals);
  const allClusters = [...dedupedCore, ...dedupedSignals];
  const avgSf = allClusters.length > 0 ? Math.round(allClusters.reduce((a, c) => a + c.sf, 0) / allClusters.length) : 0;
  const tier1Count = allClusters.filter((n) => n.tier === "TIER-0" || n.tier === "TIER-1").length;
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

  const xml = `<verified_financial_dossier subject="${escapeXmlAttr(query)}" schema_version="V2">
  <data_quality_manifest sources_ok="${sourcesOk}/8" tier0_1_clusters="${tier1Count}" avg_sf_score="${avgSf}" anomalies="${anomalies.length}" contradictions="${contradictions.length}" amf_official="${amfSignals?.ok ? "YES" : "NO"}" elapsed_ms="${elapsedMs}" cache_hit="NO" />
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
    <momentum_risk rsi14="${chartData?.rsi14 ?? ""}" vol30d_pct="${chartData?.volatility30dPct ?? ""}%" max_dd_1y_pct="${chartData?.maxDrawdown1yPct ?? ""}%" rel_volume="${chartData?.relVolume ?? ""}x" daily_zscore="${chartData?.dailyZScore ?? ""}" />
    <ichimoku tenkan="${chartData?.tenkan ?? ""}" kijun="${chartData?.kijun ?? ""}" ssa="${chartData?.senkouA ?? ""}" ssb="${chartData?.senkouB ?? ""}" kumo="${escapeXmlAttr(chartData?.kumoPosition || "")}" chikou="${escapeXmlAttr(chartData?.chikouStatus || "")}" />
    <execution_levels atr14="${chartData?.atr14 ?? ""}" entry="${price ?? ""}" stop_loss="${chartData?.suggestedSL ?? ""}" tp1="${chartData?.suggestedTP1 ?? ""}" tp2="${chartData?.suggestedTP2 ?? ""}" rr_tp1="1:${chartData?.rr1 ?? ""}" />
  </quant_market_and_technicals>
  <market_anomalies>
${anomalies.map((a) => `    <anomaly type="${escapeXmlAttr(a.type)}" severity="${escapeXmlAttr(a.severity)}">${escapeXmlAttr(a.detail)}</anomaly>`).join("\n")}
  </market_anomalies>
  <contradictions_matrix>
${contradictions.map((c) => `    <contradiction axis="${escapeXmlAttr(c.axis)}">${escapeXmlAttr(c.detail)}</contradiction>`).join("\n")}
  </contradictions_matrix>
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
${(amfSignals?.insiders || []).map((i) => `    <insider_dd status="${i.status}" sf="${i.sf}" date="${escapeXmlAttr(i.date)}">${escapeXmlAttr(i.summary)}</insider_dd>`).join("\n")}
${(amfSignals?.shorts || []).map((s) => `    <short_pcn status="${s.status}" sf="${s.sf}" date="${escapeXmlAttr(s.date)}">${escapeXmlAttr(s.summary)}</short_pcn>`).join("\n")}
${(amfSignals?.thresholds || []).map((t) => `    <threshold_ds_fs status="${t.status}" sf="${t.sf}" date="${escapeXmlAttr(t.date)}">${escapeXmlAttr(t.summary)}</threshold_ds_fs>`).join("\n")}
${(amfSignals?.buybacks || []).map((b) => `    <buyback_ra status="${b.status}" sf="${b.sf}" date="${escapeXmlAttr(b.date)}">${escapeXmlAttr(b.summary)}</buyback_ra>`).join("\n")}
  </amf_official_regulatory_filings>
  <recent_certified_news>
${dedupedCore.map((n) => `    <cluster tier="${n.tier}" status="${n.status}" sf="${n.sf}" corroboration="${n.corroborationCount}" age_days="${n.ageDays ?? ""}" source="${escapeXmlAttr(n.source)}" date="${escapeXmlAttr(n.pubDate)}">${escapeXmlAttr(n.title)}</cluster>`).join("\n")}
  </recent_certified_news>
  <market_rumors_and_signals>
${dedupedSignals.map((n) => `    <signal tier="${n.tier}" status="${n.status}" sf="${n.sf}" corroboration="${n.corroborationCount}" age_days="${n.ageDays ?? ""}" source="${escapeXmlAttr(n.source)}" date="${escapeXmlAttr(n.pubDate)}">${escapeXmlAttr(n.title)}</signal>`).join("\n")}
  </market_rumors_and_signals>
</verified_financial_dossier>`;

  DOSSIER_CACHE.set(cacheKey, { ts: Date.now(), xml });
  if (DOSSIER_CACHE.size > 40) {
      const mergedDigest = clusterAndScoreNews([...signalItems, ...rssItems, ...(yahooSearch.news || [])], 9)
        .map((n) => `- [${n.status} | Sf:${n.sf}/100 | x${n.corroborationCount} | ${n.source} | ${n.pubDate}] ${n.title}`)
        .join("\n");

      if (mergedDigest) {
        enrichedContents = [
          {
            ...enrichedContents[0],
            parts: [
              {
                text: `${enrichedContents[0].parts[0].text}\n\nFLUX ACTUALITÉS & SIGNAUX FAIBLES QUALIFIÉS V2 (CLUSTERS & SCORE Sf) :\n${mergedDigest}`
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
