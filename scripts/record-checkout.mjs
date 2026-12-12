import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium, expect } from "@playwright/test";

const output = process.argv[2];
assert(output && process.env.KEYCLOAK_OPERATOR_PASSWORD);
await mkdir(output);
const browser = await chromium.launch();
try {
  const visitor = await browser.newPage({
    viewport: { width: 1280, height: 720 },
  });
  const shop = "http://127.0.0.1:53011/";
  const confirmed = "Pedido confirmado. Pagamento simulado concluído.";
  const screen = (page, filename) =>
    page.screenshot({
      path: join(output, filename + ".png"),
      animations: "disabled",
    });
  for (let index = 1; index <= 5; index++) {
    await visitor.goto(shop);
    if (index === 1) await screen(visitor, "01-catalog");
    await visitor
      .getByRole("button", { name: "Adicionar Mochila Serra 24 L" })
      .click();
    await visitor.getByRole("link", { name: /Carrinho\s*1/ }).click();
    await visitor.getByRole("link", { name: /Revisar pedido/ }).click();
    if (index === 1) await screen(visitor, "02-checkout");
    await visitor.getByRole("button", { name: "Fazer pedido" }).click();
    await expect(visitor).toHaveURL(/\/orders\/[0-9a-f-]{36}$/);
    const status =
      index === 5
        ? "Pedido em revisão. Aguardando a análise do pagamento."
        : confirmed;
    await expect(visitor.getByRole("status")).toHaveText(status, {
      timeout: 20000,
    });
  }
  await screen(visitor, "03-pending-review");

  const review = await browser.newPage({
    viewport: { width: 1280, height: 720 },
  });
  await review.goto("http://127.0.0.1:53002/admin/");
  await review.getByRole("link", { name: "Entrar com Keycloak" }).click();
  await review.locator("#username").fill("synthetic-analyst-a");
  await review
    .locator("#password")
    .fill(process.env.KEYCLOAK_OPERATOR_PASSWORD);
  await review.locator("#kc-login").click();
  await review.getByRole("button", { name: /^[a-f0-9]{8}$/ }).click();
  await review.getByRole("button", { name: "Assumir caso" }).click();
  await review
    .getByRole("textbox", { name: "Justificativa" })
    .fill("Aprovação sintética para a demonstração.");
  await screen(review, "04-analyst-review");
  await review.getByRole("button", { name: "Aprovar" }).click();
  await expect(review.getByText("APPROVE · v2")).toBeVisible();
  await screen(review, "05-review-decision");

  await expect(visitor.getByRole("status")).toHaveText(confirmed, {
    timeout: 20000,
  });
  await screen(visitor, "06-order-confirmed");
  const other = await browser.newPage({
    viewport: { width: 1280, height: 720 },
  });
  assert.equal((await other.goto(visitor.url())).status(), 404);
  await screen(other, "07-isolated-404");
  console.log(
    "Five guest purchases, the approval and cross-session isolation were recorded.",
  );
} finally {
  await browser.close();
}
