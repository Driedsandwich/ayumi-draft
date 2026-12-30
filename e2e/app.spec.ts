import { test, expect, type Page } from "@playwright/test";
import { mockExtract } from "../src/core/mock";
import { fresh, storageKey } from "../src/client/storage";
const source =
  "2023年4月1日から現在まで、ふたば医院に通院している。食事は家族が作る。仕事は休んでいる。";
async function openSettings(page: Page) {
  if (
    !(await page
      .locator("#settings")
      .evaluate((el) => (el as HTMLDetailsElement).open))
  )
    await page.getByText("設定と保存について", { exact: true }).click();
}
async function organize(page: Page) {
  await page
    .getByRole("button", { name: "内容を確認して進む", exact: true })
    .click();
  await page
    .getByRole("button", {
      name: /この内容で整理する|AI で読む（数秒かかります）/,
    })
    .click();
  await expect(page.getByRole("heading", { name: "ひとつ確認" })).toBeVisible();
}
// Questions are now displayed one at a time. Navigate without changing answers
// or deferring any question; the original persistence assertions stay intact.
async function showQuestion(page: Page, text: string) {
  for (let i = 0; i < 60; i++) {
    if (await page.locator(".question").filter({ hasText: text }).count())
      return;
    const next = page.getByRole("button", { name: "次の確認", exact: true });
    if (await next.isDisabled()) {
      const previous = page.getByRole("button", {
        name: "前の確認",
        exact: true,
      });
      while (await previous.isEnabled()) await previous.click();
    } else await next.click();
  }
  throw new Error(`確認項目が見つかりません: ${text}`);
}
for (const [i, label] of [
  "受診しなかった期間がある",
  "就職と離職をくり返した",
  "初診日を思い出せない",
].entries())
  test(`見本${i + 1}の最後まで・保存・印刷`, async ({ page }, info) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    let posts = 0;
    page.on("request", (r) => {
      if (r.method() === "POST") posts++;
    });
    await page.goto("/");
    await page.getByRole("button", { name: `${i + 1}. ${label}` }).click();
    await organize(page);
    await expect(page.locator(".question")).toHaveCount(
      Math.min(5, await page.locator(".question").count()),
    );
    const hasQuestion = (await page.locator(".question").count()) > 0;
    if (hasQuestion)
      await page
        .getByRole("button", { name: "今は分からない・後で確認" })
        .first()
        .click();
    await page.getByRole("button", { name: "下書きを見る →" }).click();
    await expect(page.locator(".period")).not.toHaveCount(0);
    const before = await page.locator(".period").count();
    await page.reload();
    await expect(page.locator(".period")).toHaveCount(before);
    if (hasQuestion) {
      const remaining = page
        .locator(".review-panel summary")
        .filter({ hasText: "残り" });
      if (await remaining.count()) await remaining.click();
    }
    if (hasQuestion)
      await expect(
        page.getByText("後で確認", { exact: true }).first(),
      ).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    if (i === 0) {
      await page.screenshot({
        path: `docs/${info.project.name}-draft.png`,
        fullPage: true,
      });
    }
    await page.emulateMedia({ media: "print" });
    await expect(page.locator(".period-table")).toBeVisible();
    await expect(
      page.getByRole("button", { name: "印刷・PDFに保存" }),
    ).not.toBeVisible();
    if (i === 0 && info.project.name === "desktop")
      await page.pdf({
        path: "docs/sample-draft.pdf",
        format: "A4",
        printBackground: true,
      });
    expect(posts).toBe(0);
    expect(errors).toEqual([]);
  });
test("未知の入力・聞き返しへの回答と再検査", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("経過の文").fill(source.replace("ふたば医院に", ""));
  await organize(page);
  await showQuestion(page, "受診した医療機関の呼び名");
  const q = page
    .locator(".question")
    .filter({ hasText: "受診した医療機関の呼び名" });
  await q.getByLabel("あなたの回答").fill("ふたば医院");
  await page.reload();
  await showQuestion(page, "受診した医療機関の呼び名");
  const restored = page
    .locator(".question")
    .filter({ hasText: "受診した医療機関の呼び名" });
  await expect(restored.getByLabel("あなたの回答")).toHaveValue("ふたば医院");
  await restored.getByRole("button", { name: "この回答を確かめる" }).click();
  await page
    .getByRole("button", {
      name: /この内容で整理する|AI で読む（数秒かかります）/,
    })
    .click();
  await expect(
    page.locator(".question").filter({ hasText: "受診した医療機関の呼び名" }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "下書きを見る →" }).click();
  await expect(page.locator(".period-meta")).toContainText("ふたば医院");
  await expect(page.locator(".period")).toContainText("食事は家族が作る");
  await page.reload();
  await expect(page.locator(".period-meta")).toContainText("ふたば医院");
});
test("削除した情報が再読込で戻らない", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("経過の文").fill(source);
  await organize(page);
  page.on("dialog", (d) => d.accept());
  await openSettings(page);
  await page.getByRole("button", { name: "保存した内容を消す" }).click();
  await page.reload();
  await expect(page.getByLabel("経過の文")).toHaveValue("");
  expect(
    await page.evaluate(() => localStorage.getItem("ayumi-draft-v1")),
  ).toBeNull();
});
const navigationKey = "ayumi-draft-navigation-v1";
const otherKey = "another-app";
async function expectOnlyOtherAppStorage(page: Page) {
  expect(
    await page.evaluate(
      ([draft, navigation, other]) =>
        [draft, navigation, other].map((key) => localStorage.getItem(key)),
      [storageKey, navigationKey, otherKey],
    ),
  ).toEqual([null, null, "keep"]);
}

test("設定でこのアプリの保存だけを消す", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("経過の文").fill(source);
  await organize(page);
  await page.evaluate((key) => localStorage.setItem(key, "keep"), otherKey);
  page.on("dialog", (d) => d.accept());
  await openSettings(page);
  await page.getByRole("button", { name: "保存した内容を消す" }).click();
  await expect(page.getByLabel("経過の文")).toHaveValue("");
  await expectOnlyOtherAppStorage(page);
  await page.reload();
  await expect(page.getByLabel("経過の文")).toHaveValue("");
  await expectOnlyOtherAppStorage(page);
});

test("画面の復旧時もこのアプリの保存だけを消す", async ({ page }) => {
  let firstLoad = true;
  await page.route("**/src/App.tsx*", async (route) => {
    if (!firstLoad) return route.continue();
    firstLoad = false;
    return route.fulfill({
      contentType: "application/javascript",
      body: 'export default function App() { throw Error("試験用の描画エラー"); }',
    });
  });
  await page.addInitScript(
    ([draft, navigation, other]) => {
      if (localStorage.getItem(other)) return;
      localStorage.setItem(other, "keep");
      localStorage.setItem(draft, "試験用の下書き");
      localStorage.setItem(
        navigation,
        JSON.stringify({ selected: "e1", offset: 1 }),
      );
    },
    [storageKey, navigationKey, otherKey],
  );
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "画面を開き直してください" }),
  ).toBeVisible();
  page.on("dialog", (d) => d.accept());
  await page.getByRole("button", { name: "保存内容を消してやり直す" }).click();
  await expect(page.getByLabel("経過の文")).toHaveValue("");
  await expectOnlyOtherAppStorage(page);
});
test("AI送信の同意と通信エラーで前の下書きを保持", async ({ page }) => {
  let posts = 0;
  await page.route("**/api/analyze", async (route) => {
    if (route.request().method() === "GET")
      return route.fulfill({
        json: {
          provider: "openai",
          destination: "https://synthetic-test.example",
        },
      });
    posts++;
    return route.fulfill({
      status: 502,
      json: { error: "テストの通信失敗。入力は残っています。" },
    });
  });
  await page.goto("/");
  await page.getByLabel("経過の文").fill(source);
  await organize(page);
  await page.getByRole("button", { name: "下書きを見る →" }).click();
  await page.getByRole("button", { name: "1 経過を書く（見本あり）" }).click();
  await openSettings(page);
  await page.getByLabel("整理の方法").selectOption("live");
  await page
    .getByRole("button", { name: "内容を確認して進む", exact: true })
    .click();
  await expect(
    page.getByRole("button", {
      name: /この内容で整理する|AI で読む（数秒かかります）/,
    }),
  ).toBeDisabled();
  expect(posts).toBe(0);
  await page.getByRole("checkbox").check();
  await page
    .getByRole("button", {
      name: /この内容で整理する|AI で読む（数秒かかります）/,
    })
    .click();
  await expect(page.getByRole("alert")).toContainText("通信失敗");
  await page.getByRole("button", { name: "戻って直す" }).click();
  await page.getByRole("button", { name: "3 様式の順の下書きを見る" }).click();
  await expect(page.locator(".period")).toContainText("ふたば医院");
  expect(posts).toBe(1);
});
test("本番経路の応答をブラウザーでも検査", async ({ page }) => {
  await page.route("**/api/analyze", async (route) => {
    if (route.request().method() === "GET")
      return route.fulfill({
        json: {
          provider: "openai",
          destination: "https://synthetic-test.example",
        },
      });
    return route.fulfill({
      json: { data: mockExtract(source), provider: "openai", calls: 1 },
    });
  });
  await page.goto("/");
  await openSettings(page);
  await page.getByLabel("整理の方法").selectOption("live");
  await page.getByLabel("経過の文").fill(source);
  await page
    .getByRole("button", { name: "内容を確認して進む", exact: true })
    .click();
  await page.getByRole("checkbox").check();
  await page
    .getByRole("button", {
      name: /この内容で整理する|AI で読む（数秒かかります）/,
    })
    .click();
  await expect(page.getByRole("heading", { name: "ひとつ確認" })).toBeVisible();
});

test("下書きに未確認の欄と割り当てていない原文を表示する", async ({ page }) => {
  const first = "2020年は北医院に通院した。";
  const middle = "2021年は仕事を休んだ。";
  const last = "2022年も北医院に通院した。";
  const history = [first, middle, last].join("\n");
  const { events } = mockExtract([first, last].join("\n"));
  events[0].sourceQuote = first + "\n" + middle;
  events[0].work = { value: "仕事を休んだ", quote: middle };
  await page.route("**/api/analyze", (route) =>
    route.fulfill({
      json:
        route.request().method() === "GET"
          ? {
              provider: "openai",
              destination: "https://synthetic-test.example",
            }
          : { data: { events }, provider: "openai", calls: 1 },
    }),
  );
  await page.goto("/");
  await openSettings(page);
  await page.getByLabel("整理の方法").selectOption("live");
  await page.getByLabel("経過の文").fill(history);
  await page.getByRole("button", { name: "内容を確認して進む" }).click();
  await page.getByRole("checkbox").check();
  await page.getByRole("button", { name: /^AI で読む/ }).click();
  await page.getByRole("button", { name: "下書きを見る →" }).click();
  const unassigned = page.getByRole("region", {
    name: "期間に結びつけられなかった原文",
  });
  for (let i = 0; i < 2; i++) {
    await expect(unassigned).toBeVisible();
    expect(await unassigned.locator("blockquote").textContent()).toBe(
      first + "\n" + middle + "\n",
    );
    await expect(page.locator(".period-table")).not.toContainText(
      "仕事を休んだ",
    );
    await expect(page.locator(".period").last()).toContainText("北医院");
    if (i === 0) await page.reload();
  }
  await page.emulateMedia({ media: "print" });
  await expect(unassigned).toBeVisible();
  await expect(unassigned.locator("blockquote")).toContainText(middle);
  await expect(unassigned.getByText(/下の欄から追記/)).toBeHidden();
});

const firstDestination = "https://first-test.example";
const secondDestination = "https://second-test.example";
async function restoreLivePanel(page: Page) {
  await page.addInitScript(
    ({ key, state }) => localStorage.setItem(key, JSON.stringify(state)),
    { key: storageKey, state: { ...fresh(), text: source, mode: "live" } },
  );
  await page.goto("/");
  await page.getByRole("button", { name: "内容を確認して進む" }).click();
  return page.getByRole("region", { name: "整理する文を確認する" });
}
test("復元したAIの設定を待つ間は同意と送信が無効", async ({ page }) => {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/analyze", async (route) => {
    await ready;
    await route.fulfill({
      json: { provider: "openai", destination: firstDestination },
    });
  });
  const panel = await restoreLivePanel(page);
  try {
    await expect(panel.getByRole("checkbox")).toBeDisabled({ timeout: 1200 });
    await expect(
      panel.getByRole("button", { name: /^AI で読む/ }),
    ).toBeDisabled();
  } finally {
    release();
  }
  await expect(panel).toContainText(firstDestination);
  await expect(panel.getByRole("checkbox")).toBeEnabled();
  await expect(panel.getByRole("checkbox")).not.toBeChecked();
});
test("AI設定を確認できなければ送信しない", async ({ page }) => {
  let posts = 0;
  await page.route("**/api/analyze", async (route) => {
    if (route.request().method() === "POST") posts++;
    await route.fulfill({ status: 503, json: {} });
  });
  const failed = page.waitForResponse((res) =>
    res.url().endsWith("/api/analyze"),
  );
  const panel = await restoreLivePanel(page);
  await failed;
  const submit = panel.getByRole("button", { name: /^AI で読む/ });
  await expect(panel.getByRole("checkbox")).toBeDisabled();
  await expect(submit).toBeDisabled();
  await submit.press("Enter");
  expect(posts).toBe(0);
});
test("AIの送り先が変わったら同意を取り直す", async ({ page }) => {
  let destination = firstDestination;
  let posts = 0;
  await page.route("**/api/analyze", async (route) => {
    if (route.request().method() === "GET")
      return route.fulfill({ json: { provider: "openai", destination } });
    posts++;
    return route.fulfill({ status: 503, json: {} });
  });
  const panel = await restoreLivePanel(page);
  await expect(panel).toContainText(firstDestination);
  await panel.getByRole("checkbox").check();
  destination = secondDestination;
  await panel.getByRole("button", { name: /^AI で読む/ }).click();
  await expect(panel).toContainText(secondDestination, { timeout: 1800 });
  await expect(panel.getByRole("checkbox")).not.toBeChecked();
  await expect(
    panel.getByRole("button", { name: /^AI で読む/ }),
  ).toBeDisabled();
  expect(posts).toBe(0);
});
test("同じ送り先を確認したときは整理できる", async ({ page }) => {
  let posts = 0;
  await page.route("**/api/analyze", async (route) => {
    if (route.request().method() === "GET")
      return route.fulfill({
        json: { provider: "openai", destination: firstDestination },
      });
    posts++;
    return route.fulfill({
      json: { data: mockExtract(source), provider: "openai", calls: 1 },
    });
  });
  const panel = await restoreLivePanel(page);
  await expect(panel).toContainText(firstDestination);
  await panel.getByRole("checkbox").check();
  await panel.getByRole("button", { name: /^AI で読む/ }).click();
  await expect(page.getByRole("heading", { name: "ひとつ確認" })).toBeVisible();
  expect(posts).toBe(1);
});

test("回答の書き直しを保存すると古い回答は残らない", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("経過の文").fill(source);
  await organize(page);
  const oldAnswer = "洗濯物は家族に頼んだ";
  const newAnswer = "掃除を少しずつ再開した";
  for (const answer of [oldAnswer, newAnswer]) {
    await page.getByRole("button", { name: "下書きを見る →" }).click();
    await page.getByText("この期間の内容を直す", { exact: true }).click();
    await page.getByLabel("直す欄").selectOption("daily");
    await page.getByLabel("本人の言葉で書き直す").fill(answer);
    await page.getByRole("button", { name: "変更内容を確かめる" }).click();
    await page.getByRole("button", { name: /^この内容で整理する/ }).click();
    await expect(
      page.getByRole("heading", { name: "ひとつ確認" }),
    ).toBeVisible();
  }
  const saved = await page.evaluate(
    (key) => localStorage.getItem(key),
    storageKey,
  );
  expect(saved).toContain(newAnswer);
  expect(saved).not.toContain(oldAnswer);
  await page.reload();
  await page.getByRole("button", { name: "下書きを見る →" }).click();
  await expect(page.locator(".period")).toContainText(newAnswer);
  await expect(page.locator(".period")).toContainText("ふたば医院");
});

test("壊れた保存内容から復帰", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => localStorage.setItem("ayumi-draft-v1", "{broken"));
  await page.reload();
  await expect(page.getByRole("alert")).toContainText(
    "保存内容を読み込めませんでした",
  );
  await page.getByLabel("経過の文").fill(source);
  await organize(page);
});

test("途中の別回答と期間編集の文も保存する", async ({ page }) => {
  await page.goto("/");
  await page
    .getByLabel("経過の文")
    .fill("2023年4月1日から現在まで、通院している。");
  await organize(page);
  await showQuestion(page, "食事・外出・家事");
  const daily = page
    .locator(".question")
    .filter({ hasText: "食事・外出・家事" });
  await daily.getByLabel("あなたの回答").fill("家事は家族に頼んだ");
  await showQuestion(page, "受診した医療機関の呼び名");
  const hospital = page
    .locator(".question")
    .filter({ hasText: "受診した医療機関の呼び名" });
  await hospital.getByLabel("あなたの回答").fill("ふたば医院");
  await hospital.getByRole("button", { name: "この回答を確かめる" }).click();
  await page
    .getByRole("button", {
      name: /この内容で整理する|AI で読む（数秒かかります）/,
    })
    .click();
  await showQuestion(page, "食事・外出・家事");
  await expect(
    page
      .locator(".question")
      .filter({ hasText: "食事・外出・家事" })
      .getByLabel("あなたの回答"),
  ).toHaveValue("家事は家族に頼んだ");
  await page.getByRole("button", { name: "下書きを見る →" }).click();
  await page.getByText("この期間の内容を直す", { exact: true }).click();
  await page.getByLabel("直す欄").selectOption("work");
  await page.getByLabel("本人の言葉で書き直す").fill("短時間の仕事をしていた");
  await page.reload();
  await page.getByText("この期間の内容を直す", { exact: true }).click();
  await expect(page.getByLabel("直す欄")).toHaveValue("work");
  await expect(page.getByLabel("本人の言葉で書き直す")).toHaveValue(
    "短時間の仕事をしていた",
  );
});
test("中止後の遅い応答で削除内容が復活しない", async ({ page }) => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let submitted = false;
  await page.route("**/api/analyze", async (route) => {
    if (route.request().method() === "GET")
      return route.fulfill({
        json: {
          provider: "openai",
          destination: "https://synthetic-test.example",
        },
      });
    submitted = true;
    await gate;
    await route
      .fulfill({
        json: { data: mockExtract(source), provider: "openai", calls: 1 },
      })
      .catch(() => {});
  });
  await page.goto("/");
  await openSettings(page);
  await page.getByLabel("整理の方法").selectOption("live");
  await page.getByLabel("経過の文").fill(source);
  await page
    .getByRole("button", { name: "内容を確認して進む", exact: true })
    .click();
  await page.getByRole("checkbox").check();
  await page
    .getByRole("button", {
      name: /この内容で整理する|AI で読む（数秒かかります）/,
    })
    .click();
  await expect.poll(() => submitted).toBe(true);
  await page.getByRole("button", { name: "処理を中止する" }).click();
  page.on("dialog", (d) => d.accept());
  await openSettings(page);
  await page.getByRole("button", { name: "保存した内容を消す" }).click();
  release();
  await expect(page.getByLabel("経過の文")).toHaveValue("");
  await page.reload();
  await expect(page.getByLabel("経過の文")).toHaveValue("");
  await expect(
    page.getByRole("button", { name: "3 様式の順の下書きを見る" }),
  ).toBeDisabled();
});

async function showDraft(page: Page, text = source) {
  await page.goto("/");
  await page.getByLabel("経過の文").fill(text);
  await organize(page);
  await page.getByRole("button", { name: "下書きを見る →" }).click();
}

async function openPeriodEditor(page: Page) {
  const card = page.locator(".period").first();
  await card.getByText("この期間の内容を直す", { exact: true }).click();
  return card;
}

const mockSubmit = (page: Page) =>
  page.getByRole("button", { name: /この内容で整理する/ });

test("保存を読み込めなかったとき設定だけで前の経過を上書きしない", async ({
  page,
}) => {
  await page.addInitScript(
    ({ key, state }) => {
      if (sessionStorage.getItem("configured")) return;
      sessionStorage.setItem("configured", "yes");
      localStorage.setItem(key, JSON.stringify(state));
      const getItem = Storage.prototype.getItem;
      let failed = false;
      Storage.prototype.getItem = function (item) {
        if (item === key && this === localStorage && !failed) {
          failed = true;
          throw new Error("read temporarily unavailable");
        }
        return getItem.call(this, item);
      };
    },
    { key: storageKey, state: { ...fresh(), text: source } },
  );
  await page.goto("/");
  await expect(page.getByRole("alert")).toContainText("読み込めませんでした");
  await page.getByText("分かっている情報を添える（空欄でも進めます）").click();
  const hospital = page.getByLabel("現在の医療機関");
  await hospital.fill("新しい医院");
  const storedText = () =>
    page.evaluate(
      (key) => JSON.parse(localStorage.getItem(key)!).text,
      storageKey,
    );
  expect(await storedText()).toBe(source);
  const history = page.getByLabel("経過の文");
  await history.fill("新しく書く経過");
  await expect.poll(storedText).toBe("新しく書く経過");
  await history.fill("");
  await expect.poll(storedText).toBe("");
  await page.reload();
  await page.getByText("分かっている情報を添える（空欄でも進めます）").click();
  await expect(hospital).toHaveValue("新しい医院");
});

test("別の窓で消した下書きが開いたままの窓に残らない", async ({
  page,
  context,
}) => {
  await showDraft(page);
  const other = await context.newPage();
  await other.goto("/");
  await expect(other.locator(".period")).toHaveCount(1);
  page.on("dialog", (d) => d.accept());
  await openSettings(page);
  await page.getByRole("button", { name: "保存した内容を消す" }).click();
  await expect(other.getByLabel("経過の文")).toHaveValue("");
  await expect(other.locator(".period")).toHaveCount(0);
  await other.reload();
  await expect(other.getByLabel("経過の文")).toHaveValue("");
});

test("期間の書きかけが欄を移っても残る", async ({ page }) => {
  await showDraft(page);
  let card = await openPeriodEditor(page);
  await card.getByLabel("直す欄").selectOption("work");
  await card
    .getByLabel("本人の言葉で書き直す")
    .fill("午前中だけ仕事をした。書きかけ");
  await card.getByLabel("直す欄").selectOption("treatment");
  await card.getByLabel("本人の言葉で書き直す").fill("薬を変えた。書きかけ");
  await page.reload();
  card = await openPeriodEditor(page);
  await card.getByLabel("直す欄").selectOption("work");
  await expect(card.getByLabel("本人の言葉で書き直す")).toHaveValue(
    "午前中だけ仕事をした。書きかけ",
  );
  await card.getByLabel("直す欄").selectOption("treatment");
  await expect(card.getByLabel("本人の言葉で書き直す")).toHaveValue(
    "薬を変えた。書きかけ",
  );
  await page.evaluate((key) => {
    const saved = JSON.parse(localStorage.getItem(key)!);
    saved.step = 0;
    saved.answers = {
      "edit-field-e1": "work",
      "edit-text-e1": "以前の版で書きかけた仕事の文",
    };
    localStorage.setItem(key, JSON.stringify(saved));
  }, storageKey);
  await page.reload();
  await page.locator("#timeline .timeline-index").first().click();
  await expect(page.getByLabel("この期間の経過")).toHaveValue(
    "以前の版で書きかけた仕事の文",
  );
});

test("削除した期間の書きかけを追記した期間へ引き継がない", async ({ page }) => {
  await showDraft(page);
  const card = await openPeriodEditor(page);
  await card.getByLabel("直す欄").selectOption("work");
  await card.getByLabel("本人の言葉で書き直す").fill("消した期間だけの仕事");
  page.on("dialog", (d) => d.accept());
  await card.getByRole("button", { name: "この期間を削除" }).click();
  await page.getByText("抜けている期間を追記する", { exact: true }).click();
  await page.getByLabel("追記する経過").fill("2024年は、別の仕事をしていた。");
  await page.getByRole("button", { name: "追記を確かめる" }).click();
  await mockSubmit(page).click();
  await expect(card).toContainText("別の仕事");
  const newCard = await openPeriodEditor(page);
  await expect(newCard.getByLabel("直す欄")).toHaveValue("start");
  await expect(newCard.getByLabel("本人の言葉で書き直す")).toHaveValue("");
});

test("空白について回答しても別の追記の書きかけが消えない", async ({ page }) => {
  await showDraft(
    page,
    "2020年4月1日から2022年1月31日まで、青葉医院に通院していた。",
  );
  await page.getByText("抜けている期間を追記する", { exact: true }).click();
  const extra = "追記にだけ書いた生活の様子";
  await page.getByLabel("追記する経過").fill(extra);
  await page.getByRole("button", { name: /ひとつずつ確認する/ }).click();
  await showQuestion(page, "最後の期間から現在までの様子を追記してください");
  await page
    .getByLabel(/この間の経過/)
    .fill("2022年2月1日から現在まで、受診していなかった。");
  await page.getByRole("button", { name: /この回答を確かめる/ }).click();
  await mockSubmit(page).click();
  await page.getByRole("button", { name: "下書きを見る →" }).click();
  await expect(page.locator(".period")).toHaveCount(2);
  const answers = await page.evaluate(
    (key) => JSON.parse(localStorage.getItem(key)!).answers,
    storageKey,
  );
  expect(Object.values(answers)).not.toContain(
    "2022年2月1日から現在まで、受診していなかった。",
  );
  await page.getByText("抜けている期間を追記する", { exact: true }).click();
  await expect(page.getByLabel("追記する経過")).toHaveValue(extra);
});

test("読めない終了日の書き直しで既存の日付を消さない", async ({ page }) => {
  await showDraft(page);
  const card = await openPeriodEditor(page);
  await card.getByLabel("直す欄").selectOption("end");
  await card.getByLabel("本人の言葉で書き直す").fill("次の夏休みのころ");
  await card.getByRole("button", { name: "変更内容を確かめる" }).click();
  await mockSubmit(page).click();
  await expect(page.getByRole("alert")).toContainText(
    "今の下書きと入力は残っています",
  );
  await expect(card.getByRole("heading")).toContainText("現在");
  await expect(card.getByLabel("本人の言葉で書き直す")).toHaveValue(
    "次の夏休みのころ",
  );
});

test("終了日を丁寧に空欄と指定して消せる", async ({ page }) => {
  await showDraft(page);
  const card = await openPeriodEditor(page);
  await card.getByLabel("直す欄").selectOption("end");
  await card.getByLabel("本人の言葉で書き直す").fill("空欄にしてください。");
  await card.getByRole("button", { name: "変更内容を確かめる" }).click();
  await mockSubmit(page).click();
  await page.getByRole("button", { name: "下書きを見る →" }).click();
  await expect(card.getByRole("heading")).toContainText("終わりは未確認");
});

test("書き直しへの空のAI応答で今の仕事の記述を消さない", async ({ page }) => {
  await page.route("**/api/analyze", (route) =>
    route.fulfill({
      json:
        route.request().method() === "GET"
          ? { provider: "openai", destination: firstDestination }
          : {
              data: [
                {
                  eventId: "e1",
                  field: "work",
                  evidence: { value: null, quote: "" },
                },
              ],
              provider: "openai",
              calls: 1,
            },
    }),
  );
  await showDraft(page);
  await openSettings(page);
  await page.getByLabel("整理の方法").selectOption("live");
  const card = await openPeriodEditor(page);
  await card.getByLabel("直す欄").selectOption("work");
  await card.getByLabel("本人の言葉で書き直す").fill("一日二時間だけ勤務した");
  await card.getByRole("button", { name: "変更内容を確かめる" }).click();
  await page.getByRole("checkbox").check();
  await page.getByRole("button", { name: /^AI で読む/ }).click();
  await expect(page.getByRole("alert")).toContainText(
    "今の下書きと入力は残っています",
  );
  await expect(card).toContainText("仕事は休んでいる");
  await expect(card.getByLabel("本人の言葉で書き直す")).toHaveValue(
    "一日二時間だけ勤務した",
  );
});

test("同意したあとに本文を書き直すと新しい文を確認し直す", async ({ page }) => {
  await page.route("**/api/analyze", (route) =>
    route.fulfill({
      json: { provider: "openai", destination: firstDestination },
    }),
  );
  const panel = await restoreLivePanel(page);
  await panel.getByRole("checkbox").check();
  const revised = source + "現在は在宅で仕事をしている。";
  await page.getByLabel("経過の文").fill(revised);
  await expect(panel).toHaveCount(0);
  await page.getByRole("button", { name: "内容を確認して進む" }).click();
  await expect(panel).toContainText(revised);
  await expect(panel.getByRole("checkbox")).not.toBeChecked();
});

test("日付順に並べても一覧と下書きで同じ期間番号を使う", async ({ page }) => {
  await showDraft(
    page,
    `${source}\n2020年4月1日から2023年3月31日まで、北医院に通院した。`,
  );
  const displayed = page.locator("#timeline .timeline-index");
  const cards = page.locator(".period-title .tag");
  expect(await displayed.allTextContents()).toEqual(
    await cards.allTextContents(),
  );
  await expect(cards).toHaveText(["期間 2", "期間 1"]);
});

test("すべて後に回した聞き返しを下書きから再開できる", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("経過の文").fill(source);
  await organize(page);
  const defer = page.getByRole("button", { name: "今は分からない・後で確認" });
  await expect(defer).toBeVisible();
  while (await defer.count()) await defer.click();
  await page.getByRole("button", { name: "下書きを見る →" }).click();
  await page.getByRole("button", { name: /ひとつずつ確認する/ }).click();
  await expect(page.locator(".question")).toHaveCount(1);
});
