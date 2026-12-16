const test = require("node:test");
const assert = require("node:assert/strict");
const { openSecret, sealSecret } = require("../dist/lib/twoFactorCipher.js");

test("decrypts legacy TOTP values while writing new values with the next key", () => {
  const original = {
    primary: process.env.TWO_FACTOR_KEY,
    next: process.env.TWO_FACTOR_NEXT_KEY,
    jwt: process.env.JWT_SECRET,
  };
  try {
    process.env.TWO_FACTOR_KEY = "legacy-key";
    delete process.env.TWO_FACTOR_NEXT_KEY;
    process.env.JWT_SECRET = "jwt-secret-for-test";
    const legacy = sealSecret("totp-secret");

    process.env.TWO_FACTOR_NEXT_KEY = "rotated-key";
    assert.equal(openSecret(legacy), "totp-secret");
    const rotated = sealSecret("new-totp-secret");
    assert.equal(openSecret(rotated), "new-totp-secret");

    process.env.TWO_FACTOR_KEY = "rotated-key";
    delete process.env.TWO_FACTOR_NEXT_KEY;
    assert.equal(openSecret(rotated), "new-totp-secret");
  } finally {
    if (original.primary === undefined) delete process.env.TWO_FACTOR_KEY;
    else process.env.TWO_FACTOR_KEY = original.primary;
    if (original.next === undefined) delete process.env.TWO_FACTOR_NEXT_KEY;
    else process.env.TWO_FACTOR_NEXT_KEY = original.next;
    if (original.jwt === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = original.jwt;
  }
});
