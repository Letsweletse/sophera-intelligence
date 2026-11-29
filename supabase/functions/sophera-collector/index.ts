// SOPHERA collector v0.1
// Fetches vendor-owned pricing pages, honours robots.txt, extracts facts only
// (prices, plan names, capability tags, integrations), detects page changes,
// and upserts records into sophera.dataset_records. Page text is never stored.
import postgres from "npm:postgres@3.4.5";

const UA = "SopheraResearchBot/0.1 (+https://sophera-intelligence.vercel.app)";
const FETCH_TIMEOUT_MS = 12000;
const CONCURRENCY = 6;

type Candidate = {
  id: string; slug: string; company: string; product: string;
  domain: string; pricing_url: string | null; category: string;
};

const CAPABILITIES: Record<string, RegExp> = {
  coding: /\b(code|coding|developer|pull requests?|repositor(y|ies)|IDE)\b/i,
  customer_support: /\b(customer (support|service)|tickets?|helpdesk|help desk|resolutions?)\b/i,
  sales: /\b(sales|prospect(s|ing)?|leads?|outbound|SDR|pipeline)\b/i,
  voice: /\b(voice|phone calls?|calls?|telephony)\b/i,
  research: /\b(research|citations?|deep search|insights?)\b/i,
  data_analysis: /\b(data analysis|analytics|SQL|dashboards?|spreadsheets?)\b/i,
  workflow_automation: /\b(workflows?|automat(e|ion)|integrations?)\b/i,
  recruiting: /\b(recruit(ing|ers?)|candidates?|hiring|interviews?)\b/i,
  marketing: /\b(marketing|campaigns?|content|SEO|ads?)\b/i,
  legal: /\b(legal|contracts?|lawyers?|law firms?)\b/i,
  finance: /\b(accounting|finance|invoices?|bookkeeping|close)\b/i,
  healthcare: /\b(clinical|clinicians?|patients?|healthcare|medical)\b/i,
  security: /\b(security|SOC|threats?|alerts?|pentest(ing)?)\b/i,
  browser_use: /\b(browser|web automation|computer use)\b/i,
  meetings: /\b(meetings?|notes?|transcri(be|ption))\b/i,
};
const INTEGRATIONS = ["Slack","Salesforce","HubSpot","Zendesk","Gmail","Google Drive","Microsoft Teams","Outlook","Notion","Jira","GitHub","GitLab","Shopify","Zapier","Intercom","WhatsApp","Linear","Confluence","SharePoint","Snowflake","Stripe","Twilio","Epic"];
const PLAN_WORDS = ["Free","Hobby","Starter","Basic","Plus","Pro","Premium","Team","Teams","Business","Growth","Scale","Max","Ultra","Enterprise"];

function withTimeout(ms: number) {
  const c = new AbortController(); const t = setTimeout(() => c.abort(), ms);
  return { signal: c.signal, done: () => clearTimeout(t) };
}

async function get(url: string) {
  const t = withTimeout(FETCH_TIMEOUT_MS);
  try {
    const r = await fetch(url, { signal: t.signal, redirect: "follow", headers: { "user-agent": UA, "accept": "text/html,application/xhtml+xml" } });
    const body = r.ok ? await r.text() : "";
    return { status: r.status, url: r.url || url, body, ctype: r.headers.get("content-type") ?? "" };
  } finally { t.done(); }
}

// Minimal robots.txt check for our UA and '*'.
async function robotsAllows(origin: string, path: string): Promise<boolean> {
  try {
    const r = await get(origin + "/robots.txt");
    if (r.status >= 400 || !r.body) return true;
    const groups: { agents: string[]; rules: { allow: boolean; p: string }[] }[] = [];
    let cur: typeof groups[number] | null = null; let lastWasAgent = false;
    for (const raw of r.body.split(/\r?\n/)) {
      const line = raw.replace(/#.*/, "").trim(); if (!line) continue;
      const i = line.indexOf(":"); if (i < 0) continue;
      const k = line.slice(0, i).trim().toLowerCase(); const v = line.slice(i + 1).trim();
      if (k === "user-agent") {
        if (!cur || !lastWasAgent) { cur = { agents: [], rules: [] }; groups.push(cur); }
        cur.agents.push(v.toLowerCase()); lastWasAgent = true;
      } else if ((k === "allow" || k === "disallow") && cur) {
        if (v) cur.rules.push({ allow: k === "allow", p: v }); lastWasAgent = false;
      } else lastWasAgent = false;
    }
    const mine = groups.filter(g => g.agents.some(a => a.includes("sopheraresearchbot")));
    const use = mine.length ? mine : groups.filter(g => g.agents.includes("*"));
    let best: { allow: boolean; len: number } | null = null;
    for (const g of use) for (const rule of g.rules) {
      const pat = rule.p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\\\$$/, "$");
      if (new RegExp("^" + pat).test(path) && (!best || rule.p.length > best.len)) best = { allow: rule.allow, len: rule.p.length };
    }
    return best ? best.allow : true;
  } catch { return true; }
}

function visibleText(html: string) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&#36;|&dollar;/g, "$").replace(/&euro;/g, "€").replace(/&pound;/g, "£")
    .replace(/\s+/g, " ").trim();
}

async function sha256(s: string) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(d)).map(b => b.toString(16).padStart(2, "0")).join("");
}

function extract(text: string) {
  const prices: { amount: number; currency: string; unit: string | null }[] = [];
  const seen = new Set<string>();
  const re = /(US\$|\$|€|£)\s?(\d{1,5}(?:,\d{3})?(?:\.\d{1,2})?)(?:\s*(?:\/|per|a)\s*(month|mo|user|seat|year|yr|annum|resolution|conversation|credit|minute|min|call|hour|outcome|agent|action))?/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) && prices.length < 15) {
    const amount = Number(m[2].replace(/,/g, "")); if (!isFinite(amount) || amount > 100000) continue;
    const currency = m[1] === "€" ? "EUR" : m[1] === "£" ? "GBP" : "USD";
    const unit = m[3] ? m[3].toLowerCase().replace(/^mo$/, "month").replace(/^yr$|^annum$/, "year").replace(/^min$/, "minute") : null;
    const k = `${currency}${amount}${unit}`; if (seen.has(k)) continue; seen.add(k);
    prices.push({ amount, currency, unit });
  }
  const plans = PLAN_WORDS.filter(w => new RegExp(`\\b${w}\\b`).test(text));
  const capability = Object.entries(CAPABILITIES)
    .map(([k, r]) => [k, (text.match(new RegExp(r.source, "gi")) ?? []).length] as const)
    .filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k]) => k);
  const integrations = INTEGRATIONS.filter(n => new RegExp(`\\b${n}\\b`).test(text));
  return {
    observed_prices: prices,
    plan_names: plans,
    free_tier: /\bfree (plan|tier|forever|to start)\b|\bstart(s)? for free\b|\$0\b/i.test(text),
    contact_sales: /contact sales|talk to sales|book a demo|request a demo|get a demo|custom pricing/i.test(text),
    capability,
    integrations,
    agent_signal: /\bagents?\b|agentic|autonomous|AI (assistant|teammate|employee|worker|SDR)/i.test(text),
  };
}

async function processOne(sql: postgres.Sql, c: Candidate, versionId: string, sourceId: string) {
  const host = c.domain.replace(/^www\./, "");
  const targets = c.pricing_url ? [c.pricing_url] : [`https://${host}/pricing`, `https://www.${host}/pricing`, `https://${host}/plans`, `https://${host}/`];
  let page: Awaited<ReturnType<typeof get>> | null = null; let blocked = false; let lastErr = "";
  for (const u of targets) {
    const url = new URL(u);
    if (!(await robotsAllows(url.origin, url.pathname))) { blocked = true; lastErr = `robots.txt disallows ${url.pathname}`; continue; }
    try {
      const r = await get(u);
      const finalHost = new URL(r.url).hostname.replace(/^www\./, "");
      if (r.status === 200 && r.ctype.includes("html") && (finalHost === host || finalHost.endsWith("." + host))) { page = r; break; }
      lastErr = `HTTP ${r.status} at ${r.url}${finalHost !== host ? " (left vendor domain)" : ""}`;
    } catch (e) { lastErr = String((e as Error).message ?? e).slice(0, 200); }
  }
  if (!page) {
    await sql`update sophera.agent_candidates set status=${blocked && !lastErr.startsWith("HTTP") ? "blocked" : "failed"}, last_error=${lastErr} where id=${c.id}`;
    return { ok: false as const };
  }
  const text = visibleText(page.body);
  const facts = extract(text);
  const hash = await sha256(text);
  const [prev] = await sql`select content_sha256 from sophera.page_snapshots where candidate_id=${c.id} order by fetched_at desc limit 1`;
  const changed = !!prev && prev.content_sha256 !== hash;
  const pageType = /pric|plan/i.test(new URL(page.url).pathname) ? "pricing" : "homepage";
  const autoCheck = facts.agent_signal && (facts.observed_prices.length > 0 || facts.contact_sales) && pageType === "pricing" ? "passed" : "weak";

  const record = {
    company: c.company, product: c.product, website: `https://${host}`, category: c.category,
    capability: facts.capability, integrations: facts.integrations,
    pricing: {
      published: facts.observed_prices.length > 0, free_tier: facts.free_tier, contact_sales: facts.contact_sales,
      plan_names: facts.plan_names, observed_prices: facts.observed_prices,
    },
    last_checked: new Date().toISOString().slice(0, 10),
  };
  const provenance = { source_url: page.url, page_type: pageType, http_status: page.status, content_sha256: hash, auto_check: autoCheck, method: "automated fetch v0.1", robots: "allowed", fetched_at: new Date().toISOString() };

  const [rec] = await sql`
    insert into sophera.dataset_records (dataset_version_id, source_id, external_key, record_data, observed_at, verification_status, provenance)
    values (${versionId}, ${sourceId}, ${c.slug}, ${sql.json(record)}, now(), 'unverified', ${sql.json(provenance)})
    on conflict (dataset_version_id, external_key) do update set
      record_data = excluded.record_data, observed_at = now(), provenance = excluded.provenance,
      verification_status = case when sophera.dataset_records.provenance->>'content_sha256' is distinct from ${hash} then 'unverified' else sophera.dataset_records.verification_status end
    returning id, (xmax = 0) as inserted`;
  await sql`insert into sophera.page_snapshots (candidate_id, url, http_status, content_sha256, changed, extracted) values (${c.id}, ${page.url}, ${page.status}, ${hash}, ${changed}, ${sql.json({ ...facts, page_type: pageType, auto_check: autoCheck })})`;
  await sql`update sophera.agent_candidates set status='collected', last_error=null, record_id=${rec.id} where id=${c.id}`;
  return { ok: true as const, inserted: rec.inserted as boolean, changed };
}

Deno.serve(async (req) => {
  const dbUrl = Deno.env.get("SUPABASE_DB_URL");
  if (!dbUrl) return new Response("missing db url", { status: 500 });
  const sql = postgres(dbUrl, { prepare: false, max: 4 });
  try {
    const token = req.headers.get("x-collector-token") ?? "";
    const [ok] = await sql`select exists(select 1 from vault.decrypted_secrets where name='sophera_collector_token' and decrypted_secret=${token} and ${token} <> '') as ok`;
    if (!ok.ok) return new Response("forbidden", { status: 403 });

    const batch = Math.min(Math.max(Number(new URL(req.url).searchParams.get("batch") ?? 12), 1), 30);
    const [ctx] = await sql`
      select d.id as dataset_id, v.id as version_id,
        (select id from sophera.data_sources where name='Vendor websites (automated collector)' limit 1) as source_id
      from sophera.datasets d join sophera.dataset_versions v on v.dataset_id=d.id
      where d.slug='global-ai-agent-intelligence-database' and v.status='working'
      order by v.created_at desc limit 1`;
    if (!ctx) return new Response("no working dataset version", { status: 500 });
    const [run] = await sql`insert into sophera.ingestion_runs (dataset_id, source_id, status, started_at) values (${ctx.dataset_id}, ${ctx.source_id}, 'running', now()) returning id`;

    const cands = await sql<Candidate[]>`
      update sophera.agent_candidates set status='fetching', attempts=attempts+1, last_attempt_at=now()
      where id in (
        select id from sophera.agent_candidates
        where status='queued'
           or (status='collected' and last_attempt_at < now() - interval '7 days')
           or (status='failed' and attempts < 3 and last_attempt_at < now() - interval '6 hours')
           or (status='fetching' and last_attempt_at < now() - interval '15 minutes')
        order by (status='queued') desc, last_attempt_at nulls first
        limit ${batch} for update skip locked)
      returning id, slug, company, product, domain, pricing_url, category`;

    let added = 0, updated = 0, failed = 0, changed = 0; const errors: string[] = [];
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, cands.length) }, async () => {
      while (i < cands.length) {
        const c = cands[i++];
        try {
          const r = await processOne(sql, c, ctx.version_id, ctx.source_id);
          if (!r.ok) failed++; else { r.inserted ? added++ : updated++; if (r.changed) changed++; }
        } catch (e) {
          failed++; errors.push(`${c.slug}: ${String((e as Error).message ?? e).slice(0, 120)}`);
          await sql`update sophera.agent_candidates set status='failed', last_error=${String((e as Error).message ?? e).slice(0, 300)} where id=${c.id}`;
        }
      }
    }));

    await sql`update sophera.dataset_versions set record_count=(select count(*) from sophera.dataset_records where dataset_version_id=${ctx.version_id}) where id=${ctx.version_id}`;
    const status = cands.length === 0 ? "succeeded" : failed === 0 ? "succeeded" : (added + updated) > 0 ? "partial" : "failed";
    await sql`update sophera.ingestion_runs set status=${status}, records_seen=${cands.length}, records_added=${added}, records_updated=${updated}, finished_at=now(),
      error_summary=${`${failed} failed, ${changed} pages changed since last check` + (errors.length ? `; ${errors.slice(0, 5).join("; ")}` : "")} where id=${run.id}`;
    return Response.json({ run: run.id, seen: cands.length, added, updated, failed, changed });
  } catch (e) {
    return new Response(`error: ${(e as Error).message}`, { status: 500 });
  } finally {
    await sql.end({ timeout: 5 });
  }
});
