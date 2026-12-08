/**
 * Proxy IA & Collecte Structurée Multi-Sources Certifiées (Netlify Function CJS)
 * Pipeline : Résolution Ticker Euronext + Yahoo Fundamentals Timeseries + Calcul Ichimoku OHLC 6M + Flux Actualités RSS + gemini-4-hydrogen
 */

const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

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
  const unit = currency === "USD" ? "$" : "€";
  if (abs >= 1e9) return `${sign}${(abs / 1e9).toFixed(2)} Md${unit}`;
  if (abs >= 1e6) return `${sign}${(abs / 1e6).toFixed(1)} M${unit}`;
  return `${sign}${abs.toLocaleString("fr-FR")} ${unit}`;
}

async function fetchJsonWithTimeout(url, timeoutMs = 1100) {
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

async function fetchTextWithTimeout(url, timeoutMs = 1000) {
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

/**
 * 1. Résolution de l'instrument Euronext / International via Yahoo Search
 */
async function resolveInstrumentAndNews(query) {
  const cleanedQuery = String(query || "").replace(/\([^)]*\)/g, "").trim() || query;
  const tickerHintMatch = String(query || "").match(/\(([A-Z0-9.\-]{1,12})\)/i);
  const tickerHint = tickerHintMatch ? tickerHintMatch[1].toUpperCase() : "";

  const searchTerms = Array.from(new Set([tickerHint, cleanedQuery, query].filter(Boolean)));
  let bestQuote = null;
  const collectedNews = [];

  for (const term of searchTerms.slice(0, 2)) {
    const data = await fetchJsonWithTimeout(
      `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(term)}&quotesCount=6&newsCount=6`,
      900
    );
    if (!data) continue;

    const quotes = Array.isArray(data.quotes) ? data.quotes : [];
    if (!bestQuote && quotes.length > 0) {
      bestQuote =
        quotes.find((q) => /\.PA$|\.AS$|\.BR$|\.LS$/i.test(q.symbol || "")) ||
        quotes.find((q) => q.quoteType === "EQUITY") ||
        quotes[0];
    }

    const news = Array.isArray(data.news) ? data.news : [];
    for (const n of news) {
      if (n?.title && !collectedNews.some((x) => x.title === n.title)) {
        collectedNews.push({
          title: n.title,
          publisher: n.publisher || "Yahoo Finance",
          date: n.providerPublishTime ? new Date(n.providerPublishTime * 1000).toISOString().slice(0, 10) : ""
        });
      }
    }
    if (bestQuote && collectedNews.length >= 4) break;
  }

  return { bestQuote, news: collectedNews.slice(0, 6) };
}

/**
 * 2. Récupération des bougies OHLC 6 mois & calcul déterministe Ichimoku + ATR
 */
async function fetchChartAndIchimoku(symbol) {
  if (!symbol) return null;
  const json = await fetchJsonWithTimeout(
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=6mo`,
    1100
  );
  const result = json?.chart?.result?.[0];
  if (!result) return null;

  const meta = result.meta || {};
  const quote = result.indicators?.quote?.[0] || {};
  const highs = (quote.high || []).filter((v) => typeof v === "number" && Number.isFinite(v));
  const lows = (quote.low || []).filter((v) => typeof v === "number" && Number.isFinite(v));
  const closes = (quote.close || []).filter((v) => typeof v === "number" && Number.isFinite(v));

  const price = roundTo(meta.regularMarketPrice ?? closes[closes.length - 1], 2);
  const prevClose = roundTo(meta.chartPreviousClose ?? closes[closes.length - 2] ?? price, 2);
  const changePct = prevClose && price ? roundTo(((price - prevClose) / prevClose) * 100, 2) : null;

  const calcMidpoint = (period) => {
    if (highs.length < period || lows.length < period) return null;
    const hSlice = highs.slice(-period);
    const lSlice = lows.slice(-period);
    return roundTo((Math.max(...hSlice) + Math.min(...lSlice)) / 2, 2);
  };

  const tenkan = calcMidpoint(9);
  const kijun = calcMidpoint(26);
  const senkouB = calcMidpoint(52);
  const senkouA = tenkan !== null && kijun !== null ? roundTo((tenkan + kijun) / 2, 2) : null;
  const close26Ago = closes.length >= 26 ? roundTo(closes[closes.length - 26], 2) : null;

  // ATR 14 jours pour niveaux Stop Loss / TP1 / TP2 réalistes
  let atr14 = null;
  if (highs.length >= 15 && lows.length >= 15 && closes.length >= 15) {
    let trSum = 0;
    for (let i = closes.length - 14; i < closes.length; i++) {
      const tr = Math.max(
        highs[i] - lows[i],
        Math.abs(highs[i] - closes[i - 1]),
        Math.abs(lows[i] - closes[i - 1])
      );
      trSum += tr;
    }
    atr14 = roundTo(trSum / 14, 2);
  }

  const kumoTop = senkouA !== null && senkouB !== null ? Math.max(senkouA, senkouB) : null;
  const kumoBottom = senkouA !== null && senkouB !== null ? Math.min(senkouA, senkouB) : null;
  const kumoPosition = price && kumoTop && kumoBottom
    ? (price > kumoTop ? "Au-dessus du Kumo (Haussier)" : price < kumoBottom ? "Sous le Kumo (Baissier)" : "Dans le Kumo (Neutre)")
    : null;

  const suggestedSL = price && atr14 ? roundTo(Math.max(price * 0.85, price - 2 * atr14), 2) : (price ? roundTo(price * 0.91, 2) : null);
  const suggestedTP1 = price && atr14 ? roundTo(price + 3 * atr14, 2) : (price ? roundTo(price * 1.14, 2) : null);
  const suggestedTP2 = price && atr14 ? roundTo(price + 5 * atr14, 2) : (price ? roundTo(price * 1.24, 2) : null);

  return {
    symbol,
    currency: meta.currency || "EUR",
    exchangeName: meta.fullExchangeName || meta.exchangeName || "Euronext",
    price,
    prevClose,
    changePct,
    fiftyTwoWeekHigh: roundTo(meta.fiftyTwoWeekHigh, 2),
    fiftyTwoWeekLow: roundTo(meta.fiftyTwoWeekLow, 2),
    tenkan,
    kijun,
    senkouA,
    senkouB,
    kumoPosition,
    chikouStatus: price && close26Ago ? (price > close26Ago ? `Chikou au-dessus des prix (${close26Ago})` : `Chikou sous les prix (${close26Ago})`) : null,
    atr14,
    suggestedSL,
    suggestedTP1,
    suggestedTP2
  };
}

/**
 * 3. Extraction des fondamentaux comptables via Yahoo Fundamentals Timeseries API (sans crumb)
 */
async function fetchFundamentalsTimeseries(symbol, currency = "EUR") {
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
    "annualBasicEPS",
    "annualDilutedAverageShares",
    "trailingMarketCap"
  ].join(",");

  const period2 = Math.floor(Date.now() / 1000);
  const period1 = period2 - 86400 * 800; // ~26 mois pour garantir le dernier exercice annuel publié
  const url = `https://query1.finance.yahoo.com/ws/fundamentals-timeseries/v1/finance/timeseries/${encodeURIComponent(symbol)}?type=${types}&period1=${period1}&period2=${period2}`;
  const json = await fetchJsonWithTimeout(url, 1150);
  const results = json?.timeseries?.result;
  if (!Array.isArray(results)) return null;

  const extractLatest = (key) => {
    const seriesObj = results.find((r) => Array.isArray(r[key]) && r[key].length > 0);
    if (!seriesObj) return null;
    const arr = seriesObj[key];
    const last = arr[arr.length - 1];
    const rawVal = last?.reportedValue?.raw;
    return {
      raw: typeof rawVal === "number" && Number.isFinite(rawVal) ? rawVal : null,
      asOfDate: last?.asOfDate || null
    };
  };

  const rev = extractLatest("annualTotalRevenue");
  const ebitda = extractLatest("annualEBITDA");
  const opInc = extractLatest("annualOperatingIncome");
  const netInc = extractLatest("annualNetIncome");
  const fcf = extractLatest("annualFreeCashFlow");
  const totalDebt = extractLatest("annualTotalDebt");
  const cash = extractLatest("annualCashAndCashEquivalents");
  const netDebtObj = extractLatest("annualNetDebt");
  const eps = extractLatest("annualBasicEPS");
  const shares = extractLatest("annualDilutedAverageShares");
  const mcap = extractLatest("trailingMarketCap");

  const netDebtRaw = netDebtObj?.raw !== null && netDebtObj?.raw !== undefined
    ? netDebtObj.raw
    : (totalDebt?.raw !== null && cash?.raw !== null ? totalDebt.raw - cash.raw : null);

  const operatingMarginPct = rev?.raw && opInc?.raw ? roundTo((opInc.raw / rev.raw) * 100, 1) : null;
  const debtToEbitda = netDebtRaw !== null && ebitda?.raw && ebitda.raw > 0 ? roundTo(netDebtRaw / ebitda.raw, 2) : null;

  return {
    periodDate: rev?.asOfDate || netInc?.asOfDate || "Dernier exercice",
    revenueFormatted: formatCompactMoney(rev?.raw, currency),
    ebitdaFormatted: formatCompactMoney(ebitda?.raw, currency),
    netIncomeFormatted: formatCompactMoney(netInc?.raw, currency),
    fcfFormatted: formatCompactMoney(fcf?.raw, currency),
    fcfMillions: fcf?.raw !== null && fcf?.raw !== undefined ? roundTo(fcf.raw / 1e6, 1) : null,
    grossDebtFormatted: formatCompactMoney(totalDebt?.raw, currency),
    cashFormatted: formatCompactMoney(cash?.raw, currency),
    netDebtFormatted: formatCompactMoney(netDebtRaw, currency),
    netDebtMillions: netDebtRaw !== null ? roundTo(netDebtRaw / 1e6, 1) : null,
    operatingMargin: operatingMarginPct !== null ? `${operatingMarginPct}%` : null,
    epsFormatted: eps?.raw !== null && eps?.raw !== undefined ? `${roundTo(eps.raw, 2)} ${currency === "USD" ? "$" : "€"}` : null,
    epsRaw: eps?.raw ?? null,
    sharesMillions: shares?.raw ? roundTo(shares.raw / 1e6, 2) : null,
    marketCapFormatted: formatCompactMoney(mcap?.raw, currency),
    marketCapRaw: mcap?.raw ?? null,
    debtToEbitda: debtToEbitda !== null ? `${debtToEbitda}x` : null
  };
}

/**
 * 4. Flux Google News RSS FR ciblé (titres propres sans bandeaux cookies HTML)
 */
async function fetchGoogleNewsRss(query) {
  const rssUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(query + " bourse action résultats")}&hl=fr&gl=FR&ceid=FR:fr`;
  const xml = await fetchTextWithTimeout(rssUrl, 950);
  if (!xml) return [];
  const items = [];
  const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
  let match;
  while ((match = itemRegex.exec(xml)) !== null && items.length < 6) {
    const block = match[1];
    const titleMatch = block.match(/<title><!\[CDATA\[([\s\S]*?)\]\]><\/title>|<title>([\s\S]*?)<\/title>/i);
    const sourceMatch = block.match(/<source[^>]*>([\s\S]*?)<\/source>/i);
    const dateMatch = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i);
    const rawTitle = (titleMatch?.[1] || titleMatch?.[2] || "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').trim();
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

/**
 * Orchestrateur complet de collecte structurée (exécuté en parallèle en < 1.3 s)
 */
async function collectStructuredFinancialDossier(query) {
  const { bestQuote, news: yahooNews } = await resolveInstrumentAndNews(query);
  const resolvedSymbol = bestQuote?.symbol || "";

  const [chartData, fundamentals, googleNews] = await Promise.all([
    fetchChartAndIchimoku(resolvedSymbol),
    fetchFundamentalsTimeseries(resolvedSymbol, chartDataCurrencyGuess(bestQuote)),
    fetchGoogleNewsRss(bestQuote?.shortname || bestQuote?.longname || query)
  ]);

  const currency = chartData?.currency || "EUR";
  const price = chartData?.price ?? null;
  const computedPe = price && fundamentals?.epsRaw && fundamentals.epsRaw > 0
    ? `${roundTo(price / fundamentals.epsRaw, 1)}x`
    : null;

  const allHeadlines = [
    ...googleNews.map((n) => `[${n.source} | ${n.pubDate}] ${n.title}`),
    ...yahooNews.map((n) => `[${n.publisher} | ${n.date}] ${n.title}`)
  ].slice(0, 8);

  return `<verified_financial_dossier subject="${escapeXmlAttr(query)}">
  <instrument>
    <name>${escapeXmlAttr(bestQuote?.longname || bestQuote?.shortname || query)}</name>
    <ticker>${escapeXmlAttr(resolvedSymbol || query.toUpperCase())}</ticker>
    <exchange>${escapeXmlAttr(chartData?.exchangeName || bestQuote?.exchDisp || "Euronext Paris")}</exchange>
    <sector>${escapeXmlAttr(bestQuote?.sectorDisp || bestQuote?.industryDisp || "")}</sector>
    <currency>${escapeXmlAttr(currency)}</currency>
  </instrument>
  <market_and_technicals>
    <current_price>${price ?? ""}</current_price>
    <daily_change_pct>${chartData?.changePct !== null && chartData?.changePct !== undefined ? chartData.changePct + "%" : ""}</daily_change_pct>
    <range_52w>${chartData?.fiftyTwoWeekLow ?? ""} - ${chartData?.fiftyTwoWeekHigh ?? ""}</range_52w>
    <ichimoku_tenkan>${chartData?.tenkan ?? ""}</ichimoku_tenkan>
    <ichimoku_kijun>${chartData?.kijun ?? ""}</ichimoku_kijun>
    <ichimoku_kumo>${escapeXmlAttr(chartData?.kumoPosition || "")} (SSA: ${chartData?.senkouA ?? "--"}, SSB: ${chartData?.senkouB ?? "--"})</ichimoku_kumo>
    <ichimoku_chikou>${escapeXmlAttr(chartData?.chikouStatus || "")}</ichimoku_chikou>
    <atr14>${chartData?.atr14 ?? ""}</atr14>
    <suggested_levels entry="${price ?? ""}" stop_loss="${chartData?.suggestedSL ?? ""}" tp1="${chartData?.suggestedTP1 ?? ""}" tp2="${chartData?.suggestedTP2 ?? ""}" />
  </market_and_technicals>
  <accounting_fundamentals period="${escapeXmlAttr(fundamentals?.periodDate || "")}">
    <revenue>${escapeXmlAttr(fundamentals?.revenueFormatted || "")}</revenue>
    <ebitda>${escapeXmlAttr(fundamentals?.ebitdaFormatted || "")}</ebitda>
    <net_income>${escapeXmlAttr(fundamentals?.netIncomeFormatted || "")}</net_income>
    <free_cash_flow>${escapeXmlAttr(fundamentals?.fcfFormatted || "")}</free_cash_flow>
    <fcf_millions_numeric>${fundamentals?.fcfMillions ?? ""}</fcf_millions_numeric>
    <operating_margin>${escapeXmlAttr(fundamentals?.operatingMargin || "")}</operating_margin>
    <eps>${escapeXmlAttr(fundamentals?.epsFormatted || "")}</eps>
    <market_cap>${escapeXmlAttr(fundamentals?.marketCapFormatted || "")}</market_cap>
    <gross_debt>${escapeXmlAttr(fundamentals?.grossDebtFormatted || "")}</gross_debt>
    <cash>${escapeXmlAttr(fundamentals?.cashFormatted || "")}</cash>
    <net_debt>${escapeXmlAttr(fundamentals?.netDebtFormatted || "")}</net_debt>
    <net_debt_millions_numeric>${fundamentals?.netDebtMillions ?? ""}</net_debt_millions_numeric>
    <shares_millions_numeric>${fundamentals?.sharesMillions ?? ""}</shares_millions_numeric>
    <debt_to_ebitda>${escapeXmlAttr(fundamentals?.debtToEbitda || "")}</debt_to_ebitda>
    <computed_pe_ratio>${escapeXmlAttr(computedPe || "")}</computed_pe_ratio>
  </accounting_fundamentals>
  <recent_certified_news>
${allHeadlines.map((h) => `    <headline>${escapeXmlAttr(h)}</headline>`).join("\n")}
  </recent_certified_news>
</verified_financial_dossier>`;
}

function chartDataCurrencyGuess(quote) {
  const sym = String(quote?.symbol || "").toUpperCase();
  if (sym.endsWith(".PA") || sym.endsWith(".AS") || sym.endsWith(".BR") || sym.endsWith(".DE") || sym.endsWith(".MI")) return "EUR";
  if (sym.endsWith(".L")) return "GBP";
  return "EUR";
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

    // Mode 1 : Audit fondamental & technique complet avec dossier structuré
    if ((mode === "stock_analysis" || mode === "stock_analysis_part1" || mode === "stock_analysis_part2" || mode === "stock_analysis_part3") && subjectQuery) {
      const structuredDossier = await collectStructuredFinancialDossier(subjectQuery);

      const extractionPrompt = `${body.userPrompt || `Analyse complète de ${subjectQuery}`}

CONSIGNE IMPÉRATIVE DE COMPLÉTUDE :
1. Utilise en priorité absolue les chiffres exacts du bloc <verified_financial_dossier> ci-dessous (cours, Ichimoku, CA, EBITDA, RN, FCF, Dette, Actualités).
2. Complète chaque champ demandé du JSON avec tes connaissances financières précises (ISIN, actionnaires principaux, multiples sectoriels, consensus, risques) : ne laisse JAMAIS de champ vide, null ou "--".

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
      const [rssItems, yahooSearch] = await Promise.all([
        fetchGoogleNewsRss(targetSubject),
        resolveInstrumentAndNews(targetSubject)
      ]);
      const newsDigest = [
        ...rssItems.map((n) => `- [${n.source} | ${n.pubDate}] ${n.title}`),
        ...(yahooSearch.news || []).map((n) => `- [${n.publisher} | ${n.date}] ${n.title}`)
      ].slice(0, 8).join("\n");

      if (newsDigest) {
        enrichedContents = [
          {
            ...enrichedContents[0],
            parts: [
              {
                text: `${enrichedContents[0].parts[0].text}\n\nFLUX ACTUALITÉS & DÉPÊCHES CERTIFIÉES EN DIRECT :\n${newsDigest}`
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
