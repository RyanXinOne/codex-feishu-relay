// Preloaded only by isolated onboarding tests. No network, account or Feishu token.
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { pathToFileURL } from 'node:url'

const fixture = pathToFileURL(import.meta.filename).href
registerHooks({
  resolve(name, context, next) {
    return name === '@larksuiteoapi/node-sdk' ? { url: fixture, shortCircuit: true } : next(name, context)
  },
})

export class Client {
  async request({ method, url }: { method: string; url: string }) {
    assert.equal(method, 'GET')
    assert.equal(url, '/open-apis/bot/v3/info')
    return { code: 0, bot: { app_name: '测试机器人', open_id: 'ou_setup' } }
  }
}
type Handler = (data: unknown) => Promise<void>
export class EventDispatcher {
  register(handlers: Record<string, Handler>) {
    return handlers
  }
}
export class WSClient {
  ready: () => void
  constructor(options: { onReady: () => void }) {
    this.ready = options.onReady
  }
  async start({ eventDispatcher }: { eventDispatcher: Record<string, Handler> }) {
    this.ready?.()
    if (!this.ready) return
    const send = eventDispatcher['im.message.receive_v1']
    for (const open_id of ['ou_other', 'ou_setup']) {
      await send({
        app_id: 'cli_setup',
        tenant_key: open_id === 'ou_setup' ? 'tenant_fixture' : 'wrong',
        message: {
          message_id: 'om_1',
          chat_id: 'oc_team',
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: '@_user_1 /relay-id' }),
          mentions: [{ key: '@_user_1', id: { open_id } }],
        },
      })
    }
  }
  close() {}
  getConnectionStatus() {
    return { state: 'connected' }
  }
}
