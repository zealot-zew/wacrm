import crypto from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Tenant } from '@/lib/tenant/config'
import { runInTenant } from '@/lib/tenant/context'

// The owner lookup is the only database call: phone_owner by (account_id, phone).
const owners = new Map<string, string>()
const lookup = vi.fn()
vi.mock('@/lib/supabase/admin', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => ({
      select: () => ({
        eq: (_c1: string, accountId: string) => ({
          eq: (_c2: string, phone: string) => ({
            maybeSingle: async () => {
              lookup(table, accountId, phone)
              const email = owners.get(`${accountId}:${phone}`)
              return { data: email ? { agent_email: email } : null, error: null }
            },
          }),
        }),
      }),
    }),
  }),
}))

const { chatMessagePreview, notifyChatOwner } = await import('./notify')

const PARENTS: Tenant = { id: 'parents', schema: 'parents_wacrm', hosts: [], embedSecret: 'secret-parents' }
const message = {
  accountId: 'acct-1',
  conversationId: '8d3a7a1e-2a4b-4c55-9d2e-0f6f3b1a2c3d',
  phone: '919876543210',
  contactName: 'Ravi Kumar',
  type: 'text',
  text: 'Is the nanny coming tomorrow?',
}

describe('chatMessagePreview', () => {
  it('shows text as is and media like WhatsApp does', () => {
    expect(chatMessagePreview('text', 'hello')).toBe('hello')
    expect(chatMessagePreview('image', null)).toBe('📷 Photo')
    expect(chatMessagePreview('image', 'her ID card')).toBe('📷 her ID card')
    expect(chatMessagePreview('video', null)).toBe('🎥 Video')
    expect(chatMessagePreview('document', 'invoice.pdf')).toBe('📄 invoice.pdf')
    expect(chatMessagePreview('audio', null, true)).toBe('🎤 Voice message')
    expect(chatMessagePreview('audio', null)).toBe('🎵 Audio')
    expect(chatMessagePreview('sticker', null)).toBe('💟 Sticker')
    expect(chatMessagePreview('location', '12.9,77.6')).toBe('📍 Location')
    expect(chatMessagePreview('interactive', 'Yes, confirm')).toBe('Yes, confirm')
    expect(chatMessagePreview('text', '  ')).toBe('New message')
  })
})

describe('notifyChatOwner', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    owners.clear()
    lookup.mockClear()
    fetchMock.mockReset().mockResolvedValue({ ok: true, status: 200 })
    vi.stubGlobal('fetch', fetchMock)
    vi.stubEnv('GATEWAY_URL', 'https://gateway.test')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  const sentToken = () => {
    const [url, init] = fetchMock.mock.calls[0]
    const body = JSON.parse(init.body)
    return { url, body, payload: JSON.parse(Buffer.from(body.token.split('.')[1], 'base64url').toString()) }
  }

  it("sends the owner's email and the message, signed with the tenant's secret", async () => {
    owners.set('acct-1:919876543210', 'meera@upc.test')
    await runInTenant(PARENTS, () => notifyChatOwner(message))

    const { url, body, payload } = sentToken()
    expect(url).toBe('https://gateway.test/api/waba-chat/notify')
    expect(body.account).toBe('parents')
    // Same check the gateway runs: HS256 over `header.payload` with this tenant's secret.
    const [head, claims, signature] = body.token.split('.')
    expect(JSON.parse(Buffer.from(head, 'base64url').toString()).alg).toBe('HS256')
    expect(signature).toBe(crypto.createHmac('sha256', 'secret-parents').update(`${head}.${claims}`).digest('base64url'))
    expect(payload).toMatchObject({
      tenant: 'parents',
      agentEmail: 'meera@upc.test',
      phone: '919876543210',
      conversationId: message.conversationId,
      contactName: 'Ravi Kumar',
      preview: 'Is the nanny coming tomorrow?',
    })
    expect(payload.exp).toBeGreaterThan(Date.now() / 1000)
  })

  it('names an unnamed contact by its number and shortens a long message', async () => {
    owners.set('acct-1:919876543210', 'meera@upc.test')
    await runInTenant(PARENTS, () =>
      notifyChatOwner({ ...message, contactName: null, text: 'x'.repeat(500) })
    )
    const { payload } = sentToken()
    expect(payload.contactName).toBe('+919876543210')
    expect(Array.from(payload.preview as string)).toHaveLength(200)
  })

  it('sends nothing for a chat nobody owns', async () => {
    await runInTenant(PARENTS, () => notifyChatOwner(message))
    expect(lookup).toHaveBeenCalledWith('phone_owner', 'acct-1', '919876543210')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('does nothing without GATEWAY_URL, a phone or a secret', async () => {
    owners.set('acct-1:919876543210', 'meera@upc.test')
    vi.stubEnv('GATEWAY_URL', '')
    await runInTenant(PARENTS, () => notifyChatOwner(message))
    vi.stubEnv('GATEWAY_URL', 'https://gateway.test')
    await runInTenant(PARENTS, () => notifyChatOwner({ ...message, phone: '' }))
    vi.stubEnv('EMBED_SHARED_SECRET', '')
    await runInTenant({ ...PARENTS, embedSecret: undefined }, () => notifyChatOwner(message))
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('never throws when the gateway fails', async () => {
    owners.set('acct-1:919876543210', 'meera@upc.test')
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    fetchMock.mockRejectedValueOnce(new Error('timeout'))
    await expect(runInTenant(PARENTS, () => notifyChatOwner(message))).resolves.toBeUndefined()
    fetchMock.mockResolvedValueOnce({ ok: false, status: 401 })
    await expect(runInTenant(PARENTS, () => notifyChatOwner(message))).resolves.toBeUndefined()
    expect(error).toHaveBeenCalledTimes(2)
    error.mockRestore()
  })
})
