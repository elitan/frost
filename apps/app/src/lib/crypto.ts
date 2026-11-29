import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scryptSync,
} from "node:crypto";
import { getRequiredJwtSecret } from "./jwt-secret";

let keyCache: Buffer | null = null;

function getEncryptionKey(): Buffer {
  if (keyCache) return keyCache;
  keyCache = scryptSync(getRequiredJwtSecret(), "frost-encryption-salt", 32);
  return keyCache;
}

export function encrypt(text: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", getEncryptionKey(), iv);
  const encrypted = Buffer.concat([
    cipher.update(text, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString("base64");
}

export function decrypt(data: string): string {
  const buf = Buffer.from(data, "base64");
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const encrypted = buf.subarray(28);
  const decipher = createDecipheriv("aes-256-gcm", getEncryptionKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString(
    "utf8",
  );
}

const ENCRYPTED_SECRET_PREFIX = "enc:v1:";

export function encryptVersionedSecret(value: string): string {
  if (!value) return value;
  return `${ENCRYPTED_SECRET_PREFIX}${encrypt(value)}`;
}

export function decryptVersionedSecret(value: string | null): string | null {
  if (!value) return value;
  if (!value.startsWith(ENCRYPTED_SECRET_PREFIX)) {
    return value;
  }
  try {
    return decrypt(value.slice(ENCRYPTED_SECRET_PREFIX.length));
  } catch (err) {
    console.error("Failed to decrypt secret:", err);
    return null;
  }
}
