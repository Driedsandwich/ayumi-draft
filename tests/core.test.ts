import { describe, it, expect } from "vitest";
import { parseDate, isOverFiveYears, splitSuggestion } from "../src/core/dates";
import { mockExtract, mockProvider } from "../src/core/mock";
import {
  parseEvidence,
  parseExtraction,
  parsePatches,
  parseOperation,
} from "../src/core/schema";
import { analyze, applyPatches, questionPage } from "../src/core/rules";
import { runOperation } from "../src/core/pipeline";
import {
  empty,
  evidence,
  type Context,
  type Period,
  type Provider,
} from "../src/core/types";
const ctx: Context = {
  firstVisit: "",
  onset: "",
  currentHospital: "",
  illness: "",
  today: "2026-11-06",
};
const period = (start = "2020-01-01", end = "現在", id = "e1"): Period => ({
  id,
  sourceQuote: "元の文",
  start: evidence(start),
  end: evidence(end),
  care: { value: "yes", quote: "受診した" },
  hospital: evidence("A病院"),
  daily: evidence("家事が難しい"),
  work: evidence("休職"),
  treatment: evidence("月1回受診した"),
});
const codes = (events: Period[], context = ctx) =>
  analyze(events, context).issues.map((q) => q.code);
describe("日付と区切り", () => {
  it.each([
    "2021年2月30日",
    "2020-13-01",
    "2020-00-01",
    "2020-01-00",
    "高2の秋",
    "翌年5月",
    "令和元年4月1日",
  ])("補わず拒否 %s", (s) => expect(parseDate(s)).toBeNull());
  it("うるう日と和暦", () => {
    expect(parseDate("2020年2月29日")?.iso).toBe("2020-02-29");
    expect(parseDate("平成31年4月30日")?.iso).toBe("2019-04-30");
  });
  it("年月の精度を残す", () => {
    expect(parseDate("2020年5月")?.precision).toBe("month");
    expect(parseDate("2020年")?.precision).toBe("year");
  });
  it("現在だけを基準日に置く", () =>
    expect(parseDate("現在", "2026-11-06")?.iso).toBe("2026-11-06"));
  it("5年ちょうどは長期扱いしない", () =>
    expect(
      isOverFiveYears(parseDate("2020-01-01")!, parseDate("2025-01-01")!),
    ).toBe(false));
  it("5年を超えると候補を出す", () => {
    const r = splitSuggestion("2010-01-01", "2020-12-31", "2026-11-06");
    expect(r).toEqual([
      "2010-01-01 〜 2012-12-31",
      "2013-01-01 〜 2015-12-31",
      "2016-01-01 〜 2020-12-31",
    ]);
  });
  it("年月だけなら具体的な日を提案しない", () =>
    expect(splitSuggestion("2010年", "2020年", ctx.today)[0]).toContain(
      "年月日が分かってから",
    ));
});
describe("様式と整合の検査", () => {
  it("空白", () =>
    expect(
      codes([
        period("2020-01-01", "2020-03-01"),
        period("2020-04-01", "現在", "e2"),
      ]),
    ).toContain("gap"));
  it("連続なら空白なし", () =>
    expect(
      codes([
        period("2020-01-01", "2020-03-31"),
        period("2020-04-01", "現在", "e2"),
      ]),
    ).not.toContain("gap"));
  it("重なり", () =>
    expect(
      codes([
        period("2020-01-01", "2021-03-31"),
        period("2020-04-01", "現在", "e2"),
      ]),
    ).toContain("overlap"));
  it("内包する期間でも偽の空白を作らない", () => {
    const c = codes([
      period("2010-01-01", "2026-11-06"),
      period("2012-01-01", "2013-01-01", "e2"),
      period("2018-01-01", "2019-01-01", "e3"),
    ]);
    expect(c).not.toContain("gap");
    expect(c.filter((x) => x === "overlap")).toHaveLength(2);
  });
  it("月の境界が不明なら重なりを断定しない", () =>
    expect(
      codes([
        period("2020年1月", "2020年3月"),
        period("2020年3月", "現在", "e2"),
      ]),
    ).toContain("possible-overlap"));
  it("逆転", () =>
    expect(codes([period("2022-01-01", "2020-01-01")])).toContain("reverse"));
  it("未来日", () =>
    expect(codes([period("2027-01-01", "2028-01-01")])).toContain("future"));
  it("初診日より前の受診を確認する", () =>
    expect(
      codes([period("2018-01-01", "現在")], {
        ...ctx,
        firstVisit: "2020-01-01",
      }),
    ).toContain("before-first"));
  it("初診日を自動で決めない", () =>
    expect(
      analyze([period()], ctx).issues.find((q) => q.code === "first-unknown")
        ?.message,
    ).toContain("確定しません"));
  it("発病と初診の前後", () =>
    expect(
      codes([period()], {
        ...ctx,
        firstVisit: "2020-01-01",
        onset: "2021-01-01",
      }),
    ).toContain("onset-after-first"));
  it("先頭と末尾の不足", () => {
    const c = codes([period("2020-01-01", "2021-01-01")], {
      ...ctx,
      onset: "2019-01-01",
    });
    expect(c).toContain("leading-gap");
    expect(c).toContain("trailing-gap");
  });
  it("受診先がない", () =>
    expect(codes([{ ...period(), hospital: empty() }])).toContain(
      "hospital-missing",
    ));
  it("未受診なのに受診先がある", () =>
    expect(
      codes([{ ...period(), care: { value: "no", quote: "受診していない" } }]),
    ).toContain("care-conflict"));
  it("現在の医療機関を照合", () =>
    expect(codes([period()], { ...ctx, currentHospital: "B病院" })).toContain(
      "current-hospital",
    ));
  it("日付がない期間を落とさない", () =>
    expect(analyze([{ ...period(), start: empty() }], ctx).events).toHaveLength(
      1,
    ));
  it("聞き返しは5件ずつ", () => {
    const r = analyze(
      [
        {
          ...period(),
          start: empty(),
          end: empty(),
          care: empty(),
          hospital: empty(),
          daily: empty(),
          work: empty(),
          treatment: empty(),
        },
      ],
      ctx,
    );
    expect(questionPage(r.issues)).toHaveLength(5);
    expect(questionPage(r.issues, 5).length).toBeLessThanOrEqual(5);
  });
});
describe("引用とJSON", () => {
  const text =
    "2020年4月1日から現在まで、A病院に通院している。食事は家族が作る。仕事は休職している。";
  it("新しい入力を読める", () => {
    const r = parseExtraction(mockExtract(text), text);
    expect(r.events[0].hospital.value).toBe("A病院");
  });
  it("重なる期間は共有する引用だけを未確認にする", () => {
    const first = "朝は起きられなかった。";
    const shared = "外出には付き添いが必要だった。";
    const last = "仕事に戻った。";
    const source = first + shared + last;
    const left = mockExtract(first + shared).events[0];
    const right = mockExtract(shared + last).events[0];
    left.daily = right.daily = evidence(shared);
    const result = parseExtraction({ events: [left, right] }, source);
    expect(result.events.map((p) => p.daily)).toEqual([empty(), empty()]);
    expect(result.events[1].work).toEqual(right.work);
    expect(result).toMatchObject({ unassigned: [shared] });
  });
  it("別の期間をすっぽり含む引用では広い方の欄を未確認にする", () => {
    const first = "北医院に通院した。";
    const middle = "外出に付き添いが必要だった。";
    const last = "仕事に戻った。";
    const source = first + middle + last;
    const outer = mockExtract(source).events[0];
    const inner = mockExtract(middle).events[0];
    const result = parseExtraction({ events: [outer, inner] }, source);
    expect(result.events[0]).toMatchObject({
      hospital: empty(),
      work: empty(),
      sourceUncertain: true,
    });
    expect(result).toMatchObject({ unassigned: [source] });
  });
  it("明示された時期の区切りをまたぐ引用は本人確認に回す", () => {
    const first = "2020年から、北医院に通院した。";
    const second = "2021年から、南医院で治療した。";
    const third = "2022年から、仕事を休んだ。";
    const source = [first, second, third].join("\n");
    const row = mockExtract(first).events[0];
    row.sourceQuote = source;
    row.treatment = { value: "治療した", quote: second + "\n" + third };
    row.hospital = evidence("南医院");
    row.work = evidence("仕事を休んだ");
    const result = parseExtraction({ events: [row] }, source);
    expect(result.events[0]).toMatchObject({
      treatment: empty(),
      hospital: empty(),
      work: empty(),
      sourceUncertain: true,
    });
    expect(result).toMatchObject({ unassigned: [source] });
  });
  it("どの期間にも入らない原文を空白や改行も含めて残す", () => {
    const first = "2020年は通院した。";
    const missing = "\n  2021年は仕事を休んだ。\n";
    const last = "2022年はまた働いた。";
    const { events } = mockExtract(first + "\n" + last);
    expect(parseExtraction({ events }, first + missing + last)).toMatchObject({
      unassigned: [missing],
    });
  });
  it("引用の間の空白と句読点だけの切れ端は残さない", () => {
    const first = "2020年は通院した";
    const last = "2022年はまた働いた";
    const events = [first, last].flatMap((text) => mockExtract(text).events);
    expect(parseExtraction({ events }, `${first}。\n${last}。`)).toMatchObject({
      unassigned: [],
    });
    expect(
      parseExtraction({ events }, `${first}。\n${last}。家で寝ていた。`),
    ).toMatchObject({ unassigned: ["。家で寝ていた。"] });
  });
  it("同じ引用が複数の場所にあるときは期間の場所を決めつけない", () => {
    const first = "2020年は北医院に通院した。";
    const second = "2021年も北医院に通院した。";
    const row = mockExtract("北医院に通院した。").events[0];
    const result = parseExtraction({ events: [row] }, first + "\n" + second);
    expect(result.events[0].hospital).toEqual(empty());
    expect(result).toMatchObject({ unassigned: [first + "\n" + second] });
  });
  it("同じ医院名は場所が明らかな各期間で使える", () => {
    const text = "2020年は、北医院に通院した。\n2021年も、北医院に通院した。";
    const { events } = mockExtract(text);
    const result = parseExtraction({ events: [...events].reverse() }, text);
    expect(result.events.map((p) => p.hospital.value)).toEqual([
      "北医院",
      "北医院",
    ]);
  });
  it("一つの期間の中で日付のある治療経過を使える", () => {
    const visit = "2021年6月に検査を受けた。";
    const source = "2020年から現在まで、北医院に通院した。" + visit;
    const row = mockExtract(source).events[0];
    row.sourceQuote = source;
    row.treatment = evidence(visit);
    const result = parseExtraction({ events: [row] }, source);
    expect(result.events[0].treatment).toEqual(row.treatment);
    expect(result).toMatchObject({ unassigned: [] });
  });
  it("同じ期間の受診と卒業後の就労の記述を使える", () => {
    const source = "高3の5月に、北医院を受診した。卒業後に就職した。";
    const raw = mockExtract(source);
    const result = parseExtraction(raw, source);
    expect(result.events[0].hospital.value).toBe("北医院");
    expect(result.events[0].work.value).toBe("卒業後に就職した");
  });
  it("原文にない引用を拒否", () => {
    const r = mockExtract(text);
    r.events[0].daily = { value: "寝たきり", quote: "寝たきり" };
    expect(() => parseExtraction(r, text)).toThrow();
  });
  it("原文の引用があっても値を作れば拒否", () => {
    const r = mockExtract(text);
    r.events[0].daily.value = "一人で生活できない";
    expect(() => parseExtraction(r, text)).toThrow();
  });
  it("別期間の引用を流用できない", () => {
    const source = text + "\n2021年は買い物が難しい。";
    const r = mockExtract(text);
    r.events[0].daily = evidence("買い物が難しい");
    expect(() => parseExtraction(r, source)).toThrow();
  });
  it("根拠のない期間を拒否", () => {
    const r = mockExtract(text);
    r.events[0].sourceQuote = "2000年から受診した";
    expect(() => parseExtraction(r, text)).toThrow();
  });
  it("二重の同一期間を拒否", () => {
    const r = mockExtract(text);
    r.events.push(r.events[0]);
    expect(() => parseExtraction(r, text)).toThrow();
  });
  it("型が違うJSONを拒否", () =>
    expect(() =>
      parseExtraction({ events: [{ sourceQuote: text, start: "2020" }] }, text),
    ).toThrow());
  it("空白の入力を拒否", () =>
    expect(() => parseOperation({ kind: "extract", text: " " })).toThrow());
  it("長すぎる入力を拒否", () =>
    expect(() =>
      parseOperation({ kind: "extract", text: "あ".repeat(12001) }),
    ).toThrow());
  it("無関係の回答先を拒否", () =>
    expect(() =>
      parsePatches(
        {
          patches: [
            { eventId: "e2", field: "start", evidence: evidence("2021年") },
          ],
        },
        {
          kind: "answers",
          answers: [{ eventId: "e1", field: "start", text: "2021年" }],
        },
      ),
    ).toThrow());
  it("回答は対象欄だけ変更して再検査", async () => {
    const p = { ...period(), hospital: empty() };
    const result = await runOperation(
      {
        kind: "answers",
        answers: [{ eventId: "e1", field: "hospital", text: "B病院" }],
      },
      mockProvider,
    );
    const revised = applyPatches([p], result.data as never);
    expect(revised[0].hospital.value).toBe("B病院");
    expect(revised[0].daily).toEqual(p.daily);
    expect(codes(revised)).not.toContain("hospital-missing");
  });
  it("不明の回答では日付を作らない", async () => {
    const result = await runOperation(
      {
        kind: "answers",
        answers: [{ eventId: "e1", field: "start", text: "分からない" }],
      },
      mockProvider,
    );
    expect(
      (result.data as { evidence: { value: unknown } }[])[0].evidence.value,
    ).toBeNull();
  });
  it("形式エラーなら1回だけ取り直す", async () => {
    let calls = 0;
    const provider: Provider = {
      name: "openai",
      async complete() {
        calls++;
        return calls === 1 ? null : mockExtract(text);
      },
    };
    const r = await runOperation({ kind: "extract", text }, provider);
    expect(r.calls).toBe(2);
    expect(calls).toBe(2);
  });
  it("2回不正なら失敗して止まる", async () => {
    let calls = 0;
    await expect(
      runOperation(
        { kind: "extract", text },
        {
          name: "openai",
          async complete() {
            calls++;
            return {};
          },
        },
      ),
    ).rejects.toThrow();
    expect(calls).toBe(2);
  });
  it("通信エラーの隠れた再送がない", async () => {
    let calls = 0;
    await expect(
      runOperation(
        { kind: "extract", text },
        {
          name: "openai",
          async complete() {
            calls++;
            throw Error("network");
          },
        },
      ),
    ).rejects.toThrow();
    expect(calls).toBe(1);
  });
});

describe("追加の境界・取り落とし防止", () => {
  it("発病の翌日に最初の行が始まっても発病日が抜けている", () =>
    expect(
      codes([period("2020-01-02", "現在")], { ...ctx, onset: "2020-01-01" }),
    ).toContain("leading-gap"));
  it("未受診期間に初診日が入る", () =>
    expect(
      codes([{ ...period(), care: { value: "no", quote: "受診していない" } }], {
        ...ctx,
        firstVisit: "2021-01-01",
      }),
    ).toContain("first-in-no-care"));
  it("同じ文の複数の生活状況を残す", () => {
    const text =
      "2020年から現在まで、A病院に通院している。朝起きられず、食事は家族に頼んだ。";
    const r = parseExtraction(mockExtract(text), text);
    expect(r.events[0].daily.value).toBe("朝起きられず、食事は家族に頼んだ");
  });
  it("受診と未受診を混ぜた行は区切りを確認", () => {
    const text = "2020年から受診したが、2021年から受診していない。";
    const e = mockExtract(text).events;
    expect(e[0].care.value).toBe("unknown");
    expect(codes(e)).toContain("care-change");
  });
  it("未受診の引用を受診ありへ変える出力を拒否", () => {
    const text = "2020年から現在まで、受診していない。";
    const raw = mockExtract(text);
    raw.events[0].care.value = "yes";
    expect(() => parseExtraction(raw, text)).toThrow();
  });
  it.each(["yes", "no"])(
    "受診の根拠がない引用は未確認にする（%s）",
    (value) => {
      const text = "食事は家族に頼んだ。";
      const result = parsePatches(
        {
          patches: [
            { eventId: "e1", field: "care", evidence: { value, quote: text } },
          ],
        },
        { kind: "answers", answers: [{ eventId: "e1", field: "care", text }] },
      );
      expect(result[0].evidence).toEqual({ value: "unknown", quote: text });
    },
  );
  it("受診ありの明確な引用と矛盾する未受診は受け入れない", () => {
    const text = "通院していた。";
    expect(() =>
      parseEvidence({ value: "no", quote: text }, "care", text),
    ).toThrow();
  });
  it.each([
    "前半は受診したが、後半は受診していない。",
    "受診したかもしれない。",
    "入院していない。",
    "初診の予定がある。",
  ])("混在・あいまいな受診の引用は未確認にする（%s）", (text) => {
    const raw = mockExtract(text);
    raw.events[0].care = { value: "yes", quote: text };
    expect(parseExtraction(raw, text).events[0].care.value).toBe("unknown");
  });
  it("受診と未受診の明確な引用はその状態を保つ", () => {
    for (const [value, text] of [
      ["yes", "入院した。"],
      ["no", "受診していない。"],
    ]) {
      expect(parseEvidence({ value, quote: text }, "care", text).value).toBe(
        value,
      );
    }
  });
});

it("長すぎる医療機関名は切り詰めず未確認のままにする", () => {
  const name = "風".repeat(198) + "病院";
  expect(mockExtract(`${name}に通院した。`).events[0].hospital.value).toBe(
    name,
  );
  expect(mockExtract(`新${name}に通院した。`).events[0].hospital).toEqual(
    empty(),
  );
});

it("スラッシュの日付を原文のまま受け取り日付として照合", () => {
  const text = "2020/4/1から2021/3/31まで、受診していない。";
  const r = parseExtraction(mockExtract(text), text);
  expect(r.events[0].start.value).toBe("2020/4/1");
  expect(parseDate(r.events[0].start.value)?.iso).toBe("2020-04-01");
});
it("過大な期間数を黙って切り捨てない", () =>
  expect(() =>
    mockExtract(
      Array.from({ length: 61 }, (_, i) => `${i}番目の経過`).join("\n"),
    ),
  ).toThrow());

it("一部の日付が不明なら入力順を変えて年代を推測しない", () => {
  const events = [
    { ...period(), start: empty() },
    period("2025年", "現在", "e2"),
  ];
  expect(analyze(events, ctx).events.map((e) => e.id)).toEqual(["e1", "e2"]);
  expect(codes(events)).toContain("order-unknown");
});
it("日付がそろえば年月順に並べる", () => {
  const events = [
    period("2025-01-01", "現在", "e2"),
    period("2020-01-01", "2024-12-31", "e1"),
  ];
  expect(analyze(events, ctx).events.map((e) => e.id)).toEqual(["e1", "e2"]);
  expect(codes(events)).not.toContain("gap");
});

it("通学だけの経過を受診とせず、本人の通院は残す", () => {
  const school = "2023年4月から現在まで、学校に通っていた。";
  expect(mockExtract(school).events[0].care.value).toBe("unknown");
  const guessed = { value: "yes", quote: "通っていた" };
  expect(parseEvidence(guessed, "care", school).value).toBe("unknown");
  const both = `${school} 青葉医院に毎週通っていた。`;
  expect(mockExtract(both).events[0].care.value).toBe("yes");
  expect(parseEvidence(guessed, "care", both).value).toBe("yes");
});

it("日付の数字の途中で切った引用を受け入れない", () => {
  const text = "2024年4月28日から青葉医院へ通院した。";
  const event = { ...mockExtract(text).events[0], start: evidence("8日") };
  expect(() => parseExtraction({ events: [event] }, text)).toThrow("途中");
  const op = {
    kind: "answers",
    answers: [{ eventId: "e1", field: "start", text }],
  } as const;
  const patch = { eventId: "e1", field: "start", evidence: evidence("8日") };
  expect(() =>
    parsePatches({ patches: [patch] }, { ...op, answers: [...op.answers] }),
  ).toThrow("途中");
  expect(parseExtraction(mockExtract(text), text).events[0].start.value).toBe(
    "2024年4月28日",
  );
});

it("終わりが不明な期間があれば入力順を残す", () => {
  const newer = { ...period("2022年4月1日", "現在"), end: empty() };
  const older = period("2020年1月1日", "2020年12月31日", "e2");
  expect(analyze([newer, older], ctx).events.map((p) => p.id)).toEqual([
    "e1",
    "e2",
  ]);
  expect(codes([newer, older])).toContain("order-unknown");
  expect(
    analyze([period("2022年4月1日"), older], ctx).events.map((p) => p.id),
  ).toEqual(["e2", "e1"]);
});

it("入力上限内の長い仕事の記述を引用とともに整理できる", async () => {
  const work = "仕事を休み体調をメモしていました".repeat(300);
  const text = `2023年4月1日から現在まで、青葉医院に通院した。${work}。`;
  const result = await runOperation({ kind: "extract", text }, mockProvider);
  expect(
    (result.data as ReturnType<typeof mockExtract>).events[0].work,
  ).toEqual(evidence(work));
  expect(() =>
    parseEvidence({ value: work + "追記", quote: work }, "work", text),
  ).toThrow();
});

it("『まで』の年月を期間の始まりに入れない", async () => {
  const text = "2023年4月まで、青葉医院に通院していた。";
  const p = mockExtract(text).events[0];
  expect([p.start.value, p.end.value]).toEqual([null, "2023年4月"]);
  const answers = await mockProvider.complete({
    kind: "answers",
    answers: [
      { eventId: "e1", field: "start", text },
      { eventId: "e1", field: "end", text: "2022年3月から2023年4月までです" },
    ],
  });
  expect(
    "patches" in answers && answers.patches.map((p) => p.evidence.value),
  ).toEqual([null, "2023年4月"]);
});

it("初診日を含む受診期間の前半を実際の受診と決めつけない", () => {
  const settings = { ...ctx, firstVisit: "2020-06-01" };
  const message = (end: string) =>
    analyze([period("2020-01-01", end)], settings).issues.find(
      (q) => q.code === "before-first",
    )?.message;
  expect(message("2020-12-31")).toContain("前にも同じ病気の受診があったか");
  expect(message("2020-05-31")).toContain("前に受診があります");
});

it("年度を暦年に読み替えない", () => {
  expect(
    mockExtract("令和2年度は、青葉医院に通院していた。").events[0].start.value,
  ).toBeNull();
  const text = "2020年度からです";
  const op = {
    kind: "answers",
    answers: [{ eventId: "e1", field: "start", text }],
  } as const;
  const patch = { eventId: "e1", field: "start", evidence: evidence("2020年") };
  expect(() =>
    parsePatches({ patches: [patch] }, { ...op, answers: [...op.answers] }),
  ).toThrow("年度");
  expect(
    mockExtract("令和2年は、青葉医院に通院していた。").events[0].start.value,
  ).toBe("令和2年");
});
