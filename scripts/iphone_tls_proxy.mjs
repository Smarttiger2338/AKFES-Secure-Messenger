// Local-device TLS front end. The API and web app remain on loopback.
import https from "node:https";
import http from "node:http";
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const certificateDir = process.env.AKFES_LOCAL_TLS_DIR || join(root, ".local-test/iphone");
const apiPort = Number(process.env.AKFES_LOCAL_API_PORT || 18001);
if (!Number.isInteger(apiPort) || apiPort < 1024 || apiPort > 65535) throw new Error("Invalid local API port");
const config = JSON.parse(readFileSync(join(certificateDir, "connection.json"), "utf8"));
const authority = `${config.host}:${config.port}`;
const state = process.env.AKFES_LOCAL_STATE_DIR || join(root, ".local-test");
const android = process.env.AKFES_LOCAL_TLS_PLATFORM === "android";
const platform = android ? "Android" : "iPhone";
const pidFile = join(android ? certificateDir : state, android ? "android-proxy.pid" : "iphone-proxy.pid");
const allowed = request => request.headers.host === authority && request.url?.startsWith("/")
  && !request.url.startsWith("//");
const headers = request => Object.fromEntries(Object.entries({ ...request.headers, host: `127.0.0.1:${apiPort}` })
  .filter(([name]) => name !== "forwarded" && !name.startsWith("x-forwarded-") && !name.startsWith("proxy-")));
const server = https.createServer({
  key: readFileSync(join(certificateDir, "server-key.pem")),
  cert: readFileSync(join(certificateDir, "server.pem")), minVersion: "TLSv1.2",
}, (request, response) => {
  if (!allowed(request)) { response.writeHead(421).end(); return; }
  if (!request.url.startsWith("/api/") && !request.url.startsWith("/health/")) {
    response.writeHead(404).end(); return;
  }
  const upstream = http.request({ hostname: "127.0.0.1", port: apiPort, method: request.method,
    path: request.url, headers: headers(request), timeout: 120_000 }, result => {
    response.writeHead(result.statusCode, result.headers); result.pipe(response);
  });
  upstream.on("error", () => { if (!response.headersSent) response.writeHead(502); response.end(); });
  upstream.on("timeout", () => upstream.destroy());
  request.on("aborted", () => upstream.destroy());
  request.pipe(upstream);
});
server.on("upgrade", (request, socket, head) => {
  if (!allowed(request) || request.url !== "/ws") { socket.destroy(); return; }
  const upstream = http.request({ hostname: "127.0.0.1", port: apiPort, method: "GET", path: "/ws",
    headers: headers(request), timeout: 20_000 });
  upstream.on("upgrade", (response, remote, upstreamHead) => {
    const lines = [];
    for (let i = 0; i < response.rawHeaders.length; i += 2) lines.push(`${response.rawHeaders[i]}: ${response.rawHeaders[i + 1]}`);
    socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines.join("\r\n")}\r\n\r\n`);
    if (upstreamHead.length) socket.write(upstreamHead);
    if (head.length) remote.write(head);
    remote.on("error", () => socket.destroy()); socket.on("error", () => remote.destroy());
    remote.on("close", () => socket.destroy()); socket.on("close", () => remote.destroy());
    socket.pipe(remote).pipe(socket);
  });
  upstream.on("response", response => { socket.end(`HTTP/1.1 ${response.statusCode} Rejected\r\nConnection: close\r\n\r\n`); });
  upstream.on("error", () => socket.destroy());
  upstream.on("timeout", () => upstream.destroy());
  upstream.end();
});
server.on("error", error => { console.error(`${platform} 연결 실행 실패: ${error.code || error.message}`); process.exitCode = 1; });
server.listen(config.port, config.host, () => {
  writeFileSync(pidFile, `${process.pid}\n`, { mode: 0o600 });
  console.log(`${platform} 앱 연결: ${config.origin}`);
  if (android) console.log("Android 앱을 사용하는 동안 이 창을 열어 두세요. 종료: Ctrl+C");
  else {
    console.log("Mac 상대편 웹 앱: http://127.0.0.1:1420/");
    console.log("이 창을 켜 둔 채 Xcode에서 AKFESMessenger-LocalPhone을 실행하세요. 종료: Ctrl+C");
  }
});
function stop() { server.close(); try { unlinkSync(pidFile); } catch {} process.exit(0); }
process.on("SIGINT", stop); process.on("SIGTERM", stop);
