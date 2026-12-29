// Run only through TestAIInBrowser. Both browser profiles and all credentials
// are disposable; the fixture provides its SSH fingerprint independently.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require('playwright-core');
const cfg = JSON.parse(fs.readFileSync(0, 'utf8'));
const origin = 'https://webssh.test:' + cfg.port;
const launch = {
  executablePath: process.env.WEBSSH_CHROMIUM,
  headless: true,
  args: ['--no-proxy-server', '--host-resolver-rules=MAP webssh.test 127.0.0.1, MAP * ~NOTFOUND',
    '--ignore-certificate-errors-spki-list=' + cfg.pin]
};
const httpCredentials = { origin, username: 'browser', password: cfg.password };
const startOwner = () => chromium.launchPersistentContext(cfg.profile, { ...launch, httpCredentials });

async function confirmClick(page, selector, expected) {
  const [confirmed] = await Promise.all([
    page.waitForEvent('dialog').then(async dialog => {
      const ok = dialog.type() === 'confirm' && dialog.message().includes(expected);
      if (ok) await dialog.accept();
      else await dialog.dismiss();
      return ok;
    }),
    page.locator(selector).click()
  ]);
  assert.ok(confirmed, 'unexpected confirmation for ' + selector);
}

async function managerCookies(context) {
  return (await context.cookies(origin + '/api/ai/manage'))
    .filter(c => c.name.startsWith('webssh_ai_'))
    .map(c => [c.path, c.secure, c.httpOnly, c.sameSite, c.expires > Date.now() / 1000]);
}

async function manage(page, action, click) {
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url() === origin + '/api/ai/manage' && r.request().postDataJSON().action === action),
    click()
  ]);
  assert.equal(response.status(), 200);
  return (await response.json()).links;
}

async function main() {
  const visitor = await chromium.launch(launch);
  let owner;
  try {
    const guest = await visitor.newPage({ httpCredentials });
    guest.setDefaultTimeout(15000);
    owner = await startOwner();
    const page = owner.pages()[0];
    page.setDefaultTimeout(15000);
    await page.goto(origin);
    await page.fill('#h-host', '127.0.0.1');
    await page.fill('#h-user', 'test');
    await page.fill('#h-port', String(cfg.sshPort));
    await confirmClick(page, '#h-connect', cfg.fingerprint);
    await page.click('#btn-ai');
    console.log('Verified the host key and opened a terminal via the HTTPS/WSS proxy.');

    async function invite(mode) {
      if (mode) await page.selectOption('#ai-access', mode);
      await page.click('#ai-create');
      await page.locator('#ai-url').waitFor();
      const link = await page.inputValue('#ai-url');
      assert.ok(link.startsWith(origin + '/ai/'));
      assert.deepEqual(await managerCookies(owner), [['/api/ai/manage', true, true, 'Strict', true]]);
      assert.equal((await owner.cookies(link)).length, 0);
      await guest.goto(link);
      assert.deepEqual(await managerCookies(guest.context()), []);
      return link;
    }
    async function submit(command) {
      await guest.fill('#command', command);
      await guest.click('#submit');
    }
    async function result(command) {
      await guest.locator('#result').filter({ hasText: 'simulated: ' + command }).waitFor();
    }
    async function check(command) {
      await submit(command);
      await result(command);
    }

    assert.equal(await page.inputValue('#ai-access'), 'review');
    await invite();
    await submit('uptime');
    await page.locator('#ai-command').filter({ hasText: 'uptime' }).waitFor();
    await page.click('#ai-approve');
    await result('uptime');
    await page.click('#ai-revoke');
    await invite('checks');
    await check('uptime');
    await guest.goto(origin);
    assert.deepEqual(await manage(guest, 'list', () => guest.click('#nav-ai')), []);
    await page.click('#ai-revoke');
    console.log('Verified manual review, pre-approved checks and management isolation.');

    const link = await invite('pair');
    await guest.click('#pair');
    await guest.locator('#pair-code').waitFor();
    const code = (await guest.textContent('#pair-code')).match(/[0-9A-F]{8}$/);
    assert.ok(code);
    await page.fill('#ai-pair-code', code[0]);
    await confirmClick(page, '#ai-grant', 'test@127.0.0.1:' + cfg.sshPort);
    await guest.locator('#proposal').waitFor();
    console.log('Paired a separate browser with owner confirmation.');

    await owner.setOffline(true);
    await page.locator('#ai-error').filter({ hasText: '同步失败' }).waitFor();
    await check('uptime');
    await owner.setOffline(false);
    await page.locator('#ai-error').waitFor({ state: 'hidden' });
    await page.locator('#ai-output').filter({ hasText: 'simulated: uptime' }).waitFor();
    await owner.close();
    owner = null;
    await check('df -h /');
    console.log('Verified guest operation while offline, after recovery and after browser exit.');

    owner = await startOwner();
    const home = owner.pages()[0];
    home.setDefaultTimeout(15000);
    await home.goto(origin);
    const before = await manage(home, 'list', () => home.click('#nav-ai'));
    assert.equal(before.length, 1);
    assert.equal(before[0].target, 'test@127.0.0.1:' + cfg.sshPort);
    assert.match(before[0].mode, /已授权/);
    const after = await manage(home, 'extend', () => confirmClick(home, '#ai-add-0', before[0].target));
    assert.equal(after[0].id, before[0].id);
    assert.equal(Date.parse(after[0].expires) - Date.parse(before[0].expires), 30 * 60 * 1000);
    await home.locator('#ai-manager-note').filter({ hasText: '已延长' }).waitFor();
    await check('free -h');
    assert.deepEqual(await manage(home, 'revoke', () => confirmClick(home, '#ai-end-0', before[0].target)), []);
    await home.locator('#ai-manager-note').filter({ hasText: '已撤销' }).waitFor();
    assert.deepEqual(await managerCookies(owner), []);
    const [gone] = await Promise.all([guest.waitForResponse(r => r.url() === link), submit('uptime')]);
    assert.equal(gone.status(), 410);
    await guest.locator('#proposal').waitFor({ state: 'hidden' });
    assert.equal((await guest.goto(link)).status(), 410);
    console.log('Reopened the owner profile, extended 30 minutes and revoked. Guest POST/GET: 410.');
  } finally {
    await Promise.all([owner?.close(), visitor.close()]);
  }
}

main().catch(err => {
  // Browser errors may include the invitation path. Never log the URL.
  console.error(err.stack.replace(/\/ai\/[a-f0-9]{32}/ig, '/ai/[redacted]'));
  process.exitCode = 1;
});
