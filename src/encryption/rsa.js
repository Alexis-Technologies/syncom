'use strict';

// The Node.js half of the encryption plugin: an RSA pair on disk, and the
// hybrid envelope a sealed record is kept in — the record AES-256-GCM
// encrypted under a fresh random key, that key RSA-OAEP(SHA-256) wrapped
// with the storage's public key. RSA alone caps the payload at a couple of
// hundred bytes; this caps nothing. The same envelope as ./rsa.browser.js,
// so ciphertext is portable between the halves given the same pair.

const crypto = require('node:crypto');
const defaultFsi = require('../fsi.js');
const { loadKeyPair } = require('../crypto/keys.js');
const { kvNamespace, fsiNamespace } = require('../engine.js');
const { SyncomError } = require('../errors.js');

const ALG = 'RSA-OAEP-256+A256GCM';
const OAEP = { padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' };

const generateKeys = () =>
  new Promise((resolve, reject) => {
    const format = 'pem';
    const options = {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format },
      privateKeyEncoding: { type: 'pkcs8', format },
    };
    crypto.generateKeyPair('rsa', options, (error, publicKey, privateKey) => {
      if (error) return void reject(error);
      resolve({ publicKey, privateKey });
    });
  });

const encrypt = (data, publicKey) => {
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(data))), cipher.final()]);
  const tag = cipher.getAuthTag();
  const wrapped = crypto.publicEncrypt({ key: publicKey, ...OAEP }, key);
  return JSON.stringify({
    v: 1,
    alg: ALG,
    key: wrapped.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: body.toString('base64'),
  });
};

const decrypt = (text, privateKey) => {
  const envelope = JSON.parse(text);
  if (envelope.v !== 1 || envelope.alg !== ALG) {
    throw new SyncomError('Unsupported ciphertext envelope', { code: 'ALX_ERR_BAD_ENVELOPE' });
  }
  // A 12-byte IV and a 16-byte tag, as this envelope is made and as Web Crypto reads it: Node took a GCM tag down to
  // 4 bytes, so the two halves disagreed on what opens, and a short tag is a weaker one.
  const iv = Buffer.from(typeof envelope.iv === 'string' ? envelope.iv : '', 'base64');
  const tag = Buffer.from(typeof envelope.tag === 'string' ? envelope.tag : '', 'base64');
  if (iv.length !== 12 || tag.length !== 16) {
    throw new SyncomError('Unsupported ciphertext envelope', { code: 'ALX_ERR_BAD_ENVELOPE' });
  }
  const key = crypto.privateDecrypt({ key: privateKey, ...OAEP }, Buffer.from(envelope.key, 'base64'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(Buffer.from(envelope.data, 'base64')), decipher.final()]);
  return JSON.parse(plain.toString());
};

const loadKeys = async (basePath = 'keys', { fsi = defaultFsi, kv = null } = {}) =>
  loadKeyPair(kv === null ? fsiNamespace(fsi, basePath) : kvNamespace(kv, basePath), basePath, generateKeys);

module.exports = { generateKeys, encrypt, decrypt, loadKeys };
