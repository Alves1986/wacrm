import { describe, expect, it, vi } from 'vitest'
import { transferGatewayMedia } from './wa-akg-media'
import type { MirrorStorage } from './mirror-inbound-media'

const ACCOUNT = '11111111-2222-3333-4444-555555555555'

function fakeStorage(error: { message: string } | null = null) {
  const uploads: { bucket: string; path: string; contentType: string }[] = []
  const storage: MirrorStorage = {
    from: (bucket) => ({
      upload: async (path, _body, options) => {
        uploads.push({ bucket, path, contentType: options.contentType })
        return { error }
      },
    }),
  }
  return { storage, uploads }
}

const base = {
  accountId: ACCOUNT,
  gatewayUrl: 'https://gw.example.com',
  gatewayApiKey: 'chave-do-gateway',
  mediaPath: '/api/media/Testewacrm-IMG1.jpg',
  providerMessageId: 'IMG1',
}

describe('transferGatewayMedia', () => {
  it('downloads with the API key and stores in the private bucket behind the proxy URL', async () => {
    const { storage, uploads } = fakeStorage()
    const fetchFn = vi.fn(async () =>
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'content-type': 'image/jpeg' },
      }),
    ) as unknown as typeof fetch

    const out = await transferGatewayMedia({ ...base, storage, fetchFn })

    expect(fetchFn).toHaveBeenCalledWith(
      'https://gw.example.com/api/media/Testewacrm-IMG1.jpg',
      expect.objectContaining({
        headers: { 'X-API-Key': 'chave-do-gateway' },
        redirect: 'error',
      }),
    )
    expect(uploads).toEqual([
      {
        bucket: 'chat-media',
        path: `account-${ACCOUNT}/wa-akg/IMG1.jpg`,
        contentType: 'image/jpeg',
      },
    ])
    // Private model (migration 069): authorised proxy route, never a
    // public Storage URL.
    expect(out).toEqual({
      mediaUrl: `/api/media/chat-media/account-${ACCOUNT}/wa-akg/IMG1.jpg`,
      mediaType: 'image/jpeg',
    })
  })

  it('refuses a non-relative media path without fetching (SSRF / key leak)', async () => {
    const { storage, uploads } = fakeStorage()
    const fetchFn = vi.fn() as unknown as typeof fetch

    const out = await transferGatewayMedia({
      ...base,
      storage,
      fetchFn,
      mediaPath: 'https://169.254.169.254/latest/meta-data/',
    })

    expect(out).toBeNull()
    expect(fetchFn).not.toHaveBeenCalled()
    expect(uploads).toHaveLength(0)
  })

  it('returns null on HTTP failure so ingestion proceeds without media', async () => {
    const { storage } = fakeStorage()
    const fetchFn = vi.fn(async () =>
      new Response('nope', { status: 404 }),
    ) as unknown as typeof fetch

    expect(await transferGatewayMedia({ ...base, storage, fetchFn })).toBeNull()
  })

  it('caps the streamed body at the bucket limit', async () => {
    const { storage, uploads } = fakeStorage()
    const big = new Uint8Array(16 * 1024 * 1024 + 1)
    const fetchFn = vi.fn(async () =>
      new Response(big, {
        status: 200,
        headers: { 'content-type': 'video/mp4' },
      }),
    ) as unknown as typeof fetch

    expect(await transferGatewayMedia({ ...base, storage, fetchFn })).toBeNull()
    expect(uploads).toHaveLength(0)
  })

  it('returns null when the bucket rejects the upload (e.g. MIME allow-list)', async () => {
    const { storage } = fakeStorage({ message: 'mime type not allowed' })
    const fetchFn = vi.fn(async () =>
      new Response(new Uint8Array([1]), {
        status: 200,
        headers: { 'content-type': 'application/x-msdownload' },
      }),
    ) as unknown as typeof fetch

    expect(await transferGatewayMedia({ ...base, storage, fetchFn })).toBeNull()
  })

  it('normalises audio/ogg; codecs=opus to the bucket MIME', async () => {
    const { storage, uploads } = fakeStorage()
    const fetchFn = vi.fn(async () =>
      new Response(new Uint8Array([1, 2]), {
        status: 200,
        headers: { 'content-type': 'audio/ogg; codecs=opus' },
      }),
    ) as unknown as typeof fetch

    const out = await transferGatewayMedia({
      ...base,
      storage,
      fetchFn,
      mediaPath: '/api/media/voice.ogg',
      providerMessageId: 'AUD1',
    })

    expect(out?.mediaType).toBe('audio/ogg')
    expect(uploads[0].path).toBe(`account-${ACCOUNT}/wa-akg/AUD1.ogg`)
  })
})
