import { after } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";

/**
 * A throwaway CA, a `localhost` server certificate and a client certificate, generated with openssl
 * when the test runs (no key is committed), and an HTTPS server that requires the client certificate.
 */

const dir = mkdtempSync(join(tmpdir(), "auth-mtls-"));
const servers = [];

const openssl = (...args) => execFileSync("openssl", args, { cwd: dir, stdio: "ignore" });

export const pem = (file) => readFileSync(join(dir, file), "utf8");

function issue(name, cn) {
  openssl("req", "-newkey", "rsa:2048", "-nodes", "-keyout", `${name}.key`, "-out", `${name}.csr`, "-subj", `/CN=${cn}`);
  openssl("x509", "-req", "-in", `${name}.csr`, "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", `${name}.crt`, "-days", "1", "-extfile", "san.ext");
}

writeFileSync(join(dir, "san.ext"), "subjectAltName=DNS:localhost,IP:127.0.0.1\n");
openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "1", "-subj", "/CN=test-ca");
issue("server", "localhost");
issue("client", "didit-mcp");
// The test CA stands in for the public CA that signs auth's certificate.
setDefaultCACertificates([...getCACertificates(), pem("ca.crt")]);

after(() => {
  servers.forEach((server) => server.close());
  rmSync(dir, { recursive: true, force: true });
});

/** What a deployment sets: the X.509 client certificate and its private key, both PEM. */
export const mtlsEnv = () => ({ AUTH_MTLS_CERT: pem("client.crt"), AUTH_MTLS_KEY: pem("client.key") });

/** Listens on a free port and answers `http(s)://localhost:<port>`. */
export async function listen(server, scheme) {
  servers.push(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  return `${scheme}://localhost:${server.address().port}`;
}

/** An HTTPS server that refuses a call without the client certificate and answers the one it got. */
export function mtlsServer(answer = (peer) => ({ client: peer.subject?.CN })) {
  const options = { key: pem("server.key"), cert: pem("server.crt"), ca: pem("ca.crt"), requestCert: true, rejectUnauthorized: true };

  return createServer(options, (req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(answer(req.socket.getPeerCertificate(), req)));
  });
}
