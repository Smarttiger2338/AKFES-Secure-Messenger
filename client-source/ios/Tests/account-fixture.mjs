import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";

const invite = await readFile(join(process.env.AKFES_LOCAL_STATE_DIR, "invite-code.txt"), "utf8");
const fixture = JSON.stringify({
  username: `ios-${randomBytes(5).toString("hex")}`,
  password: `Ui-${randomBytes(8).toString("hex")}!`,
  invite: invite.trim(),
  accountCheck: "true",
});

createServer((request, response) => {
  if (request.method !== "GET" || request.url !== "/fixture") {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(fixture);
}).listen(Number(process.env.AKFES_IOS_TEST_CONTROL_PORT), "127.0.0.1");
