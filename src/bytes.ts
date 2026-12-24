/** Bytes as text, without Node's `Buffer`, so that it works in a browser too. */
export const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

export const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
