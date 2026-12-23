import { describe, expect, it, vi } from 'vitest';
import {
  checkGatewayWebhook,
  createGatewaySession,
  ensureGatewayWebhook,
  generateGatewaySessionId,
  generateWebhookSecret,
  getGatewaySessionQr,
  setGatewaySessionRunning,
  validateGatewayAccess,
  normalizeGatewayUrl,
  resolveWacrmWebhookUrl,
  testGatewayConnection,
  validateGatewayConfig,
  WA_AKG_WEBHOOK_EVENTS,
} from './gateway';

describe('normalizeGatewayUrl', () => {
  it('accepts http(s) URLs and strips trailing slashes', () => {
    expect(normalizeGatewayUrl('https://gw.example.com/')).toBe(
      'https://gw.example.com'
    );
    expect(normalizeGatewayUrl(' http://localhost:3000 ')).toBe(
      'http://localhost:3000'
    );
  });

  it('rejects non-URLs, non-http schemes and embedded credentials', () => {
    expect(normalizeGatewayUrl('not a url')).toBeNull();
    expect(normalizeGatewayUrl('ftp://gw.example.com')).toBeNull();
    expect(normalizeGatewayUrl('https://user:pass@gw.example.com')).toBeNull();
    expect(normalizeGatewayUrl('')).toBeNull();
    expect(normalizeGatewayUrl(undefined)).toBeNull();
  });
});

describe('validateGatewayConfig', () => {
  const valid = {
    gateway_url: 'https://gw.example.com/',
    gateway_session_id: ' Testewacrm ',
    gateway_api_key: ' wag_secret ',
  };

  it('normalises a valid QR config', () => {
    const r = validateGatewayConfig(valid);
    expect(r).toEqual({
      ok: true,
      value: {
        gatewayUrl: 'https://gw.example.com',
        gatewaySessionId: 'Testewacrm',
        gatewayApiKey: 'wag_secret',
      },
    });
  });

  it('requires url, session id and key on first save', () => {
    expect(validateGatewayConfig({}).ok).toBe(false);
    expect(
      validateGatewayConfig({ ...valid, gateway_session_id: ' ' }).ok
    ).toBe(false);
    expect(validateGatewayConfig({ ...valid, gateway_api_key: '' }).ok).toBe(
      false
    );
  });

  it('allows omitting the key when one is already saved', () => {
    const r = validateGatewayConfig(
      { ...valid, gateway_api_key: undefined },
      { hasSavedApiKey: true }
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.gatewayApiKey).toBeNull();
  });
});

function fakeFetch(response: {
  status?: number;
  json?: unknown;
  jsonError?: boolean;
}) {
  return vi.fn(async () => ({
    status: response.status ?? 200,
    ok: (response.status ?? 200) < 300,
    json: async () => {
      if (response.jsonError) throw new Error('bad json');
      return response.json;
    },
    text: async () => {
      if (response.jsonError) return 'not json';
      return JSON.stringify(response.json ?? null);
    },
  })) as unknown as typeof fetch;
}

const args = {
  gatewayUrl: 'https://gw.example.com',
  gatewaySessionId: 'Testewacrm',
  gatewayApiKey: 'wag_secret',
};

describe('testGatewayConnection', () => {
  it('calls GET /api/sessions with the X-API-Key header', async () => {
    const fetchFn = fakeFetch({
      json: {
        status: true,
        data: [{ sessionId: 'Testewacrm', name: 'Teste', status: 'CONNECTED' }],
      },
    });
    const r = await testGatewayConnection({ ...args, fetchFn });
    expect(fetchFn).toHaveBeenCalledWith(
      'https://gw.example.com/api/sessions',
      expect.objectContaining({
        method: 'GET',
        headers: { 'X-API-Key': 'wag_secret' },
      })
    );
    expect(r).toMatchObject({
      ok: true,
      connected: true,
      session: { sessionId: 'Testewacrm', status: 'CONNECTED' },
    });
  });

  it('reports a session that exists but is not connected', async () => {
    const fetchFn = fakeFetch({
      json: { data: [{ sessionId: 'Testewacrm', status: 'STOPPED' }] },
    });
    const r = await testGatewayConnection({ ...args, fetchFn });
    expect(r.ok).toBe(true);
    expect(r.connected).toBe(false);
    expect(r.message).toContain('STOPPED');
  });

  it('reports a missing session clearly', async () => {
    const fetchFn = fakeFetch({
      json: { data: [{ sessionId: 'Outra', status: 'CONNECTED' }] },
    });
    const r = await testGatewayConnection({ ...args, fetchFn });
    expect(r.ok).toBe(false);
    expect(r.message).toContain('not found');
  });

  it('maps 401 to a bad-key message without echoing the key', async () => {
    const fetchFn = fakeFetch({ status: 401, json: {} });
    const r = await testGatewayConnection({ ...args, fetchFn });
    expect(r.ok).toBe(false);
    expect(r.message).toContain('rejected the API key');
    expect(r.message).not.toContain('wag_secret');
  });

  it('maps network failures and timeouts to clear messages', async () => {
    const down = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    const r1 = await testGatewayConnection({ ...args, fetchFn: down });
    expect(r1.ok).toBe(false);
    expect(r1.message).toContain('Could not reach');

    const slow = vi.fn(async () => {
      const e = new Error('timed out');
      e.name = 'TimeoutError';
      throw e;
    }) as unknown as typeof fetch;
    const r2 = await testGatewayConnection({ ...args, fetchFn: slow });
    expect(r2.ok).toBe(false);
    expect(r2.message).toContain('did not respond');
  });
});

describe('generateWebhookSecret', () => {
  it('generates a strong unique secret', () => {
    const a = generateWebhookSecret();
    const b = generateWebhookSecret();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/); // 32 bytes, base64url
    expect(a).not.toBe(b);
  });
});

describe('resolveWacrmWebhookUrl', () => {
  it('prefers an explicit https NEXT_PUBLIC_SITE_URL', () => {
    const prev = process.env.NEXT_PUBLIC_SITE_URL;
    process.env.NEXT_PUBLIC_SITE_URL = 'https://crm.example.com/';
    try {
      const req = new Request('https://other.example.com/api/whatsapp/config');
      expect(resolveWacrmWebhookUrl(req)).toBe(
        'https://crm.example.com/api/whatsapp/wa-akg/webhook'
      );
    } finally {
      if (prev === undefined) delete process.env.NEXT_PUBLIC_SITE_URL;
      else process.env.NEXT_PUBLIC_SITE_URL = prev;
    }
  });

  it('ignores a localhost env and uses the request origin', () => {
    const prev = process.env.NEXT_PUBLIC_SITE_URL;
    process.env.NEXT_PUBLIC_SITE_URL = 'http://localhost:3000';
    try {
      const req = new Request('https://wacrm.example.com/api/whatsapp/config', {
        headers: { 'x-forwarded-host': 'wacrm.example.com' },
      });
      expect(resolveWacrmWebhookUrl(req)).toBe(
        'https://wacrm.example.com/api/whatsapp/wa-akg/webhook'
      );
    } finally {
      if (prev === undefined) delete process.env.NEXT_PUBLIC_SITE_URL;
      else process.env.NEXT_PUBLIC_SITE_URL = prev;
    }
  });
});

describe('ensureGatewayWebhook', () => {
  const webhookUrl = 'https://crm.example.com/api/whatsapp/wa-akg/webhook';
  const hookArgs = { ...args, webhookUrl, webhookSecret: 's3cret-value' };

  function routedFetch(handlers: {
    list: unknown;
    onWrite?: (
      method: string,
      url: string,
      body: unknown
    ) => { status?: number; json?: unknown };
  }) {
    const calls: { method: string; url: string; body: unknown }[] = [];
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url: String(url), body });
      const r =
        method === 'GET'
          ? { status: 200, json: handlers.list }
          : (handlers.onWrite?.(method, String(url), body) ?? {
              status: 200,
              json: { status: true, data: { id: 'wh1' } },
            });
      return {
        status: r.status ?? 200,
        ok: (r.status ?? 200) < 300,
        json: async () => r.json,
        text: async () => JSON.stringify(r.json ?? null),
      };
    }) as unknown as typeof fetch;
    return { fetchFn, calls };
  }

  it('creates the webhook when none points at this wacrm', async () => {
    const { fetchFn, calls } = routedFetch({
      list: {
        status: true,
        data: [
          {
            id: 'other',
            url: 'https://elsewhere.example.com/hook',
            events: ['*'],
            isActive: true,
            secret: 'x',
          },
        ],
      },
    });
    const r = await ensureGatewayWebhook({ ...hookArgs, fetchFn });
    expect(r).toMatchObject({ registered: true, action: 'created' });
    expect(calls.map((c) => c.method)).toEqual(['GET', 'POST']);
    expect(calls[0].url).toBe('https://gw.example.com/api/webhooks/Testewacrm');
    expect(calls[1].body).toEqual({
      name: 'wacrm',
      url: webhookUrl,
      secret: 's3cret-value',
      events: [...WA_AKG_WEBHOOK_EVENTS],
      isActive: true,
    });
  });

  it('updates secret/events when one already points at this wacrm', async () => {
    const { fetchFn, calls } = routedFetch({
      list: {
        status: true,
        data: [
          {
            id: 'wh9',
            url: webhookUrl,
            events: ['message.received'],
            isActive: true,
            secret: 'old-secret',
          },
        ],
      },
    });
    const r = await ensureGatewayWebhook({ ...hookArgs, fetchFn });
    expect(r).toMatchObject({ registered: true, action: 'updated' });
    expect(calls.map((c) => c.method)).toEqual(['GET', 'PUT']);
    expect(calls[1].url).toBe(
      'https://gw.example.com/api/webhooks/Testewacrm/wh9'
    );
    expect((calls[1].body as { secret: string }).secret).toBe('s3cret-value');
  });

  it('does not duplicate or rewrite on a repeated save that already matches', async () => {
    const { fetchFn, calls } = routedFetch({
      list: {
        status: true,
        data: [
          {
            id: 'wh9',
            url: webhookUrl,
            events: [...WA_AKG_WEBHOOK_EVENTS],
            isActive: true,
            secret: 's3cret-value',
          },
        ],
      },
    });
    const r = await ensureGatewayWebhook({ ...hookArgs, fetchFn });
    expect(r).toMatchObject({ registered: true, action: 'unchanged' });
    expect(calls.map((c) => c.method)).toEqual(['GET']);
  });

  it('reports registration failure without echoing key or secret', async () => {
    const { fetchFn } = routedFetch({
      list: { status: true, data: [] },
      onWrite: () => ({
        status: 500,
        json: { status: false, message: 'boom s3cret-value wag_secret' },
      }),
    });
    const r = await ensureGatewayWebhook({ ...hookArgs, fetchFn });
    expect(r.registered).toBe(false);
    expect(r.message).toContain('HTTP 500');
    expect(r.message).not.toContain('s3cret-value');
    expect(r.message).not.toContain('wag_secret');
  });

  it('maps a rejected key on listing to a clear message', async () => {
    const fetchFn = fakeFetch({ status: 401, json: {} });
    const r = await ensureGatewayWebhook({ ...hookArgs, fetchFn });
    expect(r.registered).toBe(false);
    expect(r.message).toContain('rejected the API key');
    expect(r.message).not.toContain('wag_secret');
  });
});

describe('checkGatewayWebhook', () => {
  const webhookUrl = 'https://crm.example.com/api/whatsapp/wa-akg/webhook';

  it('reports missing, mismatched and registered states', async () => {
    const missing = await checkGatewayWebhook({
      ...args,
      webhookUrl,
      fetchFn: fakeFetch({ json: { status: true, data: [] } }),
    });
    expect(missing.registered).toBe(false);
    expect(missing.message).toContain('Save Configuration');

    const mismatch = await checkGatewayWebhook({
      ...args,
      webhookUrl,
      webhookSecret: 's3cret-value',
      fetchFn: fakeFetch({
        json: {
          status: true,
          data: [
            {
              id: 'wh9',
              url: webhookUrl,
              events: [...WA_AKG_WEBHOOK_EVENTS],
              isActive: true,
              secret: 'other',
            },
          ],
        },
      }),
    });
    expect(mismatch.registered).toBe(false);
    expect(mismatch.message).not.toContain('s3cret-value');

    const ok = await checkGatewayWebhook({
      ...args,
      webhookUrl,
      webhookSecret: 's3cret-value',
      fetchFn: fakeFetch({
        json: {
          status: true,
          data: [
            {
              id: 'wh9',
              url: webhookUrl,
              events: [...WA_AKG_WEBHOOK_EVENTS],
              isActive: true,
              secret: 's3cret-value',
            },
          ],
        },
      }),
    });
    expect(ok.registered).toBe(true);
  });
});

describe('validateGatewayAccess', () => {
  it('accepts url + key without a session id', () => {
    const r = validateGatewayAccess({
      gateway_url: 'https://gw.example.com/',
      gateway_api_key: ' wag_secret ',
    });
    expect(r).toEqual({
      ok: true,
      value: {
        gatewayUrl: 'https://gw.example.com',
        gatewayApiKey: 'wag_secret',
      },
    });
  });

  it('requires url and key unless a key is saved', () => {
    expect(validateGatewayAccess({}).ok).toBe(false);
    expect(
      validateGatewayAccess(
        { gateway_url: 'https://gw.example.com' },
        { hasSavedApiKey: true }
      ).ok
    ).toBe(true);
  });
});

describe('generateGatewaySessionId', () => {
  it('slugs the name (accents stripped) plus a random suffix', () => {
    const id = generateGatewaySessionId('Loja Centro — São Paulo!');
    expect(id).toMatch(/^loja-centro-sao-paulo-[a-z0-9]{6}$/);
  });

  it('falls back to "session" and does not repeat', () => {
    expect(generateGatewaySessionId('!!!')).toMatch(/^session-[a-z0-9]{6}$/);
    const ids = new Set(
      Array.from({ length: 50 }, () => generateGatewaySessionId('Loja'))
    );
    expect(ids.size).toBe(50);
  });
});

function sequenceFetch(responses: { status?: number; json?: unknown }[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchFn = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = responses[Math.min(calls.length - 1, responses.length - 1)];
    return {
      status: r.status ?? 200,
      ok: (r.status ?? 200) < 300,
      json: async () => r.json,
      text: async () => JSON.stringify(r.json ?? null),
    };
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}

describe('createGatewaySession', () => {
  const createArgs = {
    gatewayUrl: 'https://gw.example.com',
    gatewayApiKey: 'wag_secret',
    name: 'Loja Centro',
  };

  it('creates then starts the session, returning the generated id', async () => {
    const { fetchFn, calls } = sequenceFetch([
      { json: { status: true, data: { sessionId: 'x' } } },
      { json: { status: true } },
    ]);
    const r = await createGatewaySession({ ...createArgs, fetchFn });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.sessionId).toMatch(/^loja-centro-[a-z0-9]{6}$/);
    expect(calls[0].url).toBe('https://gw.example.com/api/sessions');
    expect(calls[0].init.method).toBe('POST');
    expect(JSON.parse(calls[0].init.body as string)).toEqual({
      name: 'Loja Centro',
      sessionId: r.sessionId,
    });
    expect(calls[1].url).toBe(
      `https://gw.example.com/api/sessions/${r.sessionId}/start`
    );
  });

  it('maps a rejected key without echoing it', async () => {
    const { fetchFn } = sequenceFetch([
      { status: 401, json: { error: 'wag_secret invalid' } },
    ]);
    const r = await createGatewaySession({ ...createArgs, fetchFn });
    expect(r.ok).toBe(false);
    expect(r.message).toContain('rejected the API key');
    expect(r.message).not.toContain('wag_secret');
  });

  it('keeps the sessionId when start fails after creation', async () => {
    const { fetchFn } = sequenceFetch([
      { json: { status: true } },
      { status: 500, json: {} },
    ]);
    const r = await createGatewaySession({ ...createArgs, fetchFn });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.sessionId).toMatch(/^loja-centro-[a-z0-9]{6}$/);
  });

  it('rejects an empty name without calling the gateway', async () => {
    const { fetchFn, calls } = sequenceFetch([{ json: {} }]);
    const r = await createGatewaySession({
      ...createArgs,
      name: '  ',
      fetchFn,
    });
    expect(r.ok).toBe(false);
    expect(calls).toHaveLength(0);
  });
});

describe('getGatewaySessionQr', () => {
  it('returns the QR image when available', async () => {
    const { fetchFn, calls } = sequenceFetch([
      {
        json: { success: true, qr: 'raw', base64: 'data:image/png;base64,AAA' },
      },
    ]);
    const r = await getGatewaySessionQr({ ...args, fetchFn });
    expect(r).toMatchObject({
      status: 'qr',
      qrBase64: 'data:image/png;base64,AAA',
    });
    expect(calls[0].url).toBe(
      'https://gw.example.com/api/sessions/Testewacrm/qr'
    );
  });

  it('treats QR-not-ready as connecting, not an error', async () => {
    const { fetchFn } = sequenceFetch([
      { status: 404, json: { error: 'QR code not available', qr: null } },
      { json: { data: [{ sessionId: 'Testewacrm', status: 'CONNECTING' }] } },
    ]);
    const r = await getGatewaySessionQr({ ...args, fetchFn });
    expect(r.status).toBe('connecting');
  });

  it('reports connected once paired (QR endpoint 400s)', async () => {
    const { fetchFn } = sequenceFetch([
      { status: 400, json: { error: 'Already connected', connected: true } },
      { json: { data: [{ sessionId: 'Testewacrm', status: 'CONNECTED' }] } },
    ]);
    const r = await getGatewaySessionQr({ ...args, fetchFn });
    expect(r.status).toBe('connected');
  });

  it('maps a rejected key to error without echoing it', async () => {
    const { fetchFn } = sequenceFetch([{ status: 403, json: {} }]);
    const r = await getGatewaySessionQr({ ...args, fetchFn });
    expect(r.status).toBe('error');
    expect(r.message).toContain('rejected the API key');
    expect(r.message).not.toContain('wag_secret');
  });
});

describe('setGatewaySessionRunning', () => {
  it('posts start/stop to the action endpoint', async () => {
    const { fetchFn, calls } = sequenceFetch([{ json: { status: true } }]);
    const r = await setGatewaySessionRunning({
      ...args,
      running: false,
      fetchFn,
    });
    expect(r.ok).toBe(true);
    expect(calls[0].url).toBe(
      'https://gw.example.com/api/sessions/Testewacrm/stop'
    );
  });
});
