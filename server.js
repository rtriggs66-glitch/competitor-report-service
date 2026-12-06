const express = require("express");
const Stripe = require("stripe");
const PDFDocument = require("pdfkit");
const crypto = require("crypto");

// SEARCH SWAP 2026-12-01 — Google Custom Search JSON API dies Jan 1, 2027.
// webSearch() now tries Tavily first (free Researcher plan: 1,000 basic
// searches/month, no card, 1 credit per basic search) and falls back to
// Google only while Google still answers. Nothing else changed: the
// return format ("- title: snippet (link)", up to 5 lines) is identical,
// so discovery, Groq prompts, PDF and email code are untouched.
// Setup: Wayne signs up at tavily.com (free, no card), copies the key
// (starts tvly-), adds TAVILY_API_KEY in Render env vars, redeploys.

const app = express();
// Trim pasted secrets: a stray space or newline in an env value would
// otherwise break webhook signature checks (and looks identical on screen).
const STRIPE_SECRET_KEY = (process.env.STRIPE_SECRET_KEY || "").trim();
const STRIPE_WEBHOOK_SECRET = (process.env.STRIPE_WEBHOOK_SECRET || "").trim();
const stripe = new Stripe(STRIPE_SECRET_KEY);

// Lovable handoff: buyer follow-up questions live on the Lovable site,
// not on this server. All three values come from Render env vars.
// Reports still deliver if they are missing — Q&A access simply is not
// created. Never put these values in code, chat, or the repo.
const LOVABLE_CALLBACK_URL = (process.env.LOVABLE_CALLBACK_URL || "").trim();
const LOVABLE_CALLBACK_SECRET = (process.env.LOVABLE_CALLBACK_SECRET || "").trim();
const LOVABLE_SITE_URL = (process.env.LOVABLE_SITE_URL || "").trim().replace(/\/$/, "");
const QUESTIONS_TOTAL = 5;
const CLAIM_TTL_MS = 30 * 24 * 60 * 60 * 1000; // claim link good for 30 days

// Startup check: log any missing env vars so failures are obvious in Render logs
const requiredEnv = [
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "TAVILY_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_CX",
  "GROQ_API_KEY",
  "BREVO_API_KEY",
];
const missingEnv = requiredEnv.filter((k) => !process.env[k]);
if (missingEnv.length > 0) {
  console.error("Missing env vars:", missingEnv.join(", "));
}

// Startup diagnostics: lengths and prefixes only, never secret values.
{
  const sk = STRIPE_SECRET_KEY;
  const wh = STRIPE_WEBHOOK_SECRET;
  console.log(
    `Stripe key check: len=${sk.length} live=${sk.startsWith("sk_live_")} test=${sk.startsWith("sk_test_")}`
  );
  console.log(
    `Webhook secret check: len=${wh.length} trimmed=${wh.trim().length} whsec=${wh.startsWith("whsec_")}`
  );
}
// In-memory only. Durable truth lives in Lovable's DB (unique
// checkout_session_id, questions_used) and in Stripe (event + session).
// A Render restart clears these maps. That must never grant access or
// reset an allowance — Lovable enforces the count, and a duplicate
// webhook after a restart re-sends the SAME payload (same claim token,
// same idempotency key) instead of creating a new one.
const inflightSessions = new Set();
const deliveredSessions = new Map();
const seenEvents = new Set();

if (!process.env.BREVO_SENDER_EMAIL && !process.env.GMAIL_USER) {
  console.error(
    "Missing email sender: set BREVO_SENDER_EMAIL or GMAIL_USER to your Brevo-verified sender address."
  );
}
if (!LOVABLE_CALLBACK_URL || !LOVABLE_CALLBACK_SECRET || !LOVABLE_SITE_URL) {
  console.error(
    "Lovable Q&A not configured: set LOVABLE_CALLBACK_URL, LOVABLE_CALLBACK_SECRET and LOVABLE_SITE_URL. Reports still deliver without them."
  );
}

app.get("/", (req, res) => {
  res.send("Competitor report service is running.");
});

app.post(
  "/webhook",
  express.raw({ type: "application/json" }),
  async (req, res) => {
    let event;
    try {
      event = stripe.webhooks.constructEvent(
        req.body,
        req.headers["stripe-signature"],
        STRIPE_WEBHOOK_SECRET
      );
    } catch (err) {
      console.error("Webhook signature check failed:", err.message);
      return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    // Ack fast so Stripe does not retry. All granting happens below, and
    // only after the report email succeeds. A failure after this ack does
    // NOT trigger a Stripe retry — recovery is resending the event from
    // the Stripe dashboard, which is safe: duplicates never re-grant.
    res.status(200).send("Received");

    if (event.type === "checkout.session.async_payment_failed") {
      console.log(
        `Async payment failed for session ${event.data.object.id}; no access granted.`
      );
      return;
    }
    if (
      event.type !== "checkout.session.completed" &&
      event.type !== "checkout.session.async_payment_succeeded"
    ) {
      return;
    }

    const session = event.data.object;

    // Grant ONLY a successfully paid, one-time $19 purchase of this report —
    // or a $0 order paid with a 100% discount code (the COMPETITION free
    // code Wayne hands to fellow competition entrants). The event object is
    // authenticated by the Stripe signature above, so these fields are
    // trustworthy. Never trust values from a browser.
    if (session.payment_status !== "paid") {
      console.log(
        `Session ${session.id} payment_status=${session.payment_status}; no access granted.`
      );
      return;
    }
    if (session.mode !== "payment") {
      console.log(
        `Session ${session.id} mode=${session.mode}; not a one-time purchase, no access granted.`
      );
      return;
    }
    const discountApplied =
      (session.total_details && (session.total_details.amount_discount || 0)) > 0 ||
      (Array.isArray(session.discounts) && session.discounts.length > 0);
    const isPaidReport =
      session.amount_total === 1900 || (session.amount_total === 0 && discountApplied);
    if (!isPaidReport || (session.currency || "").toLowerCase() !== "usd") {
      console.log(
        `Session ${session.id} amount=${session.amount_total} ${session.currency}; not the $19 report (or a $0 code order), no access granted.`
      );
      return;
    }

    // Idempotency: a duplicate Stripe delivery (same event, or a second
    // event for the same session) must never regenerate the report,
    // re-send the callback, or reset the 5-question allowance.
    if (seenEvents.has(event.id) || deliveredSessions.has(session.id)) {
      console.log(
        `Duplicate webhook for session ${session.id} (event ${event.id}); skipped, allowance untouched.`
      );
      return;
    }
    if (inflightSessions.has(session.id)) {
      console.log(
        `Concurrent webhook for session ${session.id}; first delivery is handling it.`
      );
      return;
    }
    inflightSessions.add(session.id);

    try {
      const email = session.customer_details && session.customer_details.email;
      const fields = session.custom_fields || [];
      // Custom fields can be text, numeric, or dropdown depending on how
      // the payment link defines them. Read whichever shape is present.
      const getField = (i) => {
        const f = fields[i];
        if (!f) return "";
        if (f.text) return f.text.value || "";
        if (f.numeric) return f.numeric.value || "";
        if (f.dropdown) return f.dropdown.value || "";
        return "";
      };
      // Intake: the customer describes THEIR business.
      // Payment link field order (changed 2026-11-24 — the old
      // "competitors you already know" field was removed):
      // 1 business name, 2 what it does,
      // 3 how much they have to invest (optional).
      // Discovery finds the competitors now — buyers no longer name any.
      const businessName =
        getField(0) ||
        (session.customer_details && session.customer_details.business_name) ||
        "the customer's business";
      const businessType = getField(1);
      // Optional: how much money they have to invest in the idea (field 3).
      // Parsed to a plain number; anything unparseable counts as "not stated".
      // The field is TEXT type on the link, so "$5,000" and "5000" both work.
      const investmentAmount = parseInvestmentAmount(getField(2));
      const address = (session.customer_details && session.customer_details.address) || {};
      const location = [address.city, address.state, address.country]
        .filter(Boolean)
        .join(", ");

      console.log(
        `New order from ${email} for ${businessName} (${businessType || "type not given"}, ${location || "no location"}${investmentAmount ? `, investing $${investmentAmount.toLocaleString("en-US")}` : ""})`
      );

      const discovered = await discoverCompetitors(businessType, location, businessName);
      const discoveryResults = discovered.discoveryResults;
      // Discovery finds the competitors (max 3) — buyers name none.
      const seen = new Set();
      const names = [];
      for (const n of discovered.names) {
        const key = n.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          names.push(n);
        }
      }
      names.splice(3);
      console.log(`Competitors for report: ${names.join(", ") || "(none)"}`);

      const searchResults = await Promise.all(
        names.map((name) => searchCompetitor(name, location))
      );
      const reportText = await writeReportWithGroq(
        businessName,
        businessType,
        location,
        names,
        searchResults,
        discoveryResults,
        investmentAmount
      );
      const pdfBuffer = await buildPdf(businessName, reportText);

      if (!email) {
        console.error("No customer email found on session; could not send.");
        return;
      }

      // Claim token: proves ownership of the checkout email. The raw token
      // goes ONLY to the buyer's inbox (in the report email) and to
      // Lovable's server (in the signed callback). Lovable stores only
      // its SHA-256 hash. A browser-supplied email or session ID alone
      // can never claim access.
      const claimToken = crypto.randomBytes(32).toString("base64url");
      const claimTokenHash = sha256Hex(claimToken);
      const claimExpiresAt = new Date(Date.now() + CLAIM_TTL_MS).toISOString();
      const claimLink = LOVABLE_SITE_URL
        ? `${LOVABLE_SITE_URL}/claim?token=${claimToken}`
        : null;

      await sendEmail(email, businessName, pdfBuffer, claimLink);
      console.log(`Report emailed to ${email}`);

      const payload = {
        version: "ryc-lovable-1",
        event: "report.delivered",
        checkout_session_id: session.id,
        stripe_event_id: event.id,
        buyer_email: email,
        business_name: businessName,
        business_type: businessType,
        location,
        investment_amount_usd: investmentAmount,
        report_text: reportText,
        claim_token: claimToken,
        claim_expires_at: claimExpiresAt,
        questions_total: QUESTIONS_TOTAL,
        questions_used: 0,
        amount_total: session.amount_total,
        currency: (session.currency || "usd").toLowerCase(),
        mode: session.mode,
        paid_at: session.created
          ? new Date(session.created * 1000).toISOString()
          : null,
        delivered_at: new Date().toISOString(),
      };

      // Record delivery BEFORE the callback, so a retry or re-drive
      // re-sends this exact payload (same token, same idempotency key) —
      // never a new token, never a reset count.
      deliveredSessions.set(session.id, { claimTokenHash, claimExpiresAt, payload });
      seenEvents.add(event.id);
      if (seenEvents.size > 1000) {
        seenEvents.delete(seenEvents.values().next().value);
      }

      const cb = await sendLovableCallback(payload);
      if (cb.sent) {
        console.log(`Lovable callback sent for session ${session.id}`);
      } else {
        console.error(
          `Lovable callback NOT sent for session ${session.id} (${cb.reason}). Report was emailed; re-drive with POST /lovable/redrive once Lovable is reachable.`
        );
      }
    } catch (err) {
      console.error("Error processing order:", err);
    } finally {
      inflightSessions.delete(session.id);
    }
  }
);

// Health check (no secrets): confirms the service is up and whether the
// Lovable handoff is configured.
app.get("/health", (req, res) => {
  res.json({
    ok: true,
    lovableConfigured: Boolean(
      LOVABLE_CALLBACK_URL && LOVABLE_CALLBACK_SECRET && LOVABLE_SITE_URL
    ),
  });
});

// Re-drive a failed Lovable callback. Server-to-server only: the caller
// must sign the raw body with LOVABLE_CALLBACK_SECRET (same HMAC scheme
// as the callback). Re-sends the STORED payload for that session — same
// claim token, same idempotency key — so it can never reset the allowance.
// If Render restarted since delivery, the payload is gone (404): resend
// the Stripe event from the Stripe dashboard instead.
app.post(
  "/lovable/redrive",
  express.raw({ type: "application/json" }),
  async (req, res) => {
    if (!LOVABLE_CALLBACK_SECRET) {
      return res.status(503).json({ error: "lovable-not-configured" });
    }
    let body;
    try {
      body = JSON.parse(req.body.toString("utf8"));
    } catch (err) {
      return res.status(400).json({ error: "bad-json" });
    }
    const ts = req.headers["x-ryc-timestamp"];
    const sig = req.headers["x-ryc-signature"];
    if (!verifyLovableSignature(ts, sig, req.body)) {
      return res.status(401).json({ error: "bad-signature" });
    }
    const sessionId = body && body.checkout_session_id;
    const record = sessionId && deliveredSessions.get(sessionId);
    if (!record) {
      return res.status(404).json({
        error: "unknown-session",
        hint: "Render no longer holds this delivery (restart or never delivered). Resend the Stripe event from the Stripe dashboard.",
      });
    }
    const cb = await sendLovableCallback(record.payload);
    if (!cb.sent) {
      return res.status(502).json({ error: "callback-failed", reason: cb.reason });
    }
    return res.json({ resent: true, checkout_session_id: sessionId });
  }
);

function sha256Hex(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function signLovableBody(secret, timestamp, rawBody) {
  return crypto
    .createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`)
    .digest("hex");
}

function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(a || "");
  const bb = Buffer.from(b || "");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

// Verifies an incoming server-to-server request: timestamp within 5 minutes
// (replay protection) + HMAC over "<timestamp>.<raw body>".
function verifyLovableSignature(timestamp, signature, rawBody) {
  if (!timestamp || !signature || !rawBody) return false;
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(timestamp)) > 300) return false;
  const expected = signLovableBody(
    LOVABLE_CALLBACK_SECRET,
    String(timestamp),
    rawBody.toString("utf8")
  );
  return timingSafeEqualStr(signature, expected);
}

// Sends the delivered report to Lovable. 3 attempts (now, +2s, +10s).
// A failure here never fails the order — the report is already emailed.
// Use POST /lovable/redrive to retry.
async function sendLovableCallback(payload) {
  if (!LOVABLE_CALLBACK_URL || !LOVABLE_CALLBACK_SECRET) {
    return { sent: false, reason: "not-configured" };
  }
  const rawBody = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = signLovableBody(LOVABLE_CALLBACK_SECRET, timestamp, rawBody);
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, attempt === 1 ? 2000 : 10000));
    }
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      const resp = await fetch(LOVABLE_CALLBACK_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-RYC-Timestamp": timestamp,
          "X-RYC-Signature": signature,
          "X-RYC-Idempotency-Key": payload.checkout_session_id,
        },
        body: rawBody,
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (resp.ok) return { sent: true };
      lastErr = new Error(`Lovable callback HTTP ${resp.status}`);
      console.error("Lovable callback failed:", resp.status, await resp.text().catch(() => ""));
    } catch (err) {
      lastErr = err;
      console.error("Lovable callback error:", err.message);
    }
  }
  return { sent: false, reason: lastErr ? lastErr.message : "unknown" };
}

app.use(express.json());

async function searchCompetitor(name, location) {
  // Search both web-wide and location-qualified so local AND online
  // competitors surface. Location comes from the Stripe billing address.
  const queries = [`"${name}"`];
  if (location) queries.push(`"${name}" ${location}`);
  const results = await Promise.all(queries.map((q) => webSearch(q)));
  return results.join("\n");
}

// Primary search. Same input/output contract as the old googleSearch:
// one query in, up to 5 "- title: snippet (link)" lines out.
async function webSearch(query) {
  if ((process.env.TAVILY_API_KEY || "").trim()) {
    const tavily = await tavilySearch(query);
    if (tavily) return tavily;
    console.error(`Tavily returned nothing usable for "${query}"; trying Google fallback.`);
  } else {
    console.error("TAVILY_API_KEY not set; using Google fallback (dies Jan 1, 2027).");
  }
  return googleSearch(query);
}

async function tavilySearch(query) {
  try {
    const resp = await fetch("https://api.tavily.com/search", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${(process.env.TAVILY_API_KEY || "").trim()}`,
      },
      body: JSON.stringify({
        query,
        search_depth: "basic", // 1 credit per search; advanced costs 2
        max_results: 5,
      }),
    });
    const data = await resp.json();
    if (!resp.ok || !data.results || data.results.length === 0) {
      console.error(
        `Tavily search failed for "${query}":`,
        resp.status,
        (data && (data.detail || data.error)) || "no results"
      );
      return null;
    }
    return data.results
      .slice(0, 5)
      .map((item) => `- ${item.title}: ${item.content} (${item.url})`)
      .join("\n");
  } catch (err) {
    console.error(`Tavily search failed for "${query}":`, err.message);
    return null;
  }
}

// Fallback only. Google Custom Search JSON API is discontinued Jan 1, 2027;
// after that this always returns "Search unavailable" and Tavily carries it.
async function googleSearch(query) {
  try {
    const url = new URL("https://www.googleapis.com/customsearch/v1");
    url.searchParams.set("key", process.env.GOOGLE_API_KEY);
    url.searchParams.set("cx", process.env.GOOGLE_CX);
    url.searchParams.set("q", query);
    const resp = await fetch(url);
    const data = await resp.json();
    if (!data.items || data.items.length === 0) {
      return `No search results found for "${query}".`;
    }
    return data.items
      .slice(0, 5)
      .map((item) => `- ${item.title}: ${item.snippet} (${item.link})`)
      .join("\n");
  } catch (err) {
    console.error(`Google search failed for "${query}":`, err.message);
    return `Search unavailable for "${query}".`;
  }
}

// Turns the investment field into a plain number of dollars, or null.
// Accepts "$5,000", "5000", "5,000.00". Anything else counts as not stated.
function parseInvestmentAmount(raw) {
  if (!raw) return null;
  if (String(raw).includes('-')) return null;
  const cleaned = String(raw).replace(/[^0-9.]/g, "");
  if (!cleaned) return null;
  const amount = parseFloat(cleaned);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000) return null;
  return Math.round(amount);
}

async function groqChat(prompt) {
  const resp = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "openai/gpt-oss-120b",
      max_tokens: 8192,
      messages: [{ role: "user", content: prompt }],
    }),
  });
  const data = await resp.json();
  if (!data.choices || !data.choices[0]) {
    console.error("Unexpected Groq response:", JSON.stringify(data));
    throw new Error("Groq did not return a response.");
  }
  return data.choices[0].message.content;
}

async function discoverCompetitors(businessType, location, businessName) {
  // Find who this business actually competes with — including competitors
  // the customer doesn't know exist — from live search results.
  const type = businessType || businessName;
  const queries = location
    ? [
        `best ${type} in ${location}`,
        `${type} near ${location}`,
        `top rated ${type} ${location}`,
      ]
    : [`best ${type}`, `${type} reviews`, `top ${type} companies`];
  const results = await Promise.all(queries.map((q) => webSearch(q)));
  const discoveryResults = results.join("\n");

  const prompt = `A customer is starting a ${type}${location ? ` in ${location}` : ""}. From the web search results below, identify up to 3 real businesses they will compete with — the businesses a customer finds when looking for a ${type}${location ? ` in ${location}` : ""}.

Search results:
${discoveryResults}

Reply with ONLY a JSON array of up to 3 business names, like ["Name One", "Name Two", "Name Three"]. Rules:
- Only name businesses that actually appear in the search results.
- Do not include "${businessName}".
- If the results name fewer than 3, return only what you found. No other text.`;

  try {
    const text = await groqChat(prompt);
    const match = text.match(/\[[\s\S]*?\]/);
    if (match) {
      const names = JSON.parse(match[0])
        .filter((n) => typeof n === "string" && n.trim().length > 0)
        .map((n) => n.trim())
        .slice(0, 3);
      if (names.length > 0) {
        console.log(`Discovered competitors: ${names.join(", ")}`);
        return { names, discoveryResults };
      }
    }
  } catch (err) {
    console.error("Competitor discovery failed:", err.message);
  }
  console.log(
    "Competitor discovery found no names; report will identify competitors from the market results."
  );
  return { names: [], discoveryResults };
}

async function writeReportWithGroq(
  businessName,
  businessType,
  location,
  competitors,
  searchResults,
  discoveryResults,
  investmentAmount
) {
  const competitorBlocks =
    competitors.length > 0
      ? competitors
          .map(
            (name, i) =>
              `Competitor ${i + 1}: ${name}\nWeb search results:\n${searchResults[i] || "Not researched."}`
          )
          .join("\n\n")
      : "No competitor names were extracted from search. Identify the most relevant competitors from the market discovery results and your own knowledge of this market, and profile them.";

  const sharedContext = `Customer's business: ${businessName}
What it does: ${businessType || "(not stated — infer it from the business name and market context)"}
Market: ${location || "online / not specified"}
Money they have to invest: ${investmentAmount ? `$${investmentAmount.toLocaleString("en-US")}` : "(not stated)"}

Market discovery search results (what customers find when they look for this kind of business in this market):
${discoveryResults}

Competitor research:
${competitorBlocks}`;

  const formatRules = `Formatting and quality rules:
- Plain characters only: write x for multiplication and - for ranges. No italics, no special symbols.
- Write money with commas, like $52,000.
- Treat the web search results as your primary source — they are the most current information.
- Where the search results are thin, missing, or say "No search results found", fill the gap from your own knowledge. Write a full, useful section anyway.
- Cover each competitor locally AND online: a neighborhood shop can still have a strong web presence, and a national brand can have a weak local footprint. Call out both.
- NEVER write "Not found in available sources", "recommend manual follow-up", "Not researched", or any placeholder text. Every section must contain real content.
- Be specific: names of products, approximate price points, and concrete observations beat generic statements.`;

  // Part 1: what the business could be worth + competitor profiles.
  const partOnePrompt = `You are writing part 1 of a competitor research report for a paying customer. The customer did NOT name their competitors — discovering who they are up against, including competitors they don't know exist, is the core of what they paid for. Part 1 shows them what their business could be worth, then profiles each competitor found for them.

${sharedContext}

Write ONLY these sections, in this order:

## What your business could be worth

Estimate what ${businessName} could earn, grounded in the competitor pricing and market signals in the research above.

**Year 1**
[A realistic first-year revenue RANGE for a new entrant. Show the math in plain language: typical price per customer, believable customers per week, weeks open. State every assumption you use.]

**Year 2 and beyond**
[How the range grows once reviews, repeat customers, and word of mouth build. Show the changed assumptions: more customers per week, repeat/referral share, any price increases.]

Rules for this section: always give ranges, never one exact figure; label these as estimates built on the stated assumptions; never promise or guarantee income.

## What your money could return

[Only if the customer stated an investment amount above: use that exact amount. Compare it to the Year 1 range you just estimated. Show: (a) what the Year 1 low end and high end each mean against that investment — how much of it comes back in year 1 at each end; (b) simple ROI at each end as a percentage: (Year 1 revenue - investment) / investment; (c) how many months to earn the investment back at the Year 1 pace, at each end. Show the math in plain language, one line per number. If the Year 1 low end is below the investment, say so plainly: at the low end they would not earn it back in year 1. If no investment amount was stated above, write exactly one line: "You didn't share an investment amount, so there's no ROI math in this report — weigh the Year 1 range above against what you plan to put in."]

Rules for this section: always show the math; always give both ends of the range; label everything as estimates built on the stated assumptions; never promise or guarantee income; this is not financial advice.

## Your competitors

For EACH competitor in the research above, output:

## [Competitor name]

**Overview**
[What the company is and does]

**Pricing and offer**
[Their pricing model and flagship offers]

**What customers say**
[Common praise and complaints]

**Traffic and distribution**
[How they reach customers — cover BOTH local presence (physical stores, service area) AND online presence (website, app, delivery, social)]

${formatRules}`;

  // Part 2: the analysis — comparison, gaps, how to beat them, action plan.
  // Split into a second call so a long report never gets cut off.
  const partTwoPrompt = `You are writing part 2 of a competitor research report for ${businessName}. Part 1 (already written) estimated what the business could be worth and profiled each competitor. Part 2 is the analysis: how the competitors stack up, where the openings are, how to beat them, and what to do in the next 30 days. Make it sharp, specific, and impossible to mistake for a Google search summary.

${sharedContext}

Write ONLY these sections, in this order:

## Head-to-head comparison

For each dimension below, give one short, direct line per competitor in this exact format:

**Price point**
- [Competitor name]: [where they sit on price, with specifics]

**Signature offer**
- [Competitor name]: [what they lead with]

**Biggest strength**
- [Competitor name]: [the one thing they do best]

**Biggest weakness**
- [Competitor name]: [their most exploitable gap]

## Positioning gaps

[The gaps NONE of the competitors are covering — unmet customer needs, ignored audiences, weak local or online presence. Explain why each gap is an opening for ${businessName}.]

## How you beat them

[The specific moves that would make ${businessName} better than the competition: an offer none of them have, an audience they ignore, an experience they do badly, a channel they neglect. For each move: what it is, which competitor weakness it exploits, and why customers would switch. This is the section the customer reads twice.]

## Platform money map

For EACH named competitor, write one block:

**[Competitor name] — platforms and money rails**
- Present on: [which of TikTok, Facebook, Instagram, YouTube, Pinterest, Threads they visibly use — from the search results above]
- Using now: [the monetization rails they visibly exploit: platform ad payouts, affiliate links, own product sales, brand deals, subscriptions, fan tips]
- Leaving on the table: [rails they qualify for by visible audience size but aren't using, with the one-line play they'd run]

Use these current 2026 thresholds when judging qualification: TikTok Creator Rewards needs 10K followers + 100K views in 30 days and only pays on videos 1+ minute (RPM ~$0.40–$1.50 per 1K); TikTok Shop affiliate opens at 1K followers (5–25% commission); Facebook Content Monetization needs a Page with 10K followers and 600K watch minutes in 60 days (RPM ~$1–$10 per 1K); Facebook Stars opens at 500 followers ($0.01/star); Instagram Subscriptions needs 10K followers; YouTube Partner Program needs 1K subs + 4K watch hours or 10M Shorts views; Pinterest and Threads pay nothing directly — money there comes from affiliate links, own products, and funnels. If a competitor's audience size is unknown, say so and judge from visible activity only.

## Your 30-day action plan

[A numbered list of concrete moves ${businessName} can execute in the next 30 days — one action per line, each tied to a gap or a "how you beat them" move above. Quick wins first, bigger plays after. Each item: the action, then one line on why it works. Include at least one money-rail move per competitor gap named above (e.g., "Competitor X has TikTok audience but no Shop affiliate play — you run product-pinned videos").]

Rules:
- Every recommendation must trace back to a competitor weakness or a gap named in this report — no generic marketing advice.
${formatRules}`;

  const partOne = await groqChat(partOnePrompt);
  const partTwo = await groqChat(partTwoPrompt);
  return `${partOne}\n\n${partTwo}`;
}

function printRichText(doc, text) {
  // Groq writes **bold** spans. Print the bold segments with the bold
  // font instead of letting the asterisks show in the PDF. Also swap
  // special symbols for plain characters the PDF font renders cleanly.
  const segments = text
    .split("**")
    .map((part, i) => ({
      part: part
        .replace(/×/g, "x")
        .replace(/[–—]/g, "-")
        .replace(/\*/g, ""),
      bold: i % 2 === 1,
    }))
    .filter((seg) => seg.part.length > 0);
  segments.forEach((seg, i) => {
    doc.font(seg.bold ? "Helvetica-Bold" : "Helvetica");
    doc.text(seg.part, { continued: i < segments.length - 1 });
  });
  doc.font("Helvetica");
}

function buildPdf(businessName, reportText) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 56 });
    const chunks = [];
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    doc.fontSize(22).fillColor("#04342C").text("Competitor report");
    doc.fontSize(12).fillColor("#0F6E56").text(`Prepared for ${businessName}`);
    doc.moveDown(1.5);
    doc.strokeColor("#0F6E56").moveTo(56, doc.y).lineTo(540, doc.y).stroke();
    doc.moveDown(1);

    const lines = reportText.split("\n");
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith("## ")) {
        doc.moveDown(0.7);
        doc.fontSize(15).fillColor("#04342C").text(trimmed.replace(/^##\s*/, ""));
        doc.moveDown(0.3);
      } else if (trimmed.startsWith("**") && trimmed.endsWith("**")) {
        doc.fontSize(11.5).fillColor("#0F6E56").text(trimmed.replace(/\*\*/g, ""));
      } else if (trimmed.length > 0) {
        doc.fontSize(10.5).fillColor("#222222");
        printRichText(doc, trimmed);
      } else {
        doc.moveDown(0.4);
      }
    }
    doc.moveDown(1.5);
    doc.fontSize(8).fillColor("#888888").text("Compiled from web research and AI analysis.");
    doc.end();
  });
}

async function sendEmail(toEmail, businessName, pdfBuffer, claimLink) {
  const senderEmail = process.env.BREVO_SENDER_EMAIL || process.env.GMAIL_USER;
  if (!senderEmail) {
    throw new Error(
      "Email sender not configured: set BREVO_SENDER_EMAIL or GMAIL_USER env var to your Brevo-verified sender address."
    );
  }

  const resp = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: {
      "api-key": process.env.BREVO_API_KEY,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      sender: {
        email: senderEmail,
        name: "Review Your Competition",
      },
      to: [{ email: toEmail }],
      subject: `Your competitor report for ${businessName}`,
      textContent: claimLink
        ? `Thanks for your order! Your competitor report is attached as a PDF.\n\nQuestions about your competitors? You get 5 follow-up questions about this report, answered by AI from your report only:\n${claimLink}\n\nThat link is private to your order — it proves you bought the report. It stops working after 30 days.`
        : "Thanks for your order! Your competitor report is attached as a PDF.",
      attachment: [
        {
          content: pdfBuffer.toString("base64"),
          name: "Competitor-Report.pdf",
        },
      ],
    }),
  });

  if (!resp.ok) {
    const errText = await resp.text();
    console.error("Brevo send failed:", resp.status, errText);
    throw new Error("Email send failed via Brevo.");
  }
}

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Listening on port ${PORT}`));
