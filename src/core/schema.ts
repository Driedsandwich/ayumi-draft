import { careSignals, withoutSchoolAttendance } from "./care";
import {
  empty,
  fields,
  type Evidence,
  type Period,
  type Extraction,
  type Operation,
  type Patch,
} from "./types";
const obj = (v: unknown): Record<string, unknown> => {
  if (!v || typeof v !== "object" || Array.isArray(v))
    throw Error("JSON の形が合いません。");
  return v as Record<string, unknown>;
};
export function parseEvidence(
  v: unknown,
  field: string,
  source: string,
): Evidence {
  const f = obj(v);
  if (
    !(f.value === null || typeof f.value === "string") ||
    typeof f.quote !== "string" ||
    f.quote.length > 12000
  )
    throw Error("項目の形が合いません。");
  if (f.value === null) {
    if (f.quote !== "") throw Error("空欄の引用が不正です。");
    return { value: null, quote: "" };
  }
  if (
    !f.value.trim() ||
    (f.value.length > 4000 &&
      !(["daily", "work", "treatment"].includes(field) && f.value === f.quote)) ||
    !f.quote ||
    !source.includes(f.quote)
  )
    throw Error("原文に引用が見つかりません。");
  if (field === "care") {
    if (!["yes", "no", "unknown"].includes(f.value))
      throw Error("受診の形が合いません。");
    if (f.value !== "unknown") {
      const { yes, no, unclear } = careSignals(f.quote);
      if (
        unclear ||
        yes === no ||
        (f.value === "yes" &&
          /通って/.test(f.quote) &&
          withoutSchoolAttendance(f.quote) === f.quote &&
          !withoutSchoolAttendance(source).includes(f.quote))
      )
        return { value: "unknown", quote: f.quote };
      if ((f.value === "yes") !== yes)
        throw Error("受診の引用に矛盾があります。");
    }
  } else if (!f.quote.includes(f.value)) throw Error("値が引用にありません。");
  return { value: f.value, quote: f.quote };
}

function* quoteOffsets(source: string, quote: string) {
  for (
    let at = source.indexOf(quote);
    at !== -1;
    at = source.indexOf(quote, at + 1)
  )
    yield at;
}

function checkDateQuote(
  evidence: Evidence,
  field: string,
  source: string,
  excerpt = source,
  start = 0,
) {
  const { value, quote } = evidence;
  if (!value || (field !== "start" && field !== "end")) return;
  for (const offset of quoteOffsets(excerpt, quote)) {
    for (const index of quoteOffsets(quote, value)) {
      const at = start + offset + index;
      const after = at + value.length;
      if (/^\d/.test(value) && /\d/.test(source.charAt(at - 1))) continue;
      if (/\d$/.test(value) && /\d/.test(source.charAt(after))) continue;
      if (value.endsWith("年") && source.charAt(after) === "度") continue;
      if (/\d$/.test(value) && source.startsWith("年度", after)) continue;
      return;
    }
  }
  throw Error("日付や年度の表記が途中で切れています。");
}

// 文や行の先頭にある時期の目印を、期間の引用とは別に拾う。
const periodDate =
  /(?:(?:昭和|平成|令和)(?:元|\d{1,2})|\d{4})年(?:\d{1,2}月)?(?:\d{1,2}日)?|\d{4}[-/]\d{1,2}(?:[-/]\d{1,2})?|翌年/;
const periodStart = new RegExp(
  String.raw`(?:^|(?<=[。！？!?；;\n]))[^\S\n]*(?:[・●-][^\S\n]*)?(?:(?:${periodDate.source})(?=から|以降|は|も|[〜～~、,:：])|高[123１２３]の)`,
  "g",
);

export function parseExtraction(v: unknown, source: string): Extraction {
  const data = obj(v);
  if (!Array.isArray(data.events) || data.events.length > 60)
    throw Error("期間の形が合いません。");
  const seen = new Set<string>();
  const events = data.events.map((item, i) => {
    const x = obj(item);
    if (
      typeof x.sourceQuote !== "string" ||
      !x.sourceQuote.trim() ||
      !source.includes(x.sourceQuote) ||
      seen.has(x.sourceQuote)
    )
      throw Error("期間の根拠がありません。");
    seen.add(x.sourceQuote);
    const p = { id: `e${i + 1}`, sourceQuote: x.sourceQuote } as Period;
    for (const key of fields)
      p[key] = parseEvidence(x[key], key, x.sourceQuote);
    return p;
  });
  if (!events.length && source.trim())
    throw Error("期間が読み取れませんでした。");

  const boundaries = [...source.matchAll(periodStart)].map((m) => m.index);
  const counts = new Int32Array(source.length + 1);
  const positions = events.map((p) => {
    const starts = [...quoteOffsets(source, p.sourceQuote)];
    for (const start of starts) {
      counts[start]++;
      counts[start + p.sourceQuote.length]--;
    }
    return starts.length === 1 ? starts[0] : undefined;
  });
  const shared = new Uint32Array(source.length + 1);
  let count = 0;
  for (let i = 0; i < source.length; i++) {
    count += counts[i];
    shared[i + 1] = shared[i] + Number(count > 1);
  }
  const assigned = new Uint8Array(source.length);
  for (const [i, p] of events.entries()) {
    const start = positions[i];
    const end = (start ?? 0) + p.sourceQuote.length;
    const anchored =
      start !== undefined &&
      !boundaries.some(
        (at) => start < at && at < end && source.slice(start, at).trim(),
      ) &&
      !positions.some(
        (other, j) =>
          i !== j &&
          other !== undefined &&
          start <= other &&
          other + events[j].sourceQuote.length <= end,
      );
    if (!anchored || shared[end] !== shared[start]) p.sourceUncertain = true;
    if (anchored)
      for (let at = start; at < end; at++)
        if (shared[at] === shared[at + 1]) assigned[at] = 1;
    for (const key of fields) {
      const { quote } = p[key];
      if (
        quote &&
        (!anchored ||
          [...quoteOffsets(p.sourceQuote, quote)].some(
            (offset) =>
              shared[start + offset] !== shared[start + offset + quote.length],
          ))
      )
        p[key] = empty();
      else if (anchored)
        checkDateQuote(p[key], key, source, p.sourceQuote, start);
    }
  }
  const unassigned: string[] = [];
  let from = 0;
  for (let i = 0; i <= source.length; i++) {
    if (!assigned[i] && i < source.length) continue;
    const fragment = source.slice(from, i);
    // 引用の間に残った空白と句読点だけの切れ端は、確かめる物が無いので出さない。
    if (/[^\s\p{P}]/u.test(fragment)) unassigned.push(fragment);
    from = i + 1;
  }
  return { events, unassigned };
}
export function parsePatches(
  v: unknown,
  op: Extract<Operation, { kind: "answers" }>,
): Patch[] {
  const data = obj(v);
  if (!Array.isArray(data.patches) || data.patches.length !== op.answers.length)
    throw Error("回答の形が合いません。");
  const seen = new Set<string>();
  return data.patches.map((item) => {
    const x = obj(item);
    const a = op.answers.find(
      (a) => a.eventId === x.eventId && a.field === x.field,
    );
    if (!a || seen.has(a.eventId + ":" + a.field))
      throw Error("回答の対象が合いません。");
    seen.add(a.eventId + ":" + a.field);
    const evidence = parseEvidence(x.evidence, a.field, a.text);
    checkDateQuote(evidence, a.field, a.text);
    return {
      eventId: a.eventId,
      field: a.field,
      evidence,
    };
  });
}
export function parseOutput(v: unknown, op: Operation) {
  return op.kind === "extract"
    ? parseExtraction(v, op.text)
    : parsePatches(v, op);
}
export function parseOperation(v: unknown): Operation {
  const x = obj(v);
  if (
    x.kind === "extract" &&
    typeof x.text === "string" &&
    x.text.trim() &&
    x.text.length <= 12000
  )
    return { kind: "extract", text: x.text };
  if (
    x.kind === "answers" &&
    Array.isArray(x.answers) &&
    x.answers.length > 0 &&
    x.answers.length <= 5
  ) {
    const seen = new Set<string>();
    const answers = x.answers.map((item) => {
      const a = obj(item);
      if (
        typeof a.eventId !== "string" ||
        !/^e\d+$/.test(a.eventId) ||
        !fields.includes(a.field as never) ||
        typeof a.text !== "string" ||
        !a.text.trim() ||
        a.text.length > 2000 ||
        seen.has(a.eventId + ":" + a.field)
      )
        throw Error("回答を確認してください。");
      seen.add(a.eventId + ":" + a.field);
      return {
        eventId: a.eventId,
        field: a.field as (typeof fields)[number],
        text: a.text,
      };
    });
    return { kind: "answers", answers };
  }
  throw Error("入力を確認してください。経過は12,000文字までです。");
}
