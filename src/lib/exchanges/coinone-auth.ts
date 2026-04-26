import { createHmac, randomUUID } from 'node:crypto';

export function generateNonce(): string {
  return randomUUID();
}

export interface SignedRequest {
  headers: Record<string, string>;
  body: string;
}

export function buildSignedRequest(payload: Record<string, unknown>): SignedRequest {
  const accessToken = process.env.COINONE_ACCESS_TOKEN;
  const secretKey = process.env.COINONE_SECRET_KEY;
  if (!accessToken || !secretKey) {
    throw new Error('COINONE_ACCESS_TOKEN / COINONE_SECRET_KEY 미설정');
  }

  const full = { access_token: accessToken, nonce: generateNonce(), ...payload };
  const payloadB64 = Buffer.from(JSON.stringify(full), 'utf8').toString('base64');
  const signature = createHmac('sha512', secretKey).update(payloadB64).digest('hex');

  return {
    headers: {
      'Content-Type': 'application/json',
      'X-COINONE-PAYLOAD': payloadB64,
      'X-COINONE-SIGNATURE': signature,
    },
    body: JSON.stringify(full),
  };
}
