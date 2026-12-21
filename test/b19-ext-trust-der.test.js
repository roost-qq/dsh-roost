/**
 * 批19 · P2-2（220）：`publicKeyFrom` 支持 DER SPKI base64 公钥。
 *
 * 基线缺陷（7aecb6a）：只认 PEM 或「base64 解码后恰好 32 字节」的裸 Ed25519 公钥；
 * 标准 DER SPKI base64（44 字节）直接返回 null → `verify_failed` 拒装全部签名索引。
 * 加固后同样只收 Ed25519（非 Ed25519 DER/PEM 一律 null）。
 *
 * 跑法：node --test test/b19-ext-trust-der.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';

import {
  EMBEDDED_PUBKEY, canonicalizeJson, publicKeyFrom, verifyIndexText,
} from '../src/ext-trust.js';

function edKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const jwk = publicKey.export({ format: 'jwk' });
  const raw = Buffer.from(String(jwk.x), 'base64url');
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return {
    privateKey,
    pem: String(publicKey.export({ type: 'spki', format: 'pem' })),
    rawB64: raw.toString('base64'),
    der,
    derB64: der.toString('base64'),
  };
}

function signIndex(k, obj) {
  const payload = canonicalizeJson(obj);
  const sig = edSign(null, Buffer.from(payload, 'utf8'), k.privateKey).toString('base64');
  return JSON.stringify({ alg: 'ed25519', keyId: 'der-test', sig });
}

const INDEX = { schema: 1, plugins: [{ id: 'demo', sha256: 'b'.repeat(64) }] };
const TEXT = JSON.stringify(INDEX);

test('publicKeyFrom：PEM / 裸 32B / DER SPKI 三种格式都解析为 Ed25519 KeyObject', () => {
  const k = edKey();
  for (const [name, input] of [['pem', k.pem], ['raw32', k.rawB64], ['derSpki', k.derB64]]) {
    const key = publicKeyFrom(input);
    assert.ok(key, `${name} 应解析成功`);
    assert.equal(key.asymmetricKeyType, 'ed25519', `${name} 应为 ed25519`);
  }
  /** base64 里带换行/空白也要容忍 */
  const wrapped = k.derB64.replace(/(.{16})/g, '$1\n');
  assert.ok(publicKeyFrom(`  ${wrapped}  `), 'DER 公钥含换行与首尾空白应容忍');
});

test('verifyIndexText：三种 pubkey 格式都能验过同一份签名索引', () => {
  const k = edKey();
  const sig = signIndex(k, INDEX);
  for (const [name, pubkey] of [['pem', k.pem], ['raw32', k.rawB64], ['derSpki', k.derB64]]) {
    const v = verifyIndexText({ text: TEXT, sig, pubkey });
    assert.equal(v.ok, true, `${name} 应验签通过：${JSON.stringify(v)}`);
    assert.equal(v.keyId, 'der-test');
  }
});

test('非 Ed25519 公钥（EC P-256 的 DER/PEM、RSA）一律拒绝，不抛', () => {
  const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const ecDer = ec.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const ecPem = String(ec.publicKey.export({ type: 'spki', format: 'pem' }));
  const rsa = generateKeyPairSync('rsa', { modulusLength: 1024 });
  const rsaDer = rsa.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  for (const bad of [ecDer, ecPem, rsaDer]) {
    assert.equal(publicKeyFrom(bad), null);
    assert.equal(verifyIndexText({ text: TEXT, sig: signIndex(edKey(), INDEX), pubkey: bad }).reason, 'verify_failed');
  }
});

test('垃圾字符串 / 空 / 非 base64：不抛，verify_failed', () => {
  const shortB64 = Buffer.alloc(16).toString('base64');
  for (const junk of ['', '   ', 'not-a-key', '!!!', shortB64, 'x'.repeat(500)]) {
    assert.doesNotThrow(() => publicKeyFrom(junk));
    assert.equal(publicKeyFrom(junk), null, `junk 应返回 null：${junk.slice(0, 20)}`);
  }
  assert.equal(verifyIndexText({ text: TEXT, sig: signIndex(edKey(), INDEX), pubkey: 'garbage!!' }).reason, 'verify_failed');
  assert.equal(verifyIndexText({ text: TEXT, sig: signIndex(edKey(), INDEX), pubkey: 'not-a-key' }).reason, 'verify_failed');
});

test('回归：默认内置公钥空串回退仍可用；签名为 base64 空白容忍', () => {
  assert.ok(EMBEDDED_PUBKEY.length > 0);
  assert.ok(publicKeyFrom(EMBEDDED_PUBKEY));
  const k = edKey();
  const sigPlain = signIndex(k, INDEX);
  const parsed = JSON.parse(sigPlain);
  parsed.sig = parsed.sig.slice(0, 10) + '\n' + parsed.sig.slice(10);
  const v2 = verifyIndexText({ text: TEXT, sig: JSON.stringify(parsed), pubkey: k.derB64 });
  assert.equal(v2.ok, true);
});
