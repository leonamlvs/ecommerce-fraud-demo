import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as pause } from "node:timers/promises";
import { test } from "node:test";
import { chromium, expect } from "@playwright/test";
import { createPool } from "../dist/database.js";

const origin = "http://127.0.0.1:9877";
test(
  "the local browser journey runs and resets the Playground and replaces an expired session",
  { timeout: 60_000 },
  async (t) => {
    const child = spawn(process.execPath, ["dist/main.js"], {
      env: { ...process.env, DEMO_PORT: "9877" },
      stdio: "inherit",
    });
    t.after(async () => {
      if (child.exitCode !== null) return;
      const done = once(child, "exit");
      child.kill("SIGTERM");
      assert.equal((await done)[0], 0);
    });
    for (let count = 0; count < 50; count++) {
      if ((await fetch(origin + "/health/live").catch(() => undefined))?.ok)
        break;
      await pause(100);
    }
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({
      viewport: { width: 390, height: 844 },
    });
    await page.goto(origin);
    await page.keyboard.press("Tab");
    await expect(
      page.getByRole("link", { name: "Pular para o conteúdo" }),
    ).toBeFocused();
    await expect(
      page.getByRole("button", { name: "Iniciar sessão" }),
    ).toBeDisabled();
    await page
      .getByRole("link", { name: "Entrar com conta sintética" })
      .click();
    await page.locator("#username").fill("synthetic-user");
    await page
      .locator("#password")
      .fill(process.env.KEYCLOAK_SYNTHETIC_PASSWORD);
    await page.locator("#kc-login").click();
    await expect(
      page.getByRole("button", { name: "Iniciar sessão" }),
    ).toBeEnabled();
    const cookie = (await page.context().cookies(origin)).find(
      (item) => item.name === "demo_session",
    );
    assert(
      cookie?.httpOnly &&
        cookie.sameSite === "Lax" &&
        /^[A-Za-z0-9_-]{43}$/.test(cookie.value),
    );
    assert.equal(
      (
        await page.request.post(origin + "/v1/sessions", {
          headers: { Origin: "http://127.0.0.1:1" },
        })
      ).status(),
      403,
    );
    await page.getByRole("button", { name: "Iniciar sessão" }).click();
    await expect(page.getByText("Geração 1", { exact: false })).toBeVisible();
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth),
      390,
    );
    await page
      .getByRole("button", { name: "Adicionar Mochila Serra 24 L" })
      .click();
    await expect(page.locator("#cart")).toContainText("1 × Mochila Serra 24 L");
    await page.getByRole("combobox", { name: "Idioma" }).selectOption("en");
    await expect(page.getByRole("heading", { name: "Catalog" })).toBeVisible();
    await expect(page.locator("#cart")).toContainText(
      "1 × Serra 24 L Backpack",
    );
    await page.getByRole("button", { name: "Run scenario" }).click();
    await expect(page.locator("#run-result")).toContainText("Scenario passed");
    await expect(
      page.getByRole("list", { name: "Attempts" }).locator("li"),
    ).toHaveCount(6);
    await expect(
      page.getByRole("list", { name: "Attempts" }).locator("li").last(),
    ).toContainText("409");
    await page
      .getByRole("combobox", { name: "Scenario" })
      .selectOption("D09_POLICY_COMPARISON");
    const threshold = page.getByRole("slider", {
      name: "Policy B decline threshold",
    });
    await threshold.press("End");
    await expect(threshold).toHaveValue("100");
    await page.getByRole("button", { name: "Run scenario" }).click();
    await expect(page.locator("#run-result")).toHaveText("Scenario passed");
    await expect(page.locator("#comparison-caption")).toHaveText(
      /1000 synthetic cases.*seed 42.*100/,
    );
    await expect(
      page.getByRole("rowheader", { name: "False positive rate" }),
    ).toBeVisible();
    await page.getByText("Score distribution", { exact: true }).click();
    await expect(page.locator("#distribution-rows tr")).toHaveCount(10);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth),
      390,
    );
    await page
      .getByRole("combobox", { name: "Scenario" })
      .selectOption("D08_POLICY_GOVERNANCE");
    await page.getByRole("button", { name: "Run scenario" }).click();
    await expect(
      page.getByRole("heading", { name: "Audit trail" }),
    ).toBeVisible();
    await expect(page.locator("#run-result")).toHaveText("Scenario passed");
    await expect(page.getByText("Self-approval blocked (403)")).toBeVisible();
    await expect(page.locator("#governance-history li")).toHaveCount(5);
    await expect(page.locator("#governance-history li").last()).toContainText(
      "Publisher · Published the revision",
    );
    await expect(page.locator("#governance-before")).toContainText(
      "synthetic-policy-v2",
    );
    await expect(page.locator("#governance-after")).toContainText(
      /policy-[a-f0-9-]{36}/,
    );
    await page
      .getByRole("combobox", { name: "Scenario" })
      .selectOption("D11_DISPUTE_FEEDBACK");
    await page.getByRole("button", { name: "Run scenario" }).click();
    await expect(
      page.getByRole("table", { name: "Feedback by stage" }),
    ).toBeVisible();
    await expect(
      page.getByText("Original approval preserved (v1)"),
    ).toBeVisible();
    await expect(
      page.getByRole("row", { name: "False negatives 0 0 1" }),
    ).toBeVisible();
    await expect(
      page.getByRole("row", {
        name: "Assessments with a confirmed outcome 0/1 0/1 1/1",
      }),
    ).toBeVisible();
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth),
      390,
    );
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "Restore test data" }).click();
    await expect(
      page.getByText("Generation 2", { exact: false }),
    ).toBeVisible();
    await expect(page.locator("#cart")).toHaveText("Your cart is empty.");
    await expect(page.locator("#run-result")).toBeEmpty();
    await expect(page.locator("#comparison-result")).toBeHidden();
    await expect(page.locator("#governance-result")).toBeHidden();
    await expect(page.locator("#dispute-result")).toBeHidden();
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "Restore test data" }).click();
    await expect(page.getByRole("alert")).toHaveText(
      "Wait one minute between reset requests.",
    );
    await expect(
      page.getByText("Generation 2", { exact: false }),
    ).toBeVisible();
    const sessionId = await page.evaluate(() =>
      sessionStorage.getItem("demo-session-id"),
    );
    const pool = createPool(process.env.DEMO_DATABASE_URL);
    try {
      const expired = await pool.query(
        `UPDATE demo_session SET idle_expires_at = clock_timestamp() - interval '1 second'
        WHERE id = $1 AND expires_at > clock_timestamp()`,
        [sessionId],
      );
      assert.equal(expired.rowCount, 1);
      await pool.query(
        `UPDATE demo_session_admission SET admitted_at = clock_timestamp() - interval '30 minutes'
        WHERE session_id = $1`,
        [sessionId],
      );
    } finally {
      await pool.end();
    }
    await page.getByRole("button", { name: "Run scenario" }).click();
    await expect(page.getByRole("alert")).toHaveText(
      "The session expired. Open a new session to continue.",
    );
    await page.getByRole("button", { name: "Start session" }).click();
    await expect(
      page.getByText("Generation 1", { exact: false }),
    ).toBeVisible();
    assert.notEqual(
      await page.evaluate(() => sessionStorage.getItem("demo-session-id")),
      sessionId,
    );
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(
      page.getByRole("link", { name: "Sign in with a synthetic account" }),
    ).toBeVisible();
  },
);
