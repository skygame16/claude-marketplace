// Validation Cloudflare Access, sans bibliothèque JWT ni accès aux identifiants.
import { createPublicKey, timingSafeEqual, verify, type KeyObject } from "node:crypto";
import type { IncomingMessage } from "node:http";

export const TOKEN_HEADER = "x-codex-orch-token";
export const CSRF_HEADER = "x-codex-orch-csrf";
export const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
};
export const PAGE_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; manifest-src 'self'; worker-src 'self'";

export interface AuthorizationConfig {
  hosts: string[];
  accessTeam: string;
  accessAud: string;
  accessEmails: string[];
  certsUrl?: string;
}

export interface AuthorizationOptions {
  token: string;
  /** Port réellement lié, qui peut différer du port demandé (notamment 0). */
  port?: number;
}

export type AuthorizationResult = { kind: "local" | "remote"; user?: string } | { deny: number; reason: string };

function tokenOk(given: string | string[] | undefined, token: string): boolean {
  if (typeof given !== "string" || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Décision d'accès unique, avant toute route ; aucun effet sur la réponse HTTP. */
export async function authorize(req: Pick<IncomingMessage, "headers" | "method" | "url">, cfg: AuthorizationConfig, opts: AuthorizationOptions): Promise<AuthorizationResult> {
  const host = (req.headers.host ?? "").toLowerCase();
  const proxied = ["cf-connecting-ip", "cf-ray", "cf-access-jwt-assertion", "x-forwarded-for"].some((h) => req.headers[h] !== undefined);
  const localHost = host === `127.0.0.1:${opts.port}` || host === `localhost:${opts.port}`;
  const local = !proxied && localHost;
  if (proxied && localHost) return { deny: 403, reason: "Requête relayée sur un hôte local refusée" };
  const hostname = /^([a-z0-9.-]+)(?::[0-9]+)?$/.exec(host)?.[1];
  if (!local && (!hostname || !cfg.hosts.includes(hostname))) return { deny: 421, reason: "Hôte refusé" };
  let user: string | undefined;
  if (!local) {
    const jwt = req.headers["cf-access-jwt-assertion"];
    if (typeof jwt !== "string" || !cfg.accessTeam || !cfg.accessAud) return { deny: 403, reason: "Cloudflare Access requis" };
    try {
      user = (await verifyAccessJwt(jwt, { team: cfg.accessTeam, aud: cfg.accessAud, emails: cfg.accessEmails, certsUrl: cfg.certsUrl })).email;
    } catch { return { deny: 403, reason: "JWT Cloudflare Access invalide" }; }
  }

  const url = new URL(req.url ?? "/", `http://${host}`);
  // Valider avant la normalisation des « .. », en conservant la priorité du 404 sur le CSRF.
  const rawPath = (req.url ?? "/").split("?")[0];
  if (rawPath.startsWith("/assets/") && !/^\/assets\/[a-z0-9-]+\.(png|jpg|jpeg|webp|svg|woff2)$/.test(rawPath)) return { deny: 404, reason: "Introuvable" };
  if (local && url.pathname.startsWith("/api/") && !tokenOk(req.headers[TOKEN_HEADER], opts.token)) return { deny: 403, reason: "Jeton invalide" };
  if (req.method === "POST" && (req.headers[CSRF_HEADER] !== "1" || (!local && req.headers.origin !== `https://${hostname}`))) return { deny: 403, reason: "Contrôle CSRF refusé" };
  return local ? { kind: "local" } : { kind: "remote", user };
}

export interface AccessOptions {
  team: string;
  aud: string;
  emails: string[];
  certsUrl?: string;
  /** Horloge en millisecondes depuis l'époque Unix. */
  now?: number;
}

interface Certificates {
  public_certs?: { kid: string; cert: string }[];
  keys?: (JsonWebKey & { kid?: string; alg?: string; use?: string })[];
}
interface CachedCertificates {
  expires: number;
  value: Promise<Certificates>;
  refresh?: Promise<Certificates>;
  missing: Set<string>;
}
const cache = new Map<string, CachedCertificates>();

async function download(url: string): Promise<Certificates> {
  const response = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: "error" });
  if (!response.ok) throw new Error("Certificats Cloudflare Access indisponibles");
  const data = await response.json() as Certificates;
  if (!data || (!Array.isArray(data.public_certs) && !Array.isArray(data.keys))) throw new Error("Certificats Cloudflare Access invalides");
  return data;
}

function keyFor(data: Certificates, kid: string): KeyObject | undefined {
  const cert = data.public_certs?.find((c) => c.kid === kid);
  if (cert) return createPublicKey(cert.cert);
  const jwk = data.keys?.find((k) => k.kid === kid && k.kty === "RSA" && (!k.alg || k.alg === "RS256") && (!k.use || k.use === "sig"));
  return jwk ? createPublicKey({ key: jwk, format: "jwk" }) : undefined;
}

async function publicKey(url: string, kid: string, now: number): Promise<KeyObject> {
  let entry = cache.get(url);
  if (!entry || now >= entry.expires) {
    entry = { expires: now + 3_600_000, value: download(url), missing: new Set() };
    cache.set(url, entry);
  }
  try {
    let key = keyFor(await entry.value, kid);
    if (key) return key;
    // Un seul rechargement par kid absent et par durée de cache, partagé entre requêtes.
    if (!entry.missing.has(kid)) {
      entry.missing.add(kid);
      entry.refresh ??= download(url);
      entry.value = entry.refresh;
      try {
        key = keyFor(await entry.refresh, kid);
        entry.expires = now + 3_600_000;
      }
      finally { entry.refresh = undefined; }
      if (key) return key;
    }
    throw new Error("Clé Cloudflare Access inconnue");
  } catch (error) {
    // Un échec réseau ne doit pas rester en cache pendant une heure.
    void entry.value.catch(() => { if (cache.get(url) === entry) cache.delete(url); });
    throw error;
  }
}

export async function verifyAccessJwt(token: string, opts: AccessOptions): Promise<{ email: string }> {
  if (!/^[a-z0-9-]+$/i.test(opts.team) || !opts.aud) throw new Error("Configuration Cloudflare Access incomplète");
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((p) => !/^[a-zA-Z0-9_-]+$/.test(p))) throw new Error("JWT Access invalide");
  const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  if (header?.alg !== "RS256" || typeof header.kid !== "string" || !header.kid || header.crit !== undefined) throw new Error("Algorithme JWT Access refusé");
  const now = opts.now ?? Date.now();
  const key = await publicKey(opts.certsUrl ?? `https://${opts.team}.cloudflareaccess.com/cdn-cgi/access/certs`, header.kid, now);
  if (key.asymmetricKeyType !== "rsa" || !verify("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], "base64url"))) throw new Error("Signature JWT Access invalide");
  const seconds = now / 1000;
  const numeric = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
  if (!claims || claims.iss !== `https://${opts.team}.cloudflareaccess.com`) throw new Error("Émetteur JWT Access invalide");
  if (!(typeof claims.aud === "string" ? claims.aud === opts.aud : Array.isArray(claims.aud) && claims.aud.includes(opts.aud))) throw new Error("Audience JWT Access invalide");
  if (!numeric(claims.exp) || claims.exp <= seconds - 60) throw new Error("JWT Access expiré");
  for (const field of ["nbf", "iat"] as const) {
    if (claims[field] !== undefined && (!numeric(claims[field]) || claims[field] > seconds + 60 || claims[field] >= claims.exp)) throw new Error("Dates JWT Access incohérentes");
  }
  if (typeof claims.email !== "string" || !claims.email || (opts.emails.length > 0 && !opts.emails.some((e) => e.toLowerCase() === (claims.email as string).toLowerCase()))) throw new Error("E-mail JWT Access refusé");
  return { email: claims.email };
}
