// IDs in their wire form (26 lowercase Crockford base32 characters), as a
// token or a client carries them, and the UUIDs a handler sees.
import { newId } from 'graphql-command-runner';

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';

/** A UUID in its wire form. */
export function wireOf(uuid: string): string {
  let value = BigInt(`0x${uuid.replaceAll('-', '')}`);
  let out = '';
  for (let i = 0; i < 26; i++) {
    out = ALPHABET[Number(value & 31n)] + out;
    value >>= 5n;
  }
  return out;
}

/** The UUID a wire-form ID stands for, in lower case. */
export function uuidOf(wire: string): string {
  let value = 0n;
  for (const char of wire.toLowerCase()) value = (value << 5n) | BigInt(ALPHABET.indexOf(char));
  const hex = value.toString(16).padStart(32, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** A new ID in its wire form. */
export function newWire(): string {
  return wireOf(newId());
}
