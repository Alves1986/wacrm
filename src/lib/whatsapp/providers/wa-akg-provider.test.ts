import { describe, expect, it, vi } from 'vitest';
import {
  createWaAkgProvider,
  UnsupportedOnQrProviderError,
} from './wa-akg-provider';

const base = {
  gatewayUrl: 'https://gateway.example.com/',
  gatewaySessionId: 'Testewacrm',
  gatewayApiKey: 'secret-key',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function sentResponse(id = 'BAILEYS-ID-1') {
  return jsonResponse({
    status: true,
    message: 'Message sent successfully',
    data: {
      key: { id, remoteJid: '5541999999999@s.whatsapp.net', fromMe: true },
    },
  });
}

const textArgs = {
  to: '+55 (41) 99999-9999',
  text: 'oi',
};

describe('createWaAkgProvider config', () => {
  it('rejects incomplete gateway config', () => {
    expect(() =>
      createWaAkgProvider({ ...base, gatewayUrl: 'not a url' })
    ).toThrow(/gateway_url/);
    expect(() =>
      createWaAkgProvider({ ...base, gatewaySessionId: ' ' })
    ).toThrow(/gateway_session_id/);
    expect(() => createWaAkgProvider({ ...base, gatewayApiKey: '' })).toThrow(
      /gateway_api_key/
    );
  });
});

describe('wa_akg sendText', () => {
  it('posts to /send with JID, X-API-Key and returns data.key.id', async () => {
    const fetchFn = vi.fn(async () => sentResponse());
    const provider = createWaAkgProvider({ ...base, fetchFn });
    const result = await provider.sendText(textArgs);

    expect(result).toEqual({ messageId: 'BAILEYS-ID-1' });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe(
      'https://gateway.example.com/api/messages/Testewacrm/' +
        '5541999999999%40s.whatsapp.net/send'
    );
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['X-API-Key']).toBe(
      'secret-key'
    );
    expect(JSON.parse(init.body as string)).toEqual({ message: { text: 'oi' } });
  });

  it('passes quotedMessageId for replies', async () => {
    const fetchFn = vi.fn(async () => sentResponse());
    const provider = createWaAkgProvider({ ...base, fetchFn });
    await provider.sendText({ ...textArgs, contextMessageId: 'ORIGINAL-ID' });
    const init = (fetchFn.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(JSON.parse(init.body as string)).toEqual({
      message: { text: 'oi' },
      quotedMessageId: 'ORIGINAL-ID',
    });
  });

  it('fails loudly when the gateway returns no message id', async () => {
    const fetchFn = vi.fn(async () => jsonResponse({ status: true, data: {} }));
    const provider = createWaAkgProvider({ ...base, fetchFn });
    await expect(provider.sendText(textArgs)).rejects.toThrow(/no message id/);
  });
});

describe('wa_akg recipient addressing', () => {
  it('refuses a BSUID instead of sanitizing it into a wrong JID', async () => {
    const fetchFn = vi.fn(async () => sentResponse());
    const provider = createWaAkgProvider({ ...base, fetchFn });
    await expect(
      provider.sendText({ ...textArgs, to: 'US.13491208655302741918' })
    ).rejects.toThrow(/no phone number/);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe('wa_akg sendMedia', () => {
  const mediaArgs = {
    to: '5541999999999',
    accountId: 'acct-1',
    kind: 'image' as const,
    link: 'https://cdn.example.com/foto.png',
    caption: 'legenda',
  };

  it('downloads the link and uploads multipart file/type/caption', async () => {
    const fetchFn = vi.fn(async () => sentResponse('MEDIA-ID'));
    const downloadMediaFn = vi.fn(async () => ({
      buffer: new Uint8Array([1, 2, 3]).buffer as ArrayBuffer,
      mime: 'image/png',
      filename: 'foto.png',
    }));
    const provider = createWaAkgProvider({ ...base, fetchFn, downloadMediaFn });
    const result = await provider.sendMedia(mediaArgs);

    expect(result).toEqual({ messageId: 'MEDIA-ID' });
    expect(downloadMediaFn).toHaveBeenCalledWith(
      expect.objectContaining({ link: mediaArgs.link, accountId: 'acct-1' })
    );
    const [url, init] = fetchFn.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toContain('/media');
    const form = init.body as FormData;
    expect(form.get('type')).toBe('image');
    expect(form.get('caption')).toBe('legenda');
    const file = form.get('file') as File;
    expect(file.name).toBe('foto.png');
    expect(file.type).toBe('image/png');
  });

  it('sends media without the quote when replying (gateway has no quoted media)', async () => {
    const fetchFn = vi.fn(async () => sentResponse('MEDIA-ID'));
    const provider = createWaAkgProvider({
      ...base,
      fetchFn,
      downloadMediaFn: async () => ({
        buffer: new Uint8Array([1]).buffer as ArrayBuffer,
        mime: 'image/png',
        filename: 'foto.png',
      }),
    });
    const result = await provider.sendMedia({
      ...mediaArgs,
      contextMessageId: 'ORIGINAL-ID',
    });
    expect(result).toEqual({ messageId: 'MEDIA-ID' });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('does not call the gateway when the media download fails', async () => {
    const fetchFn = vi.fn(async () => sentResponse());
    const provider = createWaAkgProvider({
      ...base,
      fetchFn,
      downloadMediaFn: async () => {
        throw new Error(
          'Could not download the media file to send via the gateway (HTTP 404). Message was not sent.'
        );
      },
    });
    await expect(provider.sendMedia(mediaArgs)).rejects.toThrow(
      /Could not download/
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('rejects media over the 25 MB gateway cap before calling the gateway', async () => {
    const fetchFn = vi.fn(async () => sentResponse());
    const provider = createWaAkgProvider({
      ...base,
      fetchFn,
      downloadMediaFn: async () => ({
        buffer: new ArrayBuffer(25 * 1024 * 1024 + 1),
        mime: 'video/mp4',
        filename: 'big.mp4',
      }),
    });
    await expect(
      provider.sendMedia({ ...mediaArgs, kind: 'video' })
    ).rejects.toThrow(/larger than 25 MB/);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe('wa_akg sendReaction', () => {
  it('posts emoji to the react route and returns the target id', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse({ success: true, message: 'Reaction sent' })
    );
    const provider = createWaAkgProvider({ ...base, fetchFn });
    const result = await provider.sendReaction({
      to: '5541999999999',
      targetMessageId: 'TARGET-ID',
      emoji: '👍',
    });
    expect(result).toEqual({ messageId: 'TARGET-ID' });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toContain('/TARGET-ID/react');
    expect(JSON.parse(init.body as string)).toEqual({ emoji: '👍' });
  });
});

describe('wa_akg unsupported features', () => {
  it('rejects template/buttons/list with a typed clear error', async () => {
    const provider = createWaAkgProvider({
      ...base,
      fetchFn: vi.fn(async () => sentResponse()),
    });
    await expect(
      provider.sendTemplate({
        to: '5541999999999',
        accountId: 'acct-1',
        templateName: 'hello',
      })
    ).rejects.toBeInstanceOf(UnsupportedOnQrProviderError);
    await expect(
      provider.sendInteractiveButtons({
        to: '5541999999999',
        bodyText: 'escolhe',
        buttons: [{ id: 'a', title: 'A' }],
      })
    ).rejects.toThrow(/not supported on the QR/);
    await expect(
      provider.sendInteractiveList({
        to: '5541999999999',
        bodyText: 'escolhe',
        buttonLabel: 'abrir',
        sections: [{ title: 's', rows: [{ id: 'a', title: 'A' }] }],
      })
    ).rejects.toThrow(/not supported on the QR/);
  });
});

describe('wa_akg gateway errors', () => {
  it('maps 401 to a rejected-key error without leaking the key', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse({ status: false, error: 'Unauthorized' }, 401)
    );
    const provider = createWaAkgProvider({ ...base, fetchFn });
    const err = (await provider
      .sendText(textArgs)
      .catch((e: Error) => e)) as Error;
    expect(err.message).toMatch(/rejected the API key/);
    expect(err.message).not.toContain('secret-key');
  });

  it('maps disconnected session (500/503) to a reconnect error', async () => {
    for (const [status, body] of [
      [
        500,
        {
          status: false,
          error: 'WhatsApp session is disconnected or not found',
        },
      ],
      [503, { status: false, error: 'Session not ready' }],
    ] as const) {
      const fetchFn = vi.fn(async () => jsonResponse(body, status));
      const provider = createWaAkgProvider({ ...base, fetchFn });
      await expect(provider.sendText(textArgs)).rejects.toThrow(
        /disconnected on the gateway/
      );
    }
  });

  it('maps 403 to a session-access error', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse({ status: false, error: 'Forbidden' }, 403)
    );
    const provider = createWaAkgProvider({ ...base, fetchFn });
    await expect(provider.sendText(textArgs)).rejects.toThrow(
      /cannot access session/
    );
  });

  it('treats HTTP 200 with status:false as failure, never false success', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse({ status: false, error: 'boom' }, 200)
    );
    const provider = createWaAkgProvider({ ...base, fetchFn });
    await expect(provider.sendText(textArgs)).rejects.toThrow(
      /gateway error \(HTTP 200\).*boom/
    );
  });

  it('maps timeout and network failure to not-sent errors', async () => {
    const timeoutFn = vi.fn(async () => {
      const e = new Error('timed out');
      e.name = 'TimeoutError';
      throw e;
    });
    await expect(
      createWaAkgProvider({ ...base, fetchFn: timeoutFn }).sendText(textArgs)
    ).rejects.toThrow(/did not respond within 15s/);

    const downFn = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    await expect(
      createWaAkgProvider({ ...base, fetchFn: downFn }).sendText(textArgs)
    ).rejects.toThrow(/Could not reach the WhatsApp gateway/);
  });
});
