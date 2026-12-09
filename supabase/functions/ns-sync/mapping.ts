// Mapping from one insulin_records day (user_id = 'bawang') to Nightscout treatments.
// Pure functions only: shared by the edge function and the local test script.

export type Treatment = {
  identifier: string;
  date: number; // epoch ms
  utcOffset: number;
  app: string;
  enteredBy: string;
  eventType: string;
  insulin?: number;
  carbs?: number;
  glucose?: number;
  glucoseType?: string;
  units?: string;
  notes?: string;
};

export type Skipped = { key: string; reason: string };

const APP = "insulinrecorder";
const ENTERED_BY = "胰島素紀錄表";
const TZ = "+08:00";
const MEALS: Record<string, string> = { morning: "早餐", noon: "午餐", evening: "晚餐" };
const SNACK_KEYS: Record<string, string> = {
  "snack-morning-noon": "早午間點心",
  "snack-noon-evening": "午晚間點心",
  "snack-evening-bedtime": "晚睡間點心",
};

function num(v: unknown): number | undefined {
  if (v === null || v === undefined) return undefined;
  const n = parseFloat(String(v).trim());
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : undefined;
}

function str(v: unknown): string {
  return v === null || v === undefined ? "" : String(v).trim();
}

function toMs(date: string, time: string): number | undefined {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time);
  if (!m) return undefined;
  const hh = m[1].padStart(2, "0");
  const ms = Date.parse(`${date}T${hh}:${m[2]}:00${TZ}`);
  return Number.isFinite(ms) ? ms : undefined;
}

// Period notes are app-generated text: "飲食：…\n碳水：58g｜建議劑量：…\n注意：…" (possibly repeated
// after recalculation). Keep the last food line and any free text; take carbs from the last 碳水 line.
function parsePeriodNote(note: string): { carbs?: number; suggested?: number; text: string } {
  const lines = note.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let carbs: number | undefined;
  let suggested: number | undefined;
  let food = "";
  const free: string[] = [];
  for (const l of lines) {
    const c = /碳水：\s*([\d.]+)\s*g/.exec(l);
    if (c) {
      carbs = num(c[1]);
      const s = /建議劑量：\s*([\d.]+)\s*單位/.exec(l);
      suggested = s ? num(s[1]) : undefined;   // tied to the same (last) calculation line
      continue;
    }
    if (l.startsWith("飲食：")) { food = l; continue; }
    if (l.startsWith("注意：")) continue;
    if (!free.includes(l)) free.push(l);
  }
  return { carbs, suggested, text: [food, ...free].filter(Boolean).join("｜") };
}

function fmtU(n: number): string {
  const r = Math.round(n * 10) / 10;
  return (Object.is(r, -0) ? 0 : r).toString();
}

// Structured calculator snapshot saved by the app (v2.85.0+) in period.calc.
// Shows the medical team how the suggested dose was derived.
function calcText(calc: any, actual: number | undefined): string {
  if (!calc || typeof calc !== "object") return "";
  const f = (k: string) => { const n = parseFloat(String(calc[k] ?? "")); return Number.isFinite(n) ? n : undefined; };
  const carbs = f("carbs"), cir = f("cir"), isf = f("isf"), target = f("target"), bg = f("bg");
  const mealDose = f("mealDose"), corrDose = f("corrDose"), iob = f("iob"), sug = f("suggested");
  const parts: string[] = [];
  if (carbs !== undefined && cir) parts.push(`碳水 ${fmtU(carbs)}g ÷ CIR ${fmtU(cir)} = ${fmtU(mealDose ?? carbs / cir)} U`);
  if (bg && target !== undefined && isf) {
    const cd = corrDose ?? (bg - target) / isf;
    parts.push(`血糖 ${fmtU(bg)} − 目標 ${fmtU(target)}，÷ ISF ${fmtU(isf)} = ${cd >= 0 ? "+" : ""}${fmtU(cd)} U`);
  }
  if (iob && iob > 0) parts.push(`IOB −${fmtU(iob)} U`);
  if (sug !== undefined) parts.push(`建議 ${fmtU(sug)} U → 實際 ${actual !== undefined ? fmtU(actual) + " U" : "未記錄"}`);
  return parts.join("｜");
}

function joinNotes(...parts: string[]): string {
  return parts.map((p) => p.trim()).filter(Boolean).join("｜");
}

export function mapDay(date: string, data: Record<string, any> | null): { treatments: Treatment[]; skipped: Skipped[] } {
  const out: Treatment[] = [];
  const skipped: Skipped[] = [];
  if (!data) return { treatments: out, skipped };
  const used = new Map<string, number>();
  const ident = (kind: string, time: string) => {
    const base = `ir-${date}-${kind}-${time.replace(":", "")}`;
    const n = (used.get(base) ?? 0) + 1;
    used.set(base, n);
    return n === 1 ? base : `${base}-${n}`;
  };
  const base = (identifier: string, ms: number, eventType: string): Treatment => ({
    identifier, date: ms, utcOffset: 480, app: APP, enteredBy: ENTERED_BY, eventType,
  });
  const withBg = (t: Treatment, bg: unknown) => {
    const g = num(bg);
    if (g !== undefined) { t.glucose = g; t.glucoseType = "Manual"; t.units = "mg/dl"; }
    return t;
  };

  // Meals: rapid-acting bolus + carbs
  for (const [key, label] of Object.entries(MEALS)) {
    const p = data[key];
    if (!p || typeof p !== "object") continue;
    const time = str(p.time), insulin = num(p.insulin);
    const parsed = parsePeriodNote(str(p.note));
    // Prefer the structured snapshot (v2.85.0+); fall back to what the note text recorded.
    const calcCarbs = p.calc && num(p.calc.carbs);
    const carbs = calcCarbs ?? parsed.carbs;
    const hasAny = insulin !== undefined || num(p.bg) !== undefined || carbs !== undefined;
    if (!hasAny) continue;
    const ms = toMs(date, time);
    if (ms === undefined) { skipped.push({ key: `${label}`, reason: `有${insulin !== undefined ? `劑量 ${insulin}U` : "資料"}但沒有時間` }); continue; }
    const detail = p.calc
      ? calcText(p.calc, insulin)
      : joinNotes(
          carbs !== undefined ? `碳水 ${fmtU(carbs)}g` : "",
          parsed.suggested !== undefined ? `建議 ${fmtU(parsed.suggested)} U → 實際 ${insulin !== undefined ? fmtU(insulin) + " U" : "未記錄"}` : "",
        );
    const notes = joinNotes(label, parsed.text, detail, str(p.site) ? `部位：${str(p.site)}` : "");
    if (insulin !== undefined || carbs !== undefined) {
      const t = base(`ir-${date}-${key}`, ms, "Meal Bolus");
      if (insulin !== undefined) t.insulin = insulin;
      if (carbs !== undefined) t.carbs = carbs;
      t.notes = notes;
      out.push(withBg(t, p.bg));
    } else {
      const t = base(`ir-${date}-${key}`, ms, "BG Check");
      t.notes = joinNotes(label, "量測血糖，未施打");
      out.push(withBg(t, p.bg));
    }
  }

  // Bedtime long-acting basal: recorded as a Note so Nightscout does not count it toward IOB
  {
    const p = data.bedtime;
    if (p && typeof p === "object") {
      const time = str(p.time), insulin = num(p.insulin);
      if (insulin !== undefined || num(p.bg) !== undefined) {
        const ms = toMs(date, time);
        if (ms === undefined) skipped.push({ key: "睡前長效", reason: `有${insulin !== undefined ? `劑量 ${insulin}U` : "資料"}但沒有時間` });
        else {
          const t = base(`ir-${date}-bedtime`, ms, "Note");
          t.notes = joinNotes(
            insulin !== undefined ? `睡前長效 ${insulin} U（長效胰島素，不計入 IOB）` : "睡前量測血糖，未記錄長效劑量",
            str(p.site) ? `部位：${str(p.site)}` : "",
            str(p.note),
          );
          out.push(withBg(t, p.bg));
        }
      }
    }
  }

  // Corrections
  for (const c of Array.isArray(data.corrections) ? data.corrections : []) {
    const time = str(c?.time), dose = num(c?.dose);
    if (dose === undefined && num(c?.bg) === undefined) continue;
    const ms = toMs(date, time);
    if (ms === undefined) { skipped.push({ key: "補打", reason: `${dose ?? "未打"}U 沒有時間` }); continue; }
    if (dose !== undefined) {
      const t = base(ident("corr", time), ms, "Correction Bolus");
      t.insulin = dose;
      t.notes = joinNotes("補打", str(c.site) ? `部位：${str(c.site)}` : "", str(c.target) ? `目標 ${str(c.target)}` : "", str(c.note));
      out.push(withBg(t, c.bg));
    } else {
      const t = base(ident("corr", time), ms, "BG Check");
      t.notes = joinNotes("補打評估：量測後未補打", str(c.note));
      out.push(withBg(t, c.bg));
    }
  }

  // Snacks (may include a bolus)
  for (const [key, label] of Object.entries(SNACK_KEYS)) {
    for (const s of Array.isArray(data[key]) ? data[key] : []) {
      const time = str(s?.time), dose = num(s?.dose), carbs = num(s?.carb);
      if (dose === undefined && carbs === undefined) continue;
      const ms = toMs(date, time);
      if (ms === undefined) { skipped.push({ key: label, reason: "沒有時間" }); continue; }
      const types = [
        ...(Array.isArray(s.types) ? s.types : []),
        str(s.type), str(s.typeCustom),
      ].map(str).filter(Boolean);
      const t = base(ident("snack", time), ms, "Snack Bolus");
      if (dose !== undefined) t.insulin = dose;
      if (carbs !== undefined) t.carbs = carbs;
      t.notes = joinNotes(label, types.join("、"), str(s.note));
      out.push(withBg(t, s.bg));
    }
  }

  // Hypo treatment carbs (補糖): carb per unit × qty
  for (const c of Array.isArray(data.carbs) ? data.carbs : []) {
    const time = str(c?.time);
    const per = parseFloat(str(c?.carb)) || 0;
    const qty = parseFloat(str(c?.qty)) || 1;
    const carbs = num(per * qty);
    if (carbs === undefined) continue;
    const ms = toMs(date, time);
    if (ms === undefined) { skipped.push({ key: "補糖", reason: "沒有時間" }); continue; }
    const t = base(ident("carb", time), ms, "Carb Correction");
    t.carbs = carbs;
    t.notes = joinNotes("補糖", str(c.note));
    out.push(withBg(t, c.bg));
  }

  return { treatments: out, skipped };
}

// Fields compared to decide whether an existing Nightscout document needs rewriting.
export const COMPARE_KEYS = ["date", "eventType", "insulin", "carbs", "glucose", "notes"] as const;
export function sameTreatment(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return COMPARE_KEYS.every((k) => (a[k] ?? null) === (b[k] ?? null));
}
