import { careSignals } from "./care";
import {
  empty,
  evidence,
  type Operation,
  type Period,
  type Field,
} from "./types";
export const datePattern =
  /(?:昭和|平成|令和)(?:元|\d{1,2})年(?!度)(?:\d{1,2}月)?(?:\d{1,2}日)?|\d{4}年(?!度)(?:\d{1,2}月)?(?:\d{1,2}日)?|\d{4}[-/]\d{1,2}(?:[-/]\d{1,2})?|現在|今日/g;
function dateRange(text: string) {
  const [first, second] = text.matchAll(datePattern);
  if (!first) return {};
  const after = first.index + first[0].length;
  if (/^\s*まで/.test(text.slice(after))) return { end: first[0] };
  if (second && /から|〜|～|~/.test(text.slice(after, second.index)))
    return { start: first[0], end: second[0] };
  return { single: first[0] };
}
function care(s: string) {
  const { yes, no, unclear } = careSignals(s);
  return {
    value: unclear || yes === no ? "unknown" : yes ? "yes" : "no",
    quote: s,
  };
}
export const clearsField = (text: string) =>
  /^(?:分からない|わからない|不明|覚えていない|空欄にする)$/.test(
    text.trim(),
  );
export function mockField(text: string, field: Field) {
  const s = text.trim();
  if (clearsField(s)) return empty();
  if (field === "care") return care(s);
  if (field === "start" || field === "end") {
    const dates = dateRange(s);
    const value = dates[field] ?? dates.single;
    return value ? evidence(value) : empty();
  }
  return evidence(s);
}
export function mockExtract(text: string) {
  // No case IDs, expected answers or sample tables: deterministic extraction over unseen text.
  const paragraphs = text
    .split(/\n+/)
    .map((s) => s.trim().replace(/^[・●\-]\s*/, ""))
    .filter(Boolean);
  const segments = paragraphs.flatMap((p) =>
    p
      .split(
        /(?<=[。])(?=\s*(?:(?:昭和|平成|令和)|\d{4}[年/\-]|高[123１２３]))/,
      )
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const unique = [...new Set(segments)];
  if (unique.length > 60)
    throw Error("期間が多すぎます。60件以内に分けて整理してください。");
  return {
    events: unique.map((s, i) => {
      const dates = dateRange(s);
      const from = dates.start ?? dates.single;
      const current = from === "現在" || from === "今日";
      const to = dates.end ?? (current ? dates.single : undefined);
      const start = from && !current ? evidence(from) : empty();
      const end = to ? evidence(to) : empty();
      const clauses = [...s.matchAll(/[^。；;、]+/g)];
      const find = (re: RegExp) => {
        const matches = clauses.filter((c) => re.test(c[0]));
        const first = matches[0],
          last = matches.at(-1);
        return first && last
          ? evidence(s.slice(first.index!, last.index! + last[0].length).trim())
          : empty();
      };
      // 医療機関名の候補は、連続する文字列の先頭から一度だけ調べる。
      const h = s.match(
        /(?<![A-Za-zＡ-Ｚａ-ｚ一-龠ぁ-んァ-ヶ〇ー])[A-Za-zＡ-Ｚａ-ｚ一-龠ぁ-んァ-ヶ〇ー]+(?:クリニック|病院|医院|診療所)/,
      );
      const period: Period = {
        id: `e${i + 1}`,
        sourceQuote: s,
        start,
        end,
        care: care(s),
        hospital: h && h[0].length <= 200 ? evidence(h[0]) : empty(),
        daily: find(
          /起き|眠|食事|家事|入浴|外出|買い物|生活|着替|学校|掃除|歩|痛|疲|不安|家族|介助|朝/,
        ),
        work: find(
          /就職|退職|離職|仕事|就労|勤務|欠勤|休職|働|出勤|無職|職場|学校/,
        ),
        treatment: find(
          /受診|通院|入院|治療|服薬|薬|医師|転院|予約|受診中止|通院中断/,
        ),
      };
      return period;
    }),
  };
}
export const mockProvider = {
  name: "mock",
  async complete(op: Operation) {
    return op.kind === "extract"
      ? mockExtract(op.text)
      : {
          patches: op.answers.map((a) => ({
            eventId: a.eventId,
            field: a.field,
            evidence: mockField(a.text, a.field),
          })),
        };
  },
};
