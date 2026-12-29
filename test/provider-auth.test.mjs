import test from "node:test";
import assert from "node:assert/strict";
import { authCatalog, providerAuthStatus, providerHeaders } from "../src/adapters/common.js";
import { findDataset } from "../src/registry.js";

const hfAuth = findDataset("huggingface:catalog").auth;
const kaggleAuth = findDataset("kaggle:catalog").auth;

test("provider auth status exposes mechanisms and OAuth metadata but never secret values", () => {
  const status = authCatalog([hfAuth, kaggleAuth], {
    HF_TOKEN: "hf_secret_value_123",
    KAGGLE_API_TOKEN: "KGAT_secret_value_456",
  });
  assert.equal(status.policy.credentials, "server-side only");
  assert.equal(status.policy.browserTokenInput, false);
  const hf = status.providers.find((p) => p.provider === "huggingface");
  const kaggle = status.providers.find((p) => p.provider === "kaggle");
  assert.equal(hf.configured, true);
  assert.equal(hf.mechanism, "bearer");
  assert.equal(hf.oauth.authorizationUrl, "https://huggingface.co/oauth/authorize");
  assert.equal(hf.oauth.pkce, "S256");
  assert.equal(kaggle.configured, true);
  assert.equal(kaggle.mechanism, "bearer");
  assert.equal(kaggle.oauth.authorizationUrl, "https://www.kaggle.com/api/v1/oauth2/authorize");
  assert.ok(kaggle.oauth.scopes.includes("datasets.get:*"));
  const serialized = JSON.stringify(status);
  assert.equal(serialized.includes("hf_secret_value_123"), false);
  assert.equal(serialized.includes("KGAT_secret_value_456"), false);
});

test("provider headers attach credentials to exact provider origins only", () => {
  const env = {
    HF_TOKEN: "hf_secret_value_123",
    KAGGLE_USERNAME: "alice",
    KAGGLE_KEY: "kaggle_key_value",
  };
  assert.deepEqual(providerHeaders(hfAuth, env, "https://huggingface.co/api/datasets"), {
    authorization: "Bearer hf_secret_value_123",
  });
  assert.deepEqual(providerHeaders(hfAuth, env, "https://huggingface.co.evil.test/api/datasets"), {});
  assert.deepEqual(providerHeaders(hfAuth, env, "http://huggingface.co/api/datasets"), {});
  assert.deepEqual(providerHeaders(kaggleAuth, env, "https://www.kaggle.com/api/v1/datasets/list"), {
    authorization: `Basic ${btoa("alice:kaggle_key_value")}`,
  });
  assert.deepEqual(providerHeaders(kaggleAuth, env, "https://kaggle.com/api/v1/datasets/list"), {});
  assert.deepEqual(providerHeaders(kaggleAuth, env, "https://evil.test/api/v1/datasets/list"), {});
});

test("Kaggle OAuth bearer takes precedence over legacy basic credentials", () => {
  const env = {
    KAGGLE_OAUTH_ACCESS_TOKEN: "KGAT_oauth_token",
    KAGGLE_USERNAME: "alice",
    KAGGLE_KEY: "legacy_key",
  };
  assert.deepEqual(providerHeaders(kaggleAuth, env, "https://www.kaggle.com/api/v1/datasets/list"), {
    authorization: "Bearer KGAT_oauth_token",
  });
  const status = providerAuthStatus(kaggleAuth, env);
  assert.equal(status.mechanism, "bearer");
  assert.equal(JSON.stringify(status).includes("KGAT_oauth_token"), false);
});

test("provider auth status handles unconfigured credentials", () => {
  const hf = providerAuthStatus(hfAuth, {});
  const kaggle = providerAuthStatus(kaggleAuth, {});
  assert.equal(hf.configured, false);
  assert.equal(hf.mechanism, "none");
  assert.equal(kaggle.configured, false);
  assert.equal(kaggle.mechanism, "none");
  assert.equal(providerAuthStatus(null, {}), null);
});
