import { chromium } from 'playwright-core'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { createServer, type AddressInfo } from 'node:net'
import assert from 'node:assert/strict'
import { testApp as createApp, envelope, Demo } from '../fixtures.ts'
import { version } from '../../src/local.ts'

const home = mkdtempSync(join(tmpdir(), 'relay-ui-'))
const probe = createServer()
probe.listen(0, '127.0.0.1')
await once(probe, 'listening')
const port = (probe.address() as AddressInfo).port
await new Promise<void>((resolve) => probe.close(() => resolve()))
const app = createApp({ port, dir: home })
app.server.listen(port, '127.0.0.1')
const browser = await chromium.launch({ channel: 'chrome' })
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.setDefaultTimeout(8500)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const close = () => button('关闭').click()
  const fit = async () =>
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      true
    )
  await page.goto('http://127.0.0.1:' + port)
  await page.getByText('本机管理登录').waitFor()
  await page.getByLabel('选择管理凭证文件').setInputFiles(app.adminFile)
  await page.locator('.diagram').waitFor()
  await fit()
  assert.equal(await page.locator('aside .version').innerText(), 'v' + version)
  const checkModels = async () => {
    const lines = page.locator('.session-label .model-line')
    assert.deepEqual(await lines.locator('span:first-child').allTextContents(), [
      'gpt-5.5',
      'gpt-5.4-mini',
      'gpt-5.4',
    ])
    assert.deepEqual(await lines.locator('.effort').allTextContents(), [
      '思考强度 高',
      '思考强度 中',
      '思考强度 极高',
    ])
  }
  await checkModels()
  assert.match(await page.locator('.diagram').innerText(), /群聊含全部话题/)
  assert.match(await page.locator('.diagram').innerText(), /指定话题/)
  const toggle = page.getByRole('switch', { name: '常驻独占' })
  assert.equal(await toggle.isChecked(), false)
  assert.equal(await page.locator('.diagram').getByText('已启用', { exact: true }).count(), 3)
  // Only render documentation with the temporary test database and inert adapter.
  if (process.argv.includes('--docs')) {
    await page.setViewportSize({ width: 1380, height: 800 })
    await page.screenshot({ path: 'docs/console.png', animations: 'disabled', fullPage: true })
    await page.setViewportSize({ width: 1440, height: 1000 })
  }
  await button('列表视图').click()
  await checkModels()
  await page.locator('.link-card').first().click()
  await page.locator('dialog').getByText('高（high）', { exact: true }).waitFor()
  app.sessionModels.set('demo-checkout', { model: 'gpt-5.4', reasoningEffort: 'max' })
  await page.locator('dialog').getByText('最高（max）', { exact: true }).waitFor()
  await close()
  await page.locator('.link-card').first().getByText('思考强度 最高', { exact: true }).waitFor()
  assert.equal('model' in app.bridge.store.links()[0].session, false)
  await button('连接图').click()
  console.log('UI: version, per-session model and effort, live updates in list and details OK')
  const pendingId = app.bridge.store.links()[0].id
  for (const approval of [false, true]) {
    const cancel = new AbortController()
    const pending = app.bridge.questions.ask(
      pendingId,
      { text: '仅飞书可见的问题', approval },
      cancel.signal,
      async () => 'om_prompt',
      async () => {}
    )
    await page.reload()
    const status = page.locator('.diagram .led').filter({ hasText: approval ? '待审批' : '待回答' })
    await status.waitFor()
    assert.doesNotMatch(await page.locator('body').innerText(), /仅飞书可见的问题/)
    await toggle.click()
    assert.ok(await button('开启常驻独占').isDisabled())
    await close()
    await status.click()
    await page
      .locator('dialog')
      .getByText(approval ? /等待原位置的真人审批/ : /等待飞书答复/)
      .waitFor()
    await close()
    cancel.abort()
    await pending
  }
  await page.reload()
  await page.locator('.diagram').waitFor()
  assert.doesNotMatch(await page.locator('body').innerText(), /任务|转交|同事的机器人/)
  assert.doesNotMatch(await page.locator('body').innerText(), /模拟|演示/)
  const discovery = page.locator('dialog .relay-id-help')
  const steps = discovery.locator('ol')
  const checkExample = async (botName: string) => {
    const example = discovery.locator('summary code')
    await example.waitFor()
    assert.equal(await example.innerText(), '@' + botName + ' /relay-id')
  }
  const checkGuide = async () => {
    await button('接入指南').click()
    await steps.waitFor()
    await checkExample('机器人')
    const guide = await page.locator('.guide').innerText()
    assert.match(guide, /全部话题共用群聊的 Codex 会话和权限/)
    assert.match(guide, /im:resource:upload/)
    assert.match(guide, /MP4 视频和文件上限 30 MB/)
    assert.match(guide, /@机器人 订单接口支持分页吗？/)
    for (const bot of app.bridge.bots) assert.ok(!guide.includes(bot.name))
    assert.match(guide, /不会在飞书回复、启动 Codex 或自动绑定/)
    assert.match(guide, /已暂停的绑定会忽略/)
    await close()
  }
  await checkGuide()
  // A guide has no selected bot, even when only one bot is configured.
  const otherBots = app.bridge.bots.splice(1)
  try {
    await page.reload()
    await checkGuide()
  } finally {
    app.bridge.bots.push(...otherBots)
  }
  await page.reload()
  await page.locator('.diagram').waitFor()
  // Discover a group without touching configuration. Joining alone must not bind it.
  const transport = app.bridge.transport as Demo
  const configured = transport.joinedRooms.bind(transport)
  let joined = false
  transport.joinedRooms = async (bot) => {
    const items = await configured(bot)
    if (joined && bot === app.bridge.bots[0])
      items.push({ name: '飞书新增群', chatId: 'oc_new' }, { name: '飞书新增群', chatId: 'oc_another' })
    return items
  }
  await button('新建绑定').click()
  const botField = page.getByLabel('本机机器人', { exact: true })
  const roomField = page.getByLabel('飞书群', { exact: true })
  await botField.selectOption({ label: '后端助手' })
  await page.getByText('已加入 3 个群').waitFor()
  assert.equal(await roomField.locator('option[value="oc_new"]').count(), 0)
  joined = true
  await button('刷新群列表').click()
  await page.getByText('已加入 5 个群').waitFor()
  await button('搜索群聊').click()
  const search = page.getByLabel('搜索群名或群 ID')
  await search.fill('新增群')
  assert.equal(await roomField.locator('option').count(), 3)
  await search.fill('oc_new')
  await roomField.selectOption('oc_new')
  assert.match(await roomField.innerText(), /飞书新增群 · oc_new/)
  await search.fill('没有这个群')
  assert.ok(await button('确认绑定').isDisabled())
  await search.fill('oc_new')
  await botField.selectOption({ label: '前端助手' })
  await page.getByText('已加入 3 个群').waitFor()
  assert.equal(await roomField.locator('option[value="oc_new"]').count(), 0)
  await botField.selectOption({ label: '后端助手' })
  await roomField.selectOption('oc_new')
  const bindingAccess = page.getByLabel('独立执行权限')
  assert.equal(await bindingAccess.inputValue(), '')
  await bindingAccess.selectOption('workspace')
  await button('确认绑定').click()
  await page.locator('dialog').waitFor({ state: 'detached' })
  await page.getByText('飞书新增群', { exact: true }).waitFor()
  const dynamic = app.bridge.store.resolve('cli_demo0', 'oc_new')!
  assert.equal(dynamic.discovered?.name, '飞书新增群')
  assert.equal(dynamic.access, 'workspace')
  app.bridge.change(dynamic.id)
  transport.joinedRooms = configured
  await page.reload()
  await page.locator('.diagram').waitFor()
  const original = app.bridge.run
  const link = app.bridge.store.links()[0]
  const bot = app.bridge.bots[0]
  app.bridge.run = async (_c, _token, _invoke, _signal, _ready, external) => {
    external('queue')
    return ''
  }
  await app.bridge.receive(
    bot.appId,
    envelope(bot, 'ou_queue', '桌面排队', undefined, 'om_desktop', link.chatId)
  )
  app.bridge.run = original
  await page.reload()
  await page.locator('.diagram').waitFor()

  await page.getByText('待回信', { exact: true }).click()
  await page
    .locator('dialog')
    .getByText(/已进入 Codex 原生队列/)
    .waitFor()
  await close()
  await toggle.click()
  assert.ok(await button('开启常驻独占').isDisabled())
  await page.getByLabel(/已在 Codex App 中核对/).check()
  assert.ok(await button('开启常驻独占').isEnabled())
  await button('取消').click()
  await app.bridge.invoke(
    readFileSync(app.desktopKeyFile, 'utf8'),
    'relay_reply',
    { messageId: 'om_desktop', text: '已处理', mention: 'sender' },
    link.session.id
  )
  await page.reload()
  await page.locator('.diagram').waitFor()
  assert.equal(await page.getByText('待回信', { exact: true }).count(), 0)
  await toggle.click()
  await page
    .locator('dialog')
    .getByText(/直接插入当前工作/)
    .waitFor()
  await page
    .locator('dialog')
    .getByText(/无法在 Codex App\s*中直接操作这些会话/)
    .waitFor()
  if (process.argv.includes('--docs'))
    await page.locator('dialog').screenshot({ path: 'docs/resident.png', animations: 'disabled' })
  await button('取消').click()
  assert.equal(app.bridge.store.deliveryMode(), 'onDemand')
  await toggle.click()
  await button('开启常驻独占').click()
  await page.locator('dialog').waitFor({ state: 'detached' })
  assert.equal(app.bridge.store.deliveryMode(), 'resident')
  await page.reload()
  await page.locator('.diagram').waitFor()
  assert.equal(await toggle.isChecked(), true)
  assert.equal(await page.locator('.diagram').getByText('已接管', { exact: true }).count(), 3)
  // Intercept only the disposable dashboard's HTTP responses to exercise
  // the dangerous-action UI without signalling any operating-system process.
  let requested = false
  await page.route('**/api/overview', async (route) => {
    const response = await route.fetch()
    const data = await response.json()
    data.takeover[data.links[0].id] = { state: 'waiting', detail: '测试进程占用' }
    await route.fulfill({ response, json: data })
  })
  await page.route('**/api/action', async (route) => {
    const op = route.request().postDataJSON().op
    if (op === 'inspectWriter')
      await route.fulfill({
        json: {
          pid: 42,
          started: 'fixture',
          threads: 3,
          executable: '/fake/codex',
          bindings: [],
          expires: Date.now() + 30000,
          ticket: 'preview',
        },
      })
    else {
      if (op === 'stopWriter') requested = true
      await route.continue()
    }
  })
  await page.reload()
  await page.getByText('等待释放', { exact: true }).click()
  await button('查看占用进程').click()
  await page.getByText(/持有 3 个会话/).waitFor()
  assert.ok(await button('强制结束进程').isDisabled())
  await page.getByLabel(/我确认可以中断/).check()
  assert.ok(await button('强制结束进程').isEnabled())
  await button('取消').click()
  assert.equal(requested, false)
  await close()
  await page.unroute('**/api/action')
  await page.unroute('**/api/overview')
  await page.reload()
  await page.locator('.diagram').waitFor()
  await button('列表视图').click()
  await button('新建绑定').click()
  await button('确认绑定').click()
  await page.locator('dialog').waitFor({ state: 'detached' })
  const card = page.locator('.link-card').last()
  assert.equal(await page.locator('.link-card').count(), 4)
  await card.getByText('模型未知', { exact: true }).waitFor()
  await card.getByText('思考强度 未知', { exact: true }).waitFor()
  await card.click()
  await button('MCP 配置').click()
  await button('生成并替换旧凭证').click()
  await page.locator('pre').waitFor()
  const shared = page.getByLabel('仅启用并预授权五个聊天工具')
  assert.doesNotMatch(await page.locator('pre').innerText(), /approval_mode/)
  await shared.check()
  const toml = await page.locator('pre').innerText()
  assert.equal(toml.match(/approval_mode/g)?.length, 5)
  assert.doesNotMatch(toml, /relay_invite|relay_topic/)
  await shared.uncheck()
  await button('完成').click()
  await card.click()
  await button('暂停').click()
  await card.getByText('已暂停').waitFor()
  await card.click()
  await button('启用').click()
  await card.getByText('已接管').waitFor()
  await card.click()
  await button('解除绑定').click()
  await button('确认解除').click()
  await page.locator('dialog').waitFor({ state: 'detached' })
  assert.equal(await page.locator('.link-card').count(), 3)
  await button('新建绑定').click()
  await page.getByLabel('本机机器人', { exact: true }).selectOption({ label: '后端助手' })
  await page.getByLabel('飞书群', { exact: true }).selectOption('oc_team')
  await page.getByRole('alert').filter({ hasText: '已绑定' }).waitFor()
  assert.ok(await button('确认绑定').isDisabled())
  assert.equal(await discovery.count(), 0)
  assert.match(await page.locator('dialog').innerText(), /包含全部话题/)
  await button('指定话题').click()
  const duplicate = page.locator('dialog').getByRole('alert')
  assert.match(await duplicate.innerText(), /已绑定.*订单服务重构.*请先解除群聊绑定/)
  assert.ok(await button('确认绑定').isDisabled())
  assert.equal(await page.getByLabel('飞书话题', { exact: true }).count(), 0)
  assert.equal(await discovery.count(), 0)
  await roomField.selectOption('oc_product')
  assert.match(await duplicate.innerText(), /已绑定.*管理后台迭代.*请先解除群聊绑定/)
  assert.ok(await button('确认绑定').isDisabled())
  await button('普通群聊').click()
  assert.match(await duplicate.innerText(), /不能重复绑定/)
  const originalPage = transport.topicPage.bind(transport)
  transport.topicPage = async (_bot, chatId, token) => {
    const index = Number(token || '1')
    const row = {
      chat_id: chatId,
      message_id: 'om_recent' + index,
      msg_type: 'text',
      thread_id: 'omt_recent' + index,
      create_time: String(1710000000000 + index * 60000),
      body: { content: JSON.stringify({ text: index === 3 ? '联调自动翻页' : '同名话题' }) },
    }
    return { items: [row], next: index < 3 ? String(index + 1) : undefined }
  }
  await roomField.selectOption('oc_qa')
  assert.ok(await button('普通群聊').isDisabled())
  await button('指定话题').click()
  await page.getByText('找到 4 个', { exact: true }).waitFor()
  assert.ok(await steps.isHidden())
  await discovery.locator('summary').click()
  await steps.waitFor()
  assert.match(await steps.innerText(), /从 @ 列表选中要绑定的机器人/)
  await discovery.locator('summary').click()
  const similar = await page.getByRole('option', { name: /同名话题/ }).allTextContents()
  assert.equal(new Set(similar).size, 2)
  await button('搜索话题').click()
  const topicDialog = page.locator('dialog')
  assert.doesNotMatch(await topicDialog.innerText(), /手动输入|话题 ID|omt_/)
  await page.getByLabel('搜索话题关键词').fill('自动翻页')
  await page.getByRole('button', { name: /联调自动翻页/ }).click()
  assert.equal(await page.getByLabel('飞书话题', { exact: true }).inputValue(), 'omt_recent3')
  transport.topicPage = originalPage
  await button('刷新话题列表').click()
  await page.getByText('找到 2 个', { exact: true }).waitFor()
  const picker = page.getByLabel('飞书话题', { exact: true })
  assert.equal(await picker.locator('option[value="manual"]').count(), 0)
  assert.equal(await topicDialog.locator('input#threadId').count(), 0)
  assert.doesNotMatch(await picker.innerText(), /话题 ID|omt_/)
  assert.ok(await button('确认绑定').isDisabled())
  await button('搜索话题').click()
  await page.getByLabel('搜索话题关键词').fill('不存在的话题')
  await page.getByText('没有匹配的话题').waitFor()
  await steps.waitFor()
  assert.match(await steps.innerText(), /刷新.*主动识别/)
  await button('搜索话题').click()
  await steps.waitFor({ state: 'hidden' })
  await picker.selectOption('omt_contract')
  if (process.argv.includes('--docs')) {
    await page.setViewportSize({ width: 1440, height: 1320 })
    await page.locator('dialog').screenshot({ path: 'docs/bind-topic.png', animations: 'disabled' })
    await page.setViewportSize({ width: 1440, height: 1000 })
  }
  await page.getByLabel('话题备注').fill('合同字段核对')
  await button('确认绑定').click()
  await page.locator('dialog').waitFor({ state: 'detached' })
  assert.equal(await page.locator('.link-card').count(), 4)
  await page.locator('.link-card').last().click()
  await page.getByText('omt_contract', { exact: true }).waitFor()
  await close()
  const topicLink = app.bridge.store.resolve('cli_demo0', 'oc_qa', 'omt_contract')!
  assert.equal(topicLink.topicName, '合同字段核对')
  // Unavailable history still permits an @ /relay-id sent to the selected bot in this group.
  transport.topicPage = async () => {
    throw Error('offline')
  }
  await button('新建绑定').click()
  await botField.selectOption({ label: '后端助手' })
  await roomField.selectOption('oc_qa')
  await button('指定话题').click()
  await page.getByRole('alert').filter({ hasText: '主动识别' }).waitFor()
  await checkExample('后端助手')
  await steps.waitFor()
  await button('搜索话题').click()
  await page.getByLabel('搜索话题关键词').fill('omt_recognized')
  await page.getByText('没有匹配的话题').waitFor()
  assert.ok(await button('确认绑定').isDisabled())
  app.bridge.receive(
    bot.appId,
    envelope(bot, 'ou_member', '/relay-id', 'om_recognized', undefined, 'oc_qa', 'omt_recognized')
  )
  await button('刷新话题列表').click()
  await picker.selectOption('omt_recognized')
  assert.match(await picker.innerText(), /主动识别/)
  assert.ok(await button('确认绑定').isEnabled())
  await button('确认绑定').click()
  await topicDialog.waitFor({ state: 'detached' })
  const recognized = app.bridge.store.resolve(bot.appId, 'oc_qa', 'omt_recognized')
  assert.ok(recognized)
  app.bridge.change(recognized.id)
  transport.topicPage = originalPage
  await button('接入配置').click()
  await page.locator('.app-row').first().waitFor()
  assert.equal(await toggle.count(), 0)
  await button('会话绑定').click()
  assert.equal(await toggle.isChecked(), true)
  await toggle.click()
  await button('切回按需模式').click()
  await page.locator('dialog').waitFor({ state: 'detached' })
  assert.equal(await toggle.isChecked(), false)
  assert.equal(app.bridge.store.deliveryMode(), 'onDemand')
  await button('接入配置').click()
  await page.locator('.app-row').first().waitFor()
  assert.equal(await toggle.count(), 0)
  console.log('UI: switch only on bindings page, opt in, reload and global release OK')
  await button('查看配置').click()
  const desktop = await page.locator('pre').innerText()
  assert.match(desktop, /RELAY_DESKTOP_KEY_FILE/)
  assert.match(desktop, /relay_ask/)
  assert.match(desktop, /tool_timeout_sec = 290/)
  await page.getByText('飞书问答与审批').waitFor()
  await page.getByText(/群聊和话题都可以直接 @/).waitFor()
  await page.getByText(/任一真人都可以在 4 分钟内直接 @/).waitFor()
  await page.getByText(/可以，继续吧.*先别执行了.*追问/).waitFor()
  assert.doesNotMatch(desktop, /RELAY_TOKEN|relay_invite|relay_topic|RELAY_CODEX_SOCKET/)
  assert.equal(desktop.match(/approval_mode/g)?.length, 5)
  await button('收起配置').click()
  assert.doesNotMatch(await page.locator('body').innerText(), /任务|白名单|同事的机器人/)
  await button('修改默认权限').click()
  const defaultAccess = page.getByLabel('本机默认权限')
  assert.equal(await defaultAccess.inputValue(), 'workspace')
  await defaultAccess.selectOption('full')
  await page
    .locator('dialog .access-warning')
    .getByText(/无需逐次审批/)
    .waitFor()
  assert.equal(app.bridge.store.defaultAccess(), 'workspace')
  await button('保存默认权限').click()
  await page.locator('dialog').waitFor({ state: 'detached' })
  assert.equal(app.bridge.store.defaultAccess(), 'full')
  await button('会话绑定').click()
  await page.locator('.access-badge').first().waitFor()
  assert.equal(await page.locator('.access-badge').count(), app.bridge.store.links().length)
  await page.locator('.access-badge').first().click()
  assert.equal(await bindingAccess.inputValue(), '')
  await bindingAccess.selectOption('workspace')
  await button('保存绑定权限').click()
  await page.locator('dialog').waitFor({ state: 'detached' })
  assert.equal(app.bridge.store.link(pendingId)?.access, 'workspace')
  assert.equal(await page.locator('.access-badge').count(), app.bridge.store.links().length - 1)
  await button('新建绑定').click()
  await page.locator('dialog .access-warning').waitFor()
  assert.equal(await bindingAccess.inputValue(), '')
  assert.match(await bindingAccess.locator('option:checked').innerText(), /跟随本机.*Full Access/)
  await close()
  console.log('UI: local default, explicit workspace override and new binding inheritance OK')
  for (const width of [1024, 768, 390, 360]) {
    await page.setViewportSize({ width, height: 830 })
    await fit()
    if (width < 996) assert.equal(await page.locator('.mobile-top .version').innerText(), 'v' + version)
  }
  await button('打开导航').click()
  await button('接入配置').click()
  await page.locator('.app-row').first().waitFor()
  assert.equal(await toggle.count(), 0)
  await button('查看配置').click()
  await fit()
  await button('打开导航').click()
  await button('会话绑定').click()
  await button('新建绑定').click()
  await botField.selectOption({ label: '前端助手' })
  await roomField.selectOption('oc_team')
  await button('指定话题').click()
  await checkExample('前端助手')
  await page.getByRole('status').filter({ hasText: /找到/ }).waitFor()
  await discovery.locator('summary').click()
  await steps.waitFor()
  assert.ok(await discovery.evaluate((el) => el.scrollWidth <= el.clientWidth))
  await fit()
  await botField.selectOption({ label: '测试助手' })
  await roomField.selectOption('oc_team')
  await checkExample('测试助手')
  await close()
  assert.deepEqual(errors, [])
  console.log(
    'UI: generic guide with one or multiple bots, selected bot in /relay-id example, no manual topic ID, /relay-id with failed history, auto topic lookup, search older pages, joined rooms, refresh, name/ID search, switch bot, dynamic binding, admin authentication, no simulation UI, group + topic, questions and approval states, no records, local binding, MCP, responsive layout OK'
  )
} finally {
  await browser.close()
  app.close()
  app.bridge.store.db.close()
  rmSync(home, { recursive: true, force: true })
}
