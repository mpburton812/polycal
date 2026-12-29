import { createHash } from "node:crypto";

import { expect, test } from "./helpers/test";

import { login } from "./helpers/auth";
import { USERS } from "./helpers/constants";
import { dismissMotdDialogIfOpen } from "./helpers/motd";

const REDIRECT = "http://127.0.0.1:6274/callback";

test("connects an MCP client through OAuth consent and disconnects it", async ({
  page,
  request,
  baseURL,
}) => {
  const origin = baseURL!;
  const unauthorized = await request.post(`${origin}/api/mcp`, { data: {} });
  expect(unauthorized.status()).toBe(401);
  expect(unauthorized.headers()["www-authenticate"]).toContain("oauth-protected-resource");

  const metadata = await (await request.get(`${origin}/.well-known/oauth-authorization-server`)).json();
  const registered = await request.post(metadata.registration_endpoint, {
    data: { client_name: "E2E assistant", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" },
  });
  expect(registered.status()).toBe(201);
  const { client_id: clientId } = await registered.json();

  const verifier = "e2e-verifier-".padEnd(64, "x");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "e2e-state",
  });

  await login(page, USERS.luke.username);
  await page.route(`${REDIRECT}**`, (route) => route.fulfill({ body: "callback" }));
  await page.goto(`${metadata.authorization_endpoint}?${query}`);
  await expect(page.getByRole("heading", { name: "Connect an AI assistant" })).toBeVisible();
  await page.getByRole("button", { name: "Allow" }).click();
  await page.waitForURL(`${REDIRECT}**`);
  const callback = new URL(page.url());
  expect(callback.searchParams.get("state")).toBe("e2e-state");

  const tokenResponse = await request.post(metadata.token_endpoint, {
    form: {
      grant_type: "authorization_code",
      client_id: clientId,
      code: callback.searchParams.get("code")!,
      redirect_uri: REDIRECT,
      code_verifier: verifier,
    },
  });
  expect(tokenResponse.status()).toBe(200);
  const { access_token: accessToken } = await tokenResponse.json();

  const callTool = (name: string, args: Record<string, unknown>) =>
    request.post(`${origin}/api/mcp`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    });
  const posted = await (await callTool("post_to_feed", { body: "Hello from the E2E assistant" })).json();
  expect(posted.result.isError).toBe(false);

  await page.goto("/feed");
  await dismissMotdDialogIfOpen(page);
  await expect(page.getByText("Hello from the E2E assistant")).toBeVisible();

  await page.goto("/profile");
  await page.getByRole("button", { name: "Disconnect E2E assistant" }).click();
  await expect(page.getByText("No assistants are connected.")).toBeVisible();
  expect((await callTool("list_people", {})).status()).toBe(401);
});
