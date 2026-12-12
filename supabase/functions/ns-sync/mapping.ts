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

// ── Food list formatting (medical team rules, 2026-12-13) ─────────────────────
// 1. Same layout for all three meals.
// 2. List only foods whose carbs were counted (drop 0-quantity items, 「沒吃」 dishes, free remarks).
// 3. State the amount actually eaten — 「白飯 170g」, never 「白飯 100公克 x1.7」.
// The app's 「其他」 field records CARB grams, not food weight → shown as 「名稱（碳水 Xg）」.

function fmtN(n: number): string {
  const r = Math.round(n * 10) / 10;
  return (Object.is(r, -0) ? 0 : r).toString();
}
function fmtU(n: number): string { return fmtN(n); }

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu;
const WORD_NUM: Record<string, number> = { "一": 1, "二": 2, "兩": 2, "三": 3, "半": 0.5, "½": 0.5, "¼": 0.25, "¾": 0.75 };
const toNum = (s: string) => (s in WORD_NUM ? WORD_NUM[s] : parseFloat(s));
const COUNT_UNITS = "片|顆|份|包|盒|塊|罐|個|杯|條|粒|碗";

export function formatFoodItem(raw: string): string | null {
  let s = raw.replace(EMOJI_RE, "").replace(/^飲食：/, "").replace(/\s+/g, " ").trim();
  if (!s) return null;
  if (/（沒吃）$/.test(s)) return null;
  // already in the new carb form: 名稱（碳水 Xg）
  if (/（碳水 [\d.]+g）$/.test(s)) return s;
  let m: RegExpExecArray | null;
  // label with an embedded package weight:  愛麵族烏龍麵 ½塊(127克) x1 / 皮卡丘咖哩【145g裝】 x0.884
  if ((m = /^(.*?)\s*[(（【]\s*([\d.]+)\s*(?:公克|克|g)\s*裝?\s*[)）】]\s*x\s*([\d.]+)$/.exec(s))) {
    const total = parseFloat(m[2]) * parseFloat(m[3]);
    if (!(total > 0)) return null;
    const name = m[1].replace(new RegExp(`\\s*[\\d.½¼¾一二兩半]*\\s*(?:${COUNT_UNITS})$`), "").trim();
    return `${name} ${fmtN(total)}g`;
  }
  // weight or volume with multiplier:  白飯 100公克 x1.7 / 牛奶 100g x2 / 豆漿 100ml x1
  if ((m = /^(.*?)\s*([\d.]+)\s*(公克|克|g|ml|cc|毫升)\s*x\s*([\d.]+)$/.exec(s))) {
    const total = parseFloat(m[2]) * parseFloat(m[4]);
    if (!(total > 0)) return null;
    const unit = /ml|cc|毫升/.test(m[3]) ? "ml" : "g";
    return `${m[1].trim()} ${fmtN(total)}${unit}`;
  }
  // countable items with multiplier:  水餃 1顆 x10 / 全麥吐司 1片 x1 / 義美低糖豆奶 一罐 x1
  if ((m = new RegExp(`^(.*?)\\s*([\\d.]+|[一二兩三半½¼¾])\\s*(${COUNT_UNITS})(?:/[^\\s]+)?\\s*x\\s*([\\d.]+)$`).exec(s))) {
    const total = toNum(m[2]) * parseFloat(m[4]);
    if (!(total > 0)) return null;
    return `${m[1].trim()} ${fmtN(total)}${m[3]}`;
  }
  // multiplier without an amount (a fixed portion):  石二鍋 冷凍烏龍麵一塊(小) x1
  if ((m = /^(.*?)\s*x\s*([\d.]+)$/.exec(s))) {
    const q = parseFloat(m[2]);
    if (!(q > 0)) return null;
    return q === 1 ? m[1].trim() : `${m[1].trim()} ${fmtN(q)}份`;
  }
  // food-database item written by the app (v2.88.0+): 名稱 N公克 → weight
  if ((m = /^(.*?)\s*([\d.]+)\s*公克$/.exec(s))) {
    return parseFloat(m[2]) > 0 ? `${m[1].trim()} ${fmtN(parseFloat(m[2]))}g` : null;
  }
  // legacy 「其他」 entry: 名稱 Xg — X is the CARB amount the user typed, not the weight
  if ((m = /^(.*?)\s*([\d.]+)\s*g$/.exec(s))) {
    const c = parseFloat(m[2]);
    if (!(c > 0)) return null;
    return `${m[1].trim() || "其他"}（碳水 ${fmtN(c)}g）`;
  }
  return s;   // unrecognised free-form entry: keep as written
}

// School lunch block appended by the app (v2.86.0+):
// 校餐（胚芽米飯 140g、三杯雞×1/2、菠菜（沒吃），共 43.4g[，總碳水手動指定]）
function formatSchoolLunch(inner: string): string {
  const manual = /總碳水手動指定/.test(inner);
  const body = inner.replace(/，共\s*[\d.]+g.*$/, "");
  const items: string[] = [];
  for (const raw of body.split("、")) {
    const it = raw.trim();
    if (!it || /（沒吃）$/.test(it)) continue;
    const m = /^(.*?)×(1\/2|2\/3|[\d.]+)$/.exec(it);
    if (m) { items.push(`${m[1]} ${m[2] === "1/2" ? "半" : m[2]}份`); continue; }
    items.push(it);   // staple "X 140g" or a full portion
  }
  if (!items.length) return "";
  return `校餐：${items.join("、")}${manual ? "（碳水為手動指定）" : ""}`;
}

export function formatFoodLine(line: string): string {
  let rest = line.replace(/^(飲食：)+/, "").trim();
  let school = "";
  const sm = /校餐（(.*)）\s*$/.exec(rest);
  if (sm) { school = formatSchoolLunch(sm[1]); rest = rest.slice(0, sm.index).replace(/[、\s]+$/, ""); }
  const items = rest ? rest.split("、").map(formatFoodItem).filter((x): x is string => !!x) : [];
  if (school) items.push(school);
  return items.join("、");
}

// Period notes are app-generated text: "飲食：…\n碳水：58g｜建議劑量：…\n注意：…" (possibly repeated
// after recalculation). Food list comes from the last 飲食 line; carbs/suggested from the last 碳水 line.
// Free remarks are kept only when there is no structured food list (early hand-written entries).
function parsePeriodNote(note: string): { carbs?: number; suggested?: number; foods: string } {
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
    if (/^[\d.]+$/.test(l)) continue;           // stray number
    if (/^計算機/.test(l)) continue;             // remark about the calculator, not food
    if (!free.includes(l)) free.push(l);
  }
  const foods = food ? formatFoodLine(food) : free.join("，");
  return { carbs, suggested, foods };
}

// Unified meal note (all three meals):
// 午餐｜胚芽米飯 140g、牛奶 200ml｜碳水 52g｜CIR 10・ISF 150・目標 110・IOB 0.5 U｜建議 5.6 U → 實際 6 U｜部位：手臂
function mealNote(label: string, foods: string, carbs: number | undefined, calc: any,
                  suggested: number | undefined, insulin: number | undefined, site: string): string {
  const f = (k: string) => { const n = parseFloat(String(calc?.[k] ?? "")); return Number.isFinite(n) ? n : undefined; };
  const params: string[] = [];
  if (calc && typeof calc === "object") {
    if (f("cir")) params.push(`CIR ${fmtN(f("cir")!)}`);
    if (f("isf")) params.push(`ISF ${fmtN(f("isf")!)}`);
    if (f("target") !== undefined) params.push(`目標 ${fmtN(f("target")!)}`);
    if ((f("iob") ?? 0) > 0) params.push(`IOB ${fmtN(f("iob")!)} U`);
  }
  const sug = (calc && f("suggested") !== undefined) ? f("suggested") : suggested;
  const dose = insulin !== undefined
    ? (sug !== undefined ? `建議 ${fmtU(sug)} U → 實際 ${fmtU(insulin)} U` : `實際 ${fmtU(insulin)} U`)
    : (sug !== undefined ? `建議 ${fmtU(sug)} U（未記錄實際劑量）` : "");
  return joinNotes(
    label,
    foods,
    carbs !== undefined ? `碳水 ${fmtN(carbs)}g` : "",
    params.join("・"),
    dose,
    site ? `部位：${site}` : "",
  );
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
    const notes = mealNote(label, parsed.foods, carbs, p.calc, parsed.suggested, insulin, str(p.site));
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
