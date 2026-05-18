import { createHmac, randomUUID } from 'node:crypto';
import { getCredential } from '@/lib/credentials';

export function generateNonce(): string {
  return randomUUID();
}

export interface SignedRequest {
  headers: Record<string, string>;
  body: string;
}

export async function buildSignedRequest(payload: Record<string, unknown>): Promise<SignedRequest> {
  const [accessToken, secretKey] = await Promise.all([
    getCredential('COINONE_ACCESS_TOKEN'),
    getCredential('COINONE_SECRET_KEY'),
  ]);
  if (!accessToken || !secretKey) {
    throw new Error('COINONE_ACCESS_TOKEN / COINONE_SECRET_KEY 미설정');
  }

  const full = { access_token: accessToken, nonce: generateNonce(), ...payload };
  const payloadB64 = Buffer.from(JSON.stringify(full), 'utf8').toString('base64');
  const signature = createHmac('sha512', secretKey).update(payloadB64).digest('hex');

  // Coinone v2.1 private API: body must be the base64 payload string, not a JSON object.
  // Sending JSON body caused 405 responses (server rejects malformed payload).
  return {
    headers: {
      'Content-Type': 'application/json',
      'X-COINONE-PAYLOAD': payloadB64,
      'X-COINONE-SIGNATURE': signature,
    },
    body: payloadB64,
  };
}
