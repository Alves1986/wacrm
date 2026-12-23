import { describe, expect, it } from 'vitest';
import {
  assertBroadcastSupported,
  BroadcastUnsupportedOnQrError,
  getWhatsAppProvider,
} from './provider';
import { encrypt } from './encryption';

const metaConfig = {
  provider: 'meta',
  phone_number_id: 'pn-1',
  access_token: encrypt('meta-token'),
};

const qrConfig = {
  provider: 'wa_akg',
  phone_number_id: null,
  access_token: null,
  gateway_url: 'https://gateway.example.com',
  gateway_session_id: 'Testewacrm',
  gateway_api_key: encrypt('gateway-key'),
};

describe('getWhatsAppProvider', () => {
  it('resolves meta (explicit or via column DEFAULT) to the Meta provider', () => {
    expect(getWhatsAppProvider(metaConfig).name).toBe('meta');
    expect(getWhatsAppProvider({ ...metaConfig, provider: null }).name).toBe(
      'meta'
    );
    const { provider: _provider, ...noProvider } = metaConfig;
    expect(getWhatsAppProvider(noProvider).name).toBe('meta');
  });

  it('fails loudly for meta without phone_number_id/access_token', () => {
    expect(() => getWhatsAppProvider()).toThrow(/not fully configured/);
    expect(() => getWhatsAppProvider(null)).toThrow(/not fully configured/);
    expect(() =>
      getWhatsAppProvider({ provider: 'meta', phone_number_id: 'pn-1' })
    ).toThrow(/not fully configured/);
    expect(() =>
      getWhatsAppProvider({
        provider: 'meta',
        phone_number_id: null,
        access_token: null,
      })
    ).toThrow(/not fully configured/);
  });

  it('resolves wa_akg without touching Meta credentials (NULL token)', () => {
    expect(getWhatsAppProvider(qrConfig).name).toBe('wa_akg');
  });

  it('fails loudly for wa_akg without full gateway config', () => {
    expect(() => getWhatsAppProvider({ provider: 'wa_akg' })).toThrow(
      /gateway is not fully configured/
    );
    expect(() =>
      getWhatsAppProvider({
        provider: 'wa_akg',
        gateway_url: 'https://gateway.example.com',
        gateway_session_id: 'Testewacrm',
      })
    ).toThrow(/gateway is not fully configured/);
  });

  it('fails loudly when a saved secret cannot be decrypted', () => {
    expect(() =>
      getWhatsAppProvider({ ...metaConfig, access_token: 'not-ciphertext' })
    ).toThrow(/could not be decrypted/);
    expect(() =>
      getWhatsAppProvider({ ...qrConfig, gateway_api_key: 'not-ciphertext' })
    ).toThrow(/could not be decrypted/);
  });

  it('fails loudly for an unknown provider', () => {
    expect(() =>
      getWhatsAppProvider({ ...metaConfig, provider: 'carrier-pigeon' })
    ).toThrow(/Unknown WhatsApp provider/);
  });
});

describe('assertBroadcastSupported', () => {
  it('allows meta and blocks wa_akg with a typed 400 before any send', () => {
    expect(() => assertBroadcastSupported(metaConfig)).not.toThrow();
    expect(() => assertBroadcastSupported({ provider: null })).not.toThrow();
    try {
      assertBroadcastSupported(qrConfig);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(BroadcastUnsupportedOnQrError);
      expect((err as BroadcastUnsupportedOnQrError).status).toBe(400);
      expect((err as Error).message).toMatch(/not supported on the QR/);
    }
  });
});
