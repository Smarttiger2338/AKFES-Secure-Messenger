import test from "node:test";
import assert from "node:assert/strict";
import { build } from "vite";

test("web crypto matches the shared iOS/Rust session and ciphertext vector", async () => {
  const result = await build({ configFile: false, logLevel: "silent", build: { write: false,
    lib: { entry: "src/web-crypto.ts", formats: ["es"] }, minify: false } });
  const output = Array.isArray(result) ? result[0].output : result.output;
  const chunk = output.find(item => item.type === "chunk" && item.isEntry);
  const crypto = await import(`data:text/javascript;base64,${Buffer.from(chunk.code).toString("base64")}`);
    assert.equal(await crypto.webInteroperabilitySelfTest(), true);
    assert.equal(await crypto.webCryptoSelfTest(), true);
    const encrypted = await crypto.webEncryptFile(new TextEncoder().encode("공유 파일 🔐"));
    const opened = await crypto.webDecryptFile({ ciphertextB64: encrypted.ciphertext,
      nonceB64: encrypted.nonce, fileKeyB64: encrypted.fileKey, sha256B64: encrypted.sha256 });
    assert.equal(new TextDecoder().decode(opened), "공유 파일 🔐");
    const changed = Buffer.from(encrypted.ciphertext, "base64"); changed[0] ^= 1;
    await assert.rejects(() => crypto.webDecryptFile({ ciphertextB64: changed.toString("base64"),
      nonceB64: encrypted.nonce, fileKeyB64: encrypted.fileKey, sha256B64: encrypted.sha256 }));
});
