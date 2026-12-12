// ns-sync: mirror one day of insulin_records (user 'bawang') into Nightscout treatments.
//
// Called by a database trigger after every insert/update/delete of an insulin_records row,
// and manually for backfill. Each call re-derives the whole day and diffs it against the
// Nightscout documents whose identifier starts with `ir-<date>-`, so it is idempotent:
// repeated or out-of-order calls converge to the current database state.
//
// Body: { date: "YYYY-MM-DD", dryRun?: boolean }   (or a Supabase webhook payload with record/old_record)
// Auth: verify_jwt (anon key is enough; see note in handler).
// Env:  NS_TOKEN (Nightscout access token, role with api:treatments:*), optional NS_URL,
//       SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (provided by the platform).

import { createClient } from "npm:@supabase/supabase-js@2";
import { mapDay, sameTreatment, type Treatment } from "./mapping.ts";

const USER_ID = "bawang";
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

async function nsJwt(nsUrl: string, token: string): Promise<string> {
  const r = await fetch(`${nsUrl}/api/v2/authorization/request/${encodeURIComponent(token)}`);
  if (!r.ok) throw new Error(`NS auth failed: HTTP ${r.status}`);
  const j = await r.json();
  if (!j.token) throw new Error("NS auth returned no token");
  return j.token;
}

async function nsFetch(nsUrl: string, jwt: string, path: string, init: RequestInit = {}) {
  for (let attempt = 1; ; attempt++) {
    const r = await fetch(`${nsUrl}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
    });
    if (r.ok || attempt >= 3 || (r.status < 500 && r.status !== 429)) return r;
    await new Promise((res) => setTimeout(res, 500 * attempt));
  }
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  // Auth: platform JWT verification (verify_jwt). Callers use the project anon key. That key is
  // public, but this endpoint only re-derives Nightscout from what is already in the database
  // (which anon can read anyway), so a stray call can't inject or change data.

  let body: any;
  try { body = await req.json(); } catch { return json({ error: "bad json" }, 400); }

  // Accept either { date } or a webhook payload { record, old_record }
  const rec = body.record ?? body.old_record ?? null;
  if (rec && rec.user_id !== USER_ID) return json({ skipped: "not bawang" });
  const date: string = body.date ?? rec?.date;
  if (!date || !DATE_RE.test(date)) return json({ skipped: `not a day row: ${date}` });
  const dryRun = body.dryRun === true;

  const NS_URL = (Deno.env.get("NS_URL") ?? "https://0977771916.t1ns.tw").replace(/\/+$/, "");
  const NS_TOKEN = Deno.env.get("NS_TOKEN") ?? "";
  if (!NS_URL || !NS_TOKEN) return json({ error: "NS not configured" }, 500);

  try {
    // Always read the current row: trigger payloads can arrive out of order.
    const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { data: row, error } = await sb.from("insulin_records")
      .select("data").eq("user_id", USER_ID).eq("date", date).maybeSingle();
    if (error) throw new Error(`db: ${error.message}`);

    const { treatments, skipped } = mapDay(date, row?.data ?? null);
    const jwt = await nsJwt(NS_URL, NS_TOKEN);

    const q = new URLSearchParams({
      "identifier$re": `^ir-${date}-`,
      fields: "identifier,date,eventType,insulin,carbs,glucose,notes",
      limit: "1000",
    });
    const er = await nsFetch(NS_URL, jwt, `/api/v3/treatments?${q}`);
    if (!er.ok) throw new Error(`NS list: HTTP ${er.status}`);
    const existing: Record<string, any>[] = (await er.json()).result ?? [];
    const byId = new Map(existing.map((e) => [e.identifier, e]));
    const wanted = new Set(treatments.map((t) => t.identifier));

    const toPut: Treatment[] = treatments.filter((t) => !byId.has(t.identifier) || !sameTreatment(t, byId.get(t.identifier)!));
    const toDelete: string[] = existing.map((e) => e.identifier).filter((id) => !wanted.has(id));

    if (dryRun) return json({ date, dryRun, treatments, skipped, toPut: toPut.map((t) => t.identifier), toDelete });

    const errors: string[] = [];
    for (const t of toPut) {
      // NS v3 refuses to change eventType on an existing document (HTTP 400), e.g. a correction
      // row first saved with only a BG ("BG Check") and later given a dose ("Correction Bolus").
      // Delete the old document first so the PUT recreates it with the new type.
      const prev = byId.get(t.identifier);
      if (prev && prev.eventType !== t.eventType) {
        const d = await nsFetch(NS_URL, jwt, `/api/v3/treatments/${encodeURIComponent(t.identifier)}?permanent=true`, { method: "DELETE" });
        if (!d.ok && d.status !== 404) { errors.push(`DELETE(type change) ${t.identifier}: HTTP ${d.status}`); continue; }
      }
      const r = await nsFetch(NS_URL, jwt, `/api/v3/treatments/${encodeURIComponent(t.identifier)}`, {
        method: "PUT", body: JSON.stringify(t),
      });
      if (!r.ok) errors.push(`PUT ${t.identifier}: HTTP ${r.status} ${await r.text()}`);
    }
    for (const id of toDelete) {
      const r = await nsFetch(NS_URL, jwt, `/api/v3/treatments/${encodeURIComponent(id)}?permanent=true`, { method: "DELETE" });
      if (!r.ok && r.status !== 404) errors.push(`DELETE ${id}: HTTP ${r.status}`);
    }
    return json({ date, put: toPut.length, deleted: toDelete.length, unchanged: treatments.length - toPut.length, skipped, errors },
      errors.length ? 502 : 200);
  } catch (e) {
    console.error("ns-sync", date, e);
    return json({ date, error: String(e) }, 500);
  }
});
