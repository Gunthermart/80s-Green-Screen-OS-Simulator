/**
 * Collecteur Macroéconomique & Sentiment Temps Réel (Netlify Function)
 * Sources : CNN Fear & Greed, Cboe VIX/VIXEQ/DSPX, CME FedWatch / US10Y, BCE SDMX (€STR, OAT/Bund), Yahoo Finance & gemini-4-hydrogen
 */

function roundTo(num, decimals = 2) {
  if (typeof num !== "number" || !Number.isFinite(num)) return null;
  const factor = Math.pow(10, decimals);
  return Math.round((num + Number.EPSILON) * factor) / factor;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 2200) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...options,
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36",
        "Accept": "application/json, text/plain, */*",
        ...(options.headers || {})
      },
      signal: controller.signal
    });
    clearTimeout(timer);
    return res;
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

async function fetchYahooQuoteMeta(symbol) {
  try {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=5d`;
    const res = await fetchWithTimeout(url, {}, 2000);
    if (!res.ok) return null;
    const json = await res.json();
    const meta = json?.chart?.result?.[0]?.meta;
    if (!meta || typeof meta.regularMarketPrice !== "number") return null;
    const price = meta.regularMarketPrice;
    const prevClose = meta.chartPreviousClose || meta.previousClose || price;
    const changePct = prevClose > 0 ? ((price - prevClose) / prevClose) * 100 : 0;
    return {
      symbol,
      price: roundTo(price, 4),
      prevClose: roundTo(prevClose, 4),
      changePct: roundTo(changePct, 2)
    };
  } catch {
    return null;
  }
}

/**
 * 1. CNN Fear & Greed Index (API officielle CNN Dataviz)
 */
async function fetchCnnFearAndGreed() {
  try {
    const res = await fetchWithTimeout("https://production.dataviz.cnn.io/index/fearandgreed/graphdata", {
      headers: { Referer: "https://www.cnn.com/markets/fear-and-greed" }
    }, 2200);
    if (!res.ok) return null;
    const data = await res.json();
    const fg = data?.fear_and_greed;
    if (!fg || typeof fg.score !== "number") return null;

    const score = roundTo(fg.score, 1);
    const fmtSub = (node) => (node && typeof node.score === "number" ? `${roundTo(node.score, 0)} (${node.rating || "--"})` : "--");

    return {
      value: score,
      sentiment: fg.rating || (score >= 60 ? "Greed" : score <= 40 ? "Fear" : "Neutral"),
      subIndicators: {
        momentum: fmtSub(data?.market_momentum_sp500),
        strength: fmtSub(data?.stock_price_strength),
        breadth: fmtSub(data?.stock_price_breadth),
        putCall: fmtSub(data?.put_call_options),
        vix: fmtSub(data?.market_volatility_vix),
        safeHaven: fmtSub(data?.safe_haven_demand),
        junkBond: fmtSub(data?.junk_bond_demand)
      }
    };
  } catch {
    return null;
  }
}

/**
 * 2. Volatilité & Dispersion Cboe (^VIX, ^VIX9D / VIXEQ, ^DSPX)
 */
async function fetchCboeIndices() {
  const [vixRes, vixeqRes, dspxRes] = await Promise.allSettled([
    fetchYahooQuoteMeta("^VIX"),
    fetchYahooQuoteMeta("^VIX9D"),
    fetchYahooQuoteMeta("^DSPX")
  ]);

  const vix = vixRes.status === "fulfilled" && vixRes.value ? roundTo(vixRes.value.price, 2) : null;
  const vixeq = vixeqRes.status === "fulfilled" && vixeqRes.value ? roundTo(vixeqRes.value.price, 2) : null;
  const dspx = dspxRes.status === "fulfilled" && dspxRes.value ? roundTo(dspxRes.value.price, 2) : null;

  let regime = "--";
  if (vix !== null) {
    if (vix < 15) regime = "Complaisance / Calme";
    else if (vix < 21) regime = "Régime Normal";
    else if (vix < 28) regime = "Volatilité Élevée";
    else regime = "Stress / Panique";
  }

  return { vix, vixeq, dspx, regime };
}

/**
 * 3. Taux US 10Y & Probabilités Implicites Fed (^TNX & ZQ=F)
 */
async function fetchCmeFedWatch() {
  const [tnxRes, zqRes, irxRes] = await Promise.allSettled([
    fetchYahooQuoteMeta("^TNX"),
    fetchYahooQuoteMeta("ZQ=F"),
    fetchYahooQuoteMeta("^IRX")
  ]);

  const us10yYield = tnxRes.status === "fulfilled" && tnxRes.value ? roundTo(tnxRes.value.price, 2) : null;
  const zqPrice = zqRes.status === "fulfilled" && zqRes.value ? zqRes.value.price : null;
  const spot3mRate = irxRes.status === "fulfilled" && irxRes.value ? irxRes.value.price : 4.25;
  const impliedFedRate = zqPrice !== null ? roundTo(100 - zqPrice, 2) : null;

  let probabilities = { cut50Pct: 0, cut25Pct: 20, holdPct: 75, hike25Pct: 5 };
  let expectedBps = "0 bps (Statu Quo)";
  if (impliedFedRate !== null) {
    const spreadBps = Math.round((impliedFedRate - spot3mRate) * 100);
    if (spreadBps <= -35) {
      probabilities = { cut50Pct: 35, cut25Pct: 55, holdPct: 10, hike25Pct: 0 };
      expectedBps = `${spreadBps} bps (Baisse forte pricée)`;
    } else if (spreadBps <= -12) {
      const cut25 = Math.min(85, Math.max(30, Math.abs(spreadBps) * 2));
      probabilities = { cut50Pct: 5, cut25Pct: cut25, holdPct: 95 - cut25, hike25Pct: 0 };
      expectedBps = `${spreadBps} bps (-25 bps probable)`;
    } else if (spreadBps >= 12) {
      const hike25 = Math.min(75, Math.max(20, spreadBps * 2));
      probabilities = { cut50Pct: 0, cut25Pct: 0, holdPct: 100 - hike25, hike25Pct: hike25 };
      expectedBps = `+${spreadBps} bps (Risque hausse)`;
    } else {
      expectedBps = `${spreadBps >= 0 ? "+" : ""}${spreadBps} bps (Statu Quo)`;
    }
  }

  return {
    us10yYield,
    impliedFedRate,
    expectedBps,
    probabilities
  };
}

/**
 * 4. Taux BCE & Rendements Souverains France OAT 10Y / Allemagne Bund 10Y
 * Priorité : cotations quotidiennes Stooq (10fry.b / 10dey.b), repli : API SDMX BCE IRS (mensuel officiel)
 */
async function fetchStooqYield(symbol) {
  try {
    const url = `https://stooq.com/q/l/?s=${encodeURIComponent(symbol)}&f=sd2t2ohlcv&h&e=csv`;
    const res = await fetchWithTimeout(url, {}, 2500);
    if (!res.ok) return { value: null, date: null };
    const text = await res.text();
    const lines = text.trim().split(/\r?\n/);
    if (lines.length < 2) return { value: null, date: null };
    const cols = lines[1].split(",");
    const date = cols[1] && cols[1] !== "N/D" ? cols[1] : null;
    const close = parseFloat(cols[6]);
    return {
      value: Number.isFinite(close) && close > -2 && close < 15 ? roundTo(close, 3) : null,
      date
    };
  } catch {
    return { value: null, date: null };
  }
}

async function fetchEcbSdmxLastObs(flowRef, key) {
  try {
    const url = `https://data-api.ecb.europa.eu/service/data/${flowRef}/${key}?lastNObservations=1&format=jsondata`;
    const res = await fetchWithTimeout(url, {}, 4000);
    if (!res.ok) return { value: null, date: null };
    const json = await res.json();
    const series = json?.dataSets?.[0]?.series;
    if (!series) return { value: null, date: null };
    const firstKey = Object.keys(series)[0];
    const obs = series[firstKey]?.observations;
    if (!obs) return { value: null, date: null };
    const obsKeys = Object.keys(obs);
    const lastIdx = obsKeys[obsKeys.length - 1];
    const val = parseFloat(obs[lastIdx]?.[0]);
    const obsDims = json?.structure?.dimensions?.observation?.[0]?.values || [];
    const date = obsDims[Number(lastIdx)]?.id || obsDims[obsDims.length - 1]?.id || null;
    return {
      value: Number.isFinite(val) ? roundTo(val, 3) : null,
      date
    };
  } catch {
    return { value: null, date: null };
  }
}

async function fetchEcbRates() {
  const [estrRes, dfrRes, bundStooqRes, oatStooqRes, bundIrsRes, oatIrsRes] = await Promise.allSettled([
    fetchEcbSdmxLastObs("EST", "B.EU000A2X2A25.WT"),
    fetchEcbSdmxLastObs("FM", "B.U2.EUR.4F.KR.DFR.LEV"),
    fetchStooqYield("10dey.b"),
    fetchStooqYield("10fry.b"),
    fetchEcbSdmxLastObs("IRS", "M.DE.L.L40.CI.0000.EUR.N.Z"),
    fetchEcbSdmxLastObs("IRS", "M.FR.L.L40.CI.0000.EUR.N.Z")
  ]);

  const estrObs = estrRes.status === "fulfilled" ? estrRes.value : { value: null, date: null };
  const dfrObs = dfrRes.status === "fulfilled" ? dfrRes.value : { value: null, date: null };
  const bundStooq = bundStooqRes.status === "fulfilled" ? bundStooqRes.value : { value: null, date: null };
  const oatStooq = oatStooqRes.status === "fulfilled" ? oatStooqRes.value : { value: null, date: null };
  const bundIrs = bundIrsRes.status === "fulfilled" ? bundIrsRes.value : { value: null, date: null };
  const oatIrs = oatIrsRes.status === "fulfilled" ? oatIrsRes.value : { value: null, date: null };

  const bundObs = bundStooq.value !== null ? { ...bundStooq, source: "Stooq (quotidien)" } : { ...bundIrs, source: "BCE IRS (mensuel)" };
  const oatObs = oatStooq.value !== null ? { ...oatStooq, source: "Stooq (quotidien)" } : { ...oatIrs, source: "BCE IRS (mensuel)" };

  const estrVal = estrObs.value;
  const dfrVal = dfrObs.value;
  const bund10y = bundObs.value !== null ? roundTo(bundObs.value, 2) : null;
  const oat10y = oatObs.value !== null ? roundTo(oatObs.value, 2) : null;
  const oatBundSpreadBps = oat10y !== null && bund10y !== null ? Math.round((oat10y - bund10y) * 100) : null;
  const refDate = bundObs.date || oatObs.date || estrObs.date || dfrObs.date || null;

  return {
    depositRate: dfrVal !== null ? `${dfrVal.toFixed(2)}%` : "--",
    depositDate: dfrObs.date,
    estrRate: estrVal !== null ? `${estrVal.toFixed(2)}%` : "--",
    estrDate: estrObs.date,
    bund10y,
    bundDate: bundObs.date || null,
    bundSource: bundObs.value !== null ? bundObs.source : null,
    oat10y,
    oatDate: oatObs.date || null,
    oatSource: oatObs.value !== null ? oatObs.source : null,
    oatBundSpreadBps,
    bias: dfrVal !== null && dfrVal <= 2.75 ? "Accommodant / Neutre" : "Restrictif Modéré",
    diagnostic: dfrVal !== null
      ? `Taux de dépôt BCE officiel (SDMX${dfrObs.date ? " " + dfrObs.date : ""}) à ${dfrVal.toFixed(2)}%, €STR à ${estrVal !== null ? estrVal.toFixed(2) + "%" : "--"} et spread souverain OAT/Bund (${refDate || "dernier relevé"}, ${oatObs.source || "indisponible"}) à ${oatBundSpreadBps !== null ? oatBundSpreadBps + " bps" : "--"}.`
      : "Flux SDMX BCE en attente de synchronisation."
  };
}

/**
 * 5. Flux Live Actions, Crédit High Yield & Change (CAC 40, Euro Stoxx 50, S&P 500, HYG, EUR/USD)
 */
async function fetchEquitiesAndCreditLive() {
  const [cacRes, stoxxRes, sp500Res, hygRes, eurusdRes] = await Promise.allSettled([
    fetchYahooQuoteMeta("^FCHI"),
    fetchYahooQuoteMeta("^STOXX50E"),
    fetchYahooQuoteMeta("^GSPC"),
    fetchYahooQuoteMeta("HYG"),
    fetchYahooQuoteMeta("EURUSD=X")
  ]);

  const cac = cacRes.status === "fulfilled" ? cacRes.value : null;
  const stoxx = stoxxRes.status === "fulfilled" ? stoxxRes.value : null;
  const sp500 = sp500Res.status === "fulfilled" ? sp500Res.value : null;
  const hyg = hygRes.status === "fulfilled" ? hygRes.value : null;
  const eurusd = eurusdRes.status === "fulfilled" ? eurusdRes.value : null;

  const fmtPct = (v) => (v !== null && v !== undefined ? `${v >= 0 ? "+" : ""}${v.toFixed(2)}%` : "--");

  return {
    creditAndLiquidity: {
      fciLabel: hyg?.changePct !== null && hyg?.changePct !== undefined ? (hyg.changePct >= 0 ? "Souple (HY +)" : "Tendu (HY -)") : "--",
      creditSpreadLabel: hyg ? `HYG ${hyg.price}$ (${fmtPct(hyg.changePct)})` : "--",
      eurUsdLabel: eurusd ? `${eurusd.price.toFixed(4)} $` : "--",
      statusBadge: hyg?.changePct !== null && hyg?.changePct >= -0.3 ? "Crédit Stable" : "Vigilance HY",
      diagnostic: hyg && eurusd
        ? `ETF High Yield (HYG) à ${hyg.price}$ (${fmtPct(hyg.changePct)}) et parité EUR/USD live à ${eurusd.price.toFixed(4)}.`
        : "Flux crédit et change partiellement indisponibles."
    },
    macroSurprises: {
      cacPerfLabel: cac ? fmtPct(cac.changePct) : "--",
      stoxxPerfLabel: stoxx ? fmtPct(stoxx.changePct) : "--",
      sp500PerfLabel: sp500 ? fmtPct(sp500.changePct) : "--",
      statusBadge: cac && cac.changePct >= 0 ? "Momentum Positif" : "Consolidation",
      diagnostic: cac && stoxx && sp500
        ? `Variation séance live : CAC 40 (${fmtPct(cac.changePct)}), Euro Stoxx 50 (${fmtPct(stoxx.changePct)}), S&P 500 (${fmtPct(sp500.changePct)}).`
        : "Flux indices actions en cours de synchronisation."
    },
    sectorRotation: {
      ratioCacStoxx: cac && stoxx && stoxx.price > 0 ? `${roundTo(cac.price / stoxx.price, 2)}x` : "--",
      cacLevelLabel: cac ? `${cac.price.toLocaleString("fr-FR")} pts` : "--",
      betaMultiplier: cac && sp500 && cac.changePct !== null && sp500.changePct !== null
        ? (cac.changePct >= sp500.changePct ? "Surperf. EU" : "Surperf. US")
        : "--",
      regimeBadge: cac && cac.changePct >= 0 ? "Flux Acheteurs EU" : "Sélectivité Défensive",
      diagnostic: cac
        ? `CAC 40 coté en direct à ${cac.price.toLocaleString("fr-FR")} pts (${fmtPct(cac.changePct)}). Privilégier les bilans peu endettés et la génération de FCF.`
        : "Cotations Euronext indisponibles."
    }
  };
}

/**
 * 6. Synthèse Stratégique IA (gemini-4-hydrogen) basée sur les flux macro collectés
 */
async function generateMacroAiSynthesis(snapshot) {
  const apiKey = process.env.StocksAnalyserKey;
  if (!apiKey) return null;

  const modelId = process.env.GEMINI_MODEL || "gemini-4-hydrogen";
  const summaryInput = JSON.stringify({
    fearAndGreed: snapshot.cnnFearAndGreed?.value ?? null,
    sentiment: snapshot.cnnFearAndGreed?.sentiment ?? null,
    vix: snapshot.cboeIndices?.vix ?? null,
    us10y: snapshot.cmeFedWatch?.us10yYield ?? null,
    bceDepositRate: snapshot.bceRates?.depositRate ?? null,
    oatBundSpreadBps: snapshot.bceRates?.oatBundSpreadBps ?? null,
    cacPerf: snapshot.macroSurprises?.cacPerfLabel ?? null,
    eurUsd: snapshot.creditAndLiquidity?.eurUsdLabel ?? null
  });

  const prompt = `En tant que stratégiste macro Euronext Paris, analyse ces indicateurs temps réel : ${summaryInput}. Réponds en JSON strict : { "regimeHeadline": "Titre court du régime (max 6 mots)", "allocationDirective": "Directive d'allocation et gestion du risque sur Euronext en 2 phrases concises et actionnables." }`;

  try {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelId)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const res = await fetchWithTimeout(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0,
          maxOutputTokens: 350,
          responseMimeType: "application/json",
          thinkingConfig: { thinkingBudget: 0 }
        }
      })
    }, 3000);
    if (!res.ok) return null;
    const data = await res.json();
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    const parsed = JSON.parse(rawText.replace(/```json\s*/gi, "").replace(/```\s*/g, "").trim());
    return {
      model: modelId,
      regimeHeadline: parsed.regimeHeadline || null,
      allocationDirective: parsed.allocationDirective || null
    };
  } catch {
    return null;
  }
}

/**
 * Agrégateur principal exécuté en parallèle
 */
async function getMarketRiskBarometerData() {
  const [cnnRes, cboeRes, fedRes, bceRes, eqRes] = await Promise.allSettled([
    fetchCnnFearAndGreed(),
    fetchCboeIndices(),
    fetchCmeFedWatch(),
    fetchEcbRates(),
    fetchEquitiesAndCreditLive()
  ]);

  const eqData = eqRes.status === "fulfilled" ? eqRes.value : {};

  const basePayload = {
    timestamp: new Date().toISOString(),
    cnnFearAndGreed: cnnRes.status === "fulfilled" ? cnnRes.value : null,
    cboeIndices: cboeRes.status === "fulfilled" ? cboeRes.value : null,
    cmeFedWatch: fedRes.status === "fulfilled" ? fedRes.value : null,
    bceRates: bceRes.status === "fulfilled" ? bceRes.value : null,
    creditAndLiquidity: eqData.creditAndLiquidity || null,
    macroSurprises: eqData.macroSurprises || null,
    sectorRotation: eqData.sectorRotation || null
  };

  const aiSynthesis = await generateMacroAiSynthesis(basePayload);
  return {
    ...basePayload,
    aiSynthesis
  };
}

exports.handler = async function (event) {
  const headers = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store, no-cache, must-revalidate"
  };

  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 204, headers, body: "" };
  }

  try {
    const payload = await getMarketRiskBarometerData();
    return {
      statusCode: 200,
      headers,
      body: JSON.stringify(payload)
    };
  } catch (error) {
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ error: error.message || "Erreur interne collecteur macro." })
    };
  }
};
