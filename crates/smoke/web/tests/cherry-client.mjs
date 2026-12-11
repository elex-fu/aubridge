import assert from "node:assert/strict";

export async function connectCherry(page, endpoint, appKey) {
  const button = name => page.getByRole("button", { name, exact: true });
  await button("Set up another provider").click();
  await button("Add Provider").click();
  const provider = page.getByRole("dialog", { name: "Add Custom Provider" });
  await provider.getByRole("textbox", { name: "Provider Name" }).fill("Aubridge Local");
  await provider.getByRole("textbox", { name: "API Key" }).fill(appKey);
  await provider.getByRole("textbox", { name: "OpenAI" }).fill(endpoint + "/v1");
  await provider.getByRole("button", { name: /^(Add|Save|Confirm|Create)$/ }).last().click();
  await page.getByRole("checkbox", { name: "Select Aubridge", exact: true }).click();
  await button("Add selected models").click();
  await button("Done").click();
  await button("Next").click();
  for (let slot = 0; slot < 3 && !await button("Get Started").isEnabled(); slot++) {
    await button("Select a model").first().click();
    await page.getByRole("option", { name: "A Aubridge", exact: true }).click();
  }
  await button("Get Started").click();
  await button("Chat").last().click();
  const selected = button("Selected models");
  await selected.waitFor();
  assert.match(await selected.innerText(), /Aubridge/i);
}

export async function sendCherryMessage(page, message) {
  await page.locator('[contenteditable="true"]:visible').last().fill(message);
  await page.getByRole("button", { name: "Send", exact: true }).click();
}
