// Provider authentication broker for Hugging Face and Kaggle.
//
// This module only resolves *server-side* credentials from environment/secrets.
// It never accepts browser-supplied tokens, and it never returns credential
// values. Adapters call `providerHeaders()` for exact provider origins; other
// origins receive nothing. OAuth metadata is exposed for operators integrating
// their own client credentials, but this gateway does not run a user login flow.

export const PROVIDER_AUTH = Object.freeze({
  huggingface: {
    id: "huggingface",
    label: "Hugging Face",
    apiOrigins: ["https://huggingface.co"],
    docs: "https://huggingface.co/docs/hub/oauth",
    apiDocs: "https://huggingface.co/docs/hub/api",
    tokenEnv: ["HF_TOKEN", "HUGGING_FACE_TOKEN", "HUGGINGFACE_API_TOKEN"],
    oauth: {
      authorizationUrl: "https://huggingface.co/oauth/authorize",
      tokenUrl: "https://huggingface.co/oauth/token",
      scopes: ["openid", "profile"],
      pkce: "S256",
      note: "Authorization Code + PKCE (public clients) or Device Code. Put the resulting token in HF_TOKEN for server-side use.",
    },
  },
  kaggle: {
    id: "kaggle",
    label: "Kaggle",
    apiOrigins: ["https://www.kaggle.com"],
    docs: "https://www.kaggle.com/docs/api",
    apiDocs: "https://www.kaggle.com/docs/api",
    tokenEnv: ["KAGGLE_API_TOKEN", "KAGGLE_OAUTH_ACCESS_TOKEN", "KAGGLE_TOKEN", "KAGGLE_USERNAME + KAGGLE_KEY"],
    oauth: {
      authorizationUrl: "https://www.kaggle.com/api/v1/oauth2/authorize",
      tokenUrl: "https://www.kaggle.com/api/v1/oauth2/token",
      scopes: ["datasets.get:*"],
      pkce: "S256",
      note: "Authorization Code + PKCE for public clients. OAuth access tokens use Bearer (KGAT_…); legacy API keys use Basic username:key.",
    },
  },
});

function firstSecret(env, names) {
  for (const name of names) {
    const value = env && env[name];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function originAllowed(provider, url) {
  const spec = PROVIDER_AUTH[provider];
  if (!spec) return false;
  let parsed;
  try { parsed = new URL(String(url)); } catch { return false; }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  return spec.apiOrigins.includes(parsed.origin);
}

export function providerAuthStatus(provider, env = {}) {
  const spec = PROVIDER_AUTH[provider];
  if (!spec) return null;
  if (provider === "huggingface") {
    const token = firstSecret(env, spec.tokenEnv);
    return {
      provider,
      label: spec.label,
      configured: Boolean(token),
      mechanism: token ? "bearer" : "none",
      tokenEnv: spec.tokenEnv,
      apiOrigins: spec.apiOrigins,
      oauth: spec.oauth,
      docs: spec.docs,
      apiDocs: spec.apiDocs,
      note: "Public catalog metadata works without a token. A server-side token lifts rate limits and can cover public gated metadata; credential values are never returned or sent to the browser.",
    };
  }
  const bearer = firstSecret(env, ["KAGGLE_API_TOKEN", "KAGGLE_OAUTH_ACCESS_TOKEN", "KAGGLE_TOKEN"]);
  const username = firstSecret(env, ["KAGGLE_USERNAME"]);
  const key = firstSecret(env, ["KAGGLE_KEY"]);
  const basic = Boolean(username && key);
  const mechanism = bearer ? "bearer" : basic ? "basic" : "none";
  return {
    provider,
    label: spec.label,
    configured: mechanism !== "none",
    mechanism,
    tokenEnv: spec.tokenEnv,
    apiOrigins: spec.apiOrigins,
    oauth: spec.oauth,
    docs: spec.docs,
    apiDocs: spec.apiDocs,
    note: "Public dataset listings work without credentials. Configure KAGGLE_API_TOKEN (Bearer, including OAuth-issued KGAT_ tokens) or KAGGLE_USERNAME + KAGGLE_KEY for authenticated access and rate limits; values are never returned or sent to the browser.",
  };
}

export function authStatus(env = {}) {
  return {
    schema: "open-data-dcp-provider-auth/1",
    policy: {
      credentials: "server-side only",
      browserTokenInput: false,
      privateDatasets: "excluded from catalog views by default",
      cache: "shared query cache; do not configure a credential that grants private rows to a multi-tenant deployment",
    },
    providers: Object.keys(PROVIDER_AUTH).map((id) => providerAuthStatus(id, env)),
  };
}

/**
 * Headers for one provider API request. Only exact provider origins receive
 * credentials. The returned object is safe to merge into a request init; it
 * is never serialized into a receipt or error.
 */
export function providerHeaders(provider, env, url) {
  if (!originAllowed(provider, url)) return {};
  if (provider === "huggingface") {
    const token = firstSecret(env, PROVIDER_AUTH.huggingface.tokenEnv);
    return token ? { authorization: `Bearer ${token}` } : {};
  }
  if (provider === "kaggle") {
    const bearer = firstSecret(env, ["KAGGLE_API_TOKEN", "KAGGLE_OAUTH_ACCESS_TOKEN", "KAGGLE_TOKEN"]);
    if (bearer) return { authorization: `Bearer ${bearer}` };
    const username = firstSecret(env, ["KAGGLE_USERNAME"]);
    const key = firstSecret(env, ["KAGGLE_KEY"]);
    if (username && key) {
      return { authorization: `Basic ${btoa(`${username}:${key}`)}` };
    }
    return {};
  }
  return {};
}

export function providerHeaderNames(provider, env, url) {
  return Object.keys(providerHeaders(provider, env, url));
}
