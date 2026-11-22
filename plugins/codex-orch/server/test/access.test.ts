import { test } from "node:test";
import assert from "node:assert/strict";
import { authorize, CSRF_HEADER, TOKEN_HEADER, verifyAccessJwt, type AuthorizationConfig } from "../src/access.ts";
import type { IncomingHttpHeaders } from "node:http";
import { accessFixture } from "./fixtures/access.ts";

const config: AuthorizationConfig = {
  hosts: ["public.example.fr"], accessTeam: "test-team", accessAud: "test-aud", accessEmails: ["test@example.fr"],
};
const options = { port: 8787, token: "local-test-token" };
function request(headers: IncomingHttpHeaders = {}, method = "GET", url = "/api/health") {
  return { headers: { host: "127.0.0.1:8787", ...headers }, method, url };
}

test("authorize : accès local, jeton d'API et ressources publiques", async () => {
  for (const host of ["127.0.0.1:8787", "LOCALHOST:8787"]) {
    assert.deepEqual(await authorize(request({ host, [TOKEN_HEADER]: options.token }), config, options), { kind: "local" });
    for (const url of ["/", "/index.html", "/assets/mark.png", "/sw.js", "/manifest.webmanifest"]) {
      assert.deepEqual(await authorize(request({ host }, "GET", url), config, options), { kind: "local" });
    }
  }
  for (const token of [undefined, "", "wrong", "x".repeat(options.token.length)]) {
    assert.deepEqual(await authorize(request({ [TOKEN_HEADER]: token }), config, options), { deny: 403, reason: "Jeton invalide" });
  }
  assert.deepEqual(await authorize(request({}, "GET", `/api/health?t=${options.token}`), config, options), { deny: 403, reason: "Jeton invalide" });
});

test("authorize : hôtes inconnus 421 et relais sur hôte local 403", async () => {
  for (const host of [undefined, "", "evil.example:80", "127.0.0.1:8788", "localhost", "public.example.fr.evil", "public.example.fr/evil"]) {
    assert.deepEqual(await authorize(request({ host, [TOKEN_HEADER]: options.token }), config, options), { deny: 421, reason: "Hôte refusé" });
  }
  for (const host of ["127.0.0.1:8787", "localhost:8787"]) {
    for (const header of ["cf-connecting-ip", "cf-ray", "cf-access-jwt-assertion", "x-forwarded-for"]) {
      assert.deepEqual(await authorize(request({ host, [header]: "relayed", [TOKEN_HEADER]: options.token }), config, options), {
        deny: 403, reason: "Requête relayée sur un hôte local refusée",
      });
    }
  }
});

test("authorize : hôte distant sans JWT refusé, même avec le jeton local", async () => {
  for (const url of ["/", "/assets/x.exe", "/api/health", "/not-found"]) {
    assert.deepEqual(await authorize(request({ host: "public.example.fr", [TOKEN_HEADER]: options.token }, "GET", url), config, options), {
      deny: 403, reason: "Cloudflare Access requis",
    });
  }
  assert.deepEqual(await authorize(request({ host: "public.example.fr", "cf-access-jwt-assertion": "bad" }), config, options), {
    deny: 403, reason: "JWT Cloudflare Access invalide",
  });
});

test("authorize : POST local sans CSRF refusé, Origin local inchangé", async () => {
  const headers = { [TOKEN_HEADER]: options.token };
  for (const value of [undefined, "", "0", "true"]) {
    assert.deepEqual(await authorize(request({ ...headers, [CSRF_HEADER]: value }, "POST"), config, options), {
      deny: 403, reason: "Contrôle CSRF refusé",
    });
  }
  assert.deepEqual(await authorize(request({ ...headers, [CSRF_HEADER]: "1", origin: "http://localhost:8787" }, "POST"), config, options), { kind: "local" });
  assert.deepEqual(await authorize(request({}, "POST", "/assets/../index.html"), config, options), { deny: 404, reason: "Introuvable" });
});

test("authorize : JWT valide distant, configuration et Origin stricts pour POST", async (t) => {
  const fixture = await accessFixture();
  t.after(fixture.close);
  const cfg = { ...config, certsUrl: fixture.certsUrl };
  const headers = { host: "Public.Example.fr:443", "cf-access-jwt-assertion": fixture.jwt() };
  const allowed = { kind: "remote", user: "test@example.fr" };
  for (const url of ["/", "/index.html", "/api/overview", "/assets/mark.png"]) {
    assert.deepEqual(await authorize(request(headers, "GET", url), cfg, options), allowed);
  }
  for (const missing of [{ accessTeam: "" }, { accessAud: "" }]) {
    assert.deepEqual(await authorize(request(headers), { ...cfg, ...missing }, options), { deny: 403, reason: "Cloudflare Access requis" });
  }
  for (const origin of [undefined, "http://public.example.fr", "https://public.example.fr:443", "https://evil.example", "null"]) {
    assert.deepEqual(await authorize(request({ ...headers, [CSRF_HEADER]: "1", origin }, "POST"), cfg, options), {
      deny: 403, reason: "Contrôle CSRF refusé",
    });
  }
  assert.deepEqual(await authorize(request({ ...headers, origin: "https://public.example.fr" }, "POST"), cfg, options), {
    deny: 403, reason: "Contrôle CSRF refusé",
  });
  assert.deepEqual(await authorize(request({ ...headers, [CSRF_HEADER]: "1", origin: "https://public.example.fr" }, "POST"), cfg, options), allowed);
});

test("Access : RS256, certificats PEM et JWK, audience chaîne ou tableau, cache 1 h", async (t) => {
  for (const format of ["pem", "jwk"] as const) {
    const fixture = await accessFixture(format);
    t.after(fixture.close);
    const opts = { team: "test-team", aud: "test-aud", emails: ["test@example.fr"], certsUrl: fixture.certsUrl };
    assert.deepEqual(await verifyAccessJwt(fixture.jwt(), opts), { email: "test@example.fr" });
    await verifyAccessJwt(fixture.jwt({ aud: "test-aud" }), opts);
    assert.equal(fixture.requests(), 1);
    const future = Date.now() + 3_600_001;
    await verifyAccessJwt(fixture.jwt({ exp: future / 1000 + 3600 }), { ...opts, now: future });
    assert.equal(fixture.requests(), 2);
  }
});

test("Access : signatures, algorithmes, claims et dates invalides refusés", async (t) => {
  const fixture = await accessFixture();
  t.after(fixture.close);
  const now = Date.now();
  const opts = { team: "test-team", aud: "test-aud", emails: ["test@example.fr"], certsUrl: fixture.certsUrl, now };
  const valid = fixture.jwt();
  const wrongSignature = valid.slice(0, valid.lastIndexOf(".") + 1) + Buffer.alloc(256).toString("base64url");
  await assert.rejects(verifyAccessJwt(wrongSignature, opts), /Signature/);
  for (const alg of ["none", "HS256", "RS512"]) await assert.rejects(verifyAccessJwt(fixture.jwt({}, { alg }), opts), /Algorithme/);
  for (const claims of [
    { aud: "other" }, { aud: ["other"] }, { iss: "https://evil.example" },
    { exp: now / 1000 - 61 }, { email: "other@example.fr" }, { email: null },
    { iat: now / 1000 + 61 }, { nbf: now / 1000 + 61 },
    { iat: "yesterday" }, { nbf: "today" }, { exp: null },
    { exp: now / 1000 + 30, iat: now / 1000 + 40 },
  ]) await assert.rejects(verifyAccessJwt(fixture.jwt(claims), opts));
  await assert.rejects(verifyAccessJwt("bad.jwt", opts));
  await assert.rejects(verifyAccessJwt(valid, { ...opts, team: "", aud: "" }));
  // Les 60 secondes de dérive s'appliquent aux dates, sans ouvrir l'audience ou l'e-mail.
  await verifyAccessJwt(fixture.jwt({ exp: now / 1000 - 30, iat: now / 1000 - 100, nbf: now / 1000 - 100 }), opts);
  await verifyAccessJwt(fixture.jwt({ email: "other@example.fr" }), { ...opts, emails: [] });
});

test("Access : kid inconnu, un seul rechargement ; rotation de clé", async (t) => {
  const fixture = await accessFixture();
  t.after(fixture.close);
  const opts = { team: "test-team", aud: "test-aud", emails: [], certsUrl: fixture.certsUrl };
  await assert.rejects(verifyAccessJwt(fixture.jwt({}, { kid: "unknown" }), opts), /inconnue/);
  assert.equal(fixture.requests(), 2);
  await assert.rejects(verifyAccessJwt(fixture.jwt({}, { kid: "unknown" }), opts), /inconnue/);
  assert.equal(fixture.requests(), 2);
  fixture.rotate("rotated");
  await verifyAccessJwt(fixture.jwt({}, { kid: "rotated" }), opts);
  assert.equal(fixture.requests(), 3);
});
