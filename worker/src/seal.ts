/** 봉인의 용도. 암호문에 묶여 있어(AAD) 로그인 쿠키를 세션으로, 세션을 쿠키로 쓸 수 없다. */
export type Purpose = "login" | "session";

const IV_BYTES = 12;

export function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export function randomToken(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

function algorithm(purpose: Purpose, iv: Uint8Array) {
  return { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(`gornn-editor:${purpose}:v1`) };
}

export async function seal(key: CryptoKey, purpose: Purpose, value: unknown): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const plain = new TextEncoder().encode(JSON.stringify(value));
  const encrypted = new Uint8Array(await crypto.subtle.encrypt(algorithm(purpose, iv), key, plain));
  const out = new Uint8Array(iv.length + encrypted.length);
  out.set(iv);
  out.set(encrypted, iv.length);
  return toBase64Url(out);
}

/** 변조됐거나 용도가 다르거나 형식이 틀리면 null. 열린 값은 이 Worker가 직접 봉인한 것이다. */
export async function unseal<T>(key: CryptoKey, purpose: Purpose, sealed: string): Promise<T | null> {
  if (!/^[A-Za-z0-9_-]+$/.test(sealed)) return null;
  try {
    const bytes = Uint8Array.from(atob(sealed.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
    const iv = bytes.subarray(0, IV_BYTES);
    const plain = await crypto.subtle.decrypt(algorithm(purpose, iv), key, bytes.subarray(IV_BYTES));
    return JSON.parse(new TextDecoder().decode(plain)) as T;
  } catch {
    return null;
  }
}
