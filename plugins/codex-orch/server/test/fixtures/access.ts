import { generateKeyPairSync, sign } from "node:crypto";
import http from "node:http";

/** Serveur local et clés éphémères ; aucun appel Cloudflare dans les tests. */
export async function accessFixture(format: "pem" | "jwk" = "jwk") {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  let requests = 0;
  let kid = "test-key";
  const server = http.createServer((_req, res) => {
    requests++;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(format === "pem"
      ? { public_certs: [{ kid, cert: publicKey.export({ type: "spki", format: "pem" }) }] }
      : { keys: [{ ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" }] }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const certsUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/certs`;
  const jwt = (claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}) => {
    const now = Math.floor(Date.now() / 1000);
    const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    const data = `${encode({ alg: "RS256", kid: "test-key", ...header })}.${encode({
      iss: "https://test-team.cloudflareaccess.com", aud: ["test-aud"],
      iat: now - 10, nbf: now - 10, exp: now + 3600, email: "test@example.fr", ...claims,
    })}`;
    return `${data}.${sign("RSA-SHA256", Buffer.from(data), privateKey).toString("base64url")}`;
  };
  return { certsUrl, jwt, requests: () => requests, rotate: (value: string) => { kid = value; },
    close: () => new Promise<void>((resolve, reject) => { server.close((e) => e ? reject(e) : resolve()); server.closeAllConnections(); }) };
}
