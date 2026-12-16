import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { SmtpClient } from "../smtp.mjs";

test("SMTP client sends AUTH LOGIN and a MIME message", async (t) => {
  let data = "";
  const server = createServer((socket) => {
    socket.write("220 test\r\n");
    let phase = "cmd";
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      while (buffer.includes("\r\n")) {
        const index = buffer.indexOf("\r\n");
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (phase === "data") {
          if (line === ".") {
            phase = "cmd";
            socket.write("250 queued\r\n");
          } else {
            data += `${line}\n`;
          }
          continue;
        }
        if (line.startsWith("EHLO")) socket.write("250-test\r\n250 OK\r\n");
        else if (line === "AUTH LOGIN") socket.write("334 VXNlcm5hbWU6\r\n");
        else if (line.startsWith("MAIL FROM")) socket.write("250 OK\r\n");
        else if (line.startsWith("RCPT TO")) socket.write("250 OK\r\n");
        else if (line === "DATA") {
          phase = "data";
          socket.write("354 go\r\n");
        } else if (line === "QUIT") {
          socket.write("221 bye\r\n");
          socket.end();
        } else if (/^[A-Za-z0-9+/=]+$/.test(line)) {
          if (!socket.authUser) {
            socket.authUser = line;
            socket.write("334 UGFzc3dvcmQ6\r\n");
          } else {
            socket.write("235 OK\r\n");
          }
        } else socket.write("250 OK\r\n");
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = server.address().port;
  const client = new SmtpClient({
    host: "127.0.0.1",
    port,
    secure: false,
    user: "user",
    pass: "pass",
    from: "agentim@test",
    to: "dev@test",
    timeoutMs: 5_000,
  });
  const result = await client.send({ subject: "测试标题", text: "正文 hello" });
  assert.equal(result.ok, true);
  assert.ok(data.includes("Subject: =?UTF-8?B?"));
  assert.ok(data.includes(Buffer.from("正文 hello").toString("base64")));
});
