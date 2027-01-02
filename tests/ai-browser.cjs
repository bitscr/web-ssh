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
    async function connect(page, first = false) {
      await page.fill('#h-host', '127.0.0.1');
      await page.fill('#h-user', 'test');
      await page.fill('#h-port', String(cfg.sshPort));
      if (first) await confirmClick(page, '#h-connect', cfg.fingerprint);
      else await page.click('#h-connect');
      await page.click('#btn-ai');
    }
    await connect(page, true);
    console.log('Verified the host key and opened a terminal via the HTTPS/WSS proxy.');

    async function invite(page, mode, client = guest, count = 1) {
      if (mode) await page.selectOption('#ai-access', mode);
      await page.click('#ai-create');
      await page.locator('#ai-url').waitFor();
      const link = await page.inputValue('#ai-url');
      assert.ok(link.startsWith(origin + '/ai/'));
      assert.deepEqual(await managerCookies(owner), Array(count).fill(['/api/ai/manage', true, true, 'Strict', true]));
      assert.equal((await owner.cookies(link)).length, 0);
      await client.goto(link);
      assert.deepEqual(await managerCookies(client.context()), []);
      return link;
    }
    async function submit(command, expected = 202, client = guest) {
      await client.fill('#command', command);
      const [response] = await Promise.all([
        client.waitForResponse(r => r.url() === client.url() && r.request().postDataJSON().command === command),
        client.click('#submit')
      ]);
      assert.equal(response.status(), expected);
    }
    async function result(command, client = guest) {
      await client.locator('#result').filter({ hasText: 'simulated: ' + command }).waitFor();
    }
    async function check(command, client = guest) {
      await submit(command, 200, client);
      await result(command, client);
    }

    assert.equal(await page.inputValue('#ai-access'), 'review');
    await invite(page);
    await submit('uptime');
    await page.locator('#ai-command').filter({ hasText: 'uptime' }).waitFor();
    await page.click('#ai-approve');
    await result('uptime');
    await page.reload();
    const [manual] = await manage(page, 'list', () => page.click('#nav-ai'));
    await submit('pwd');
    await manage(page, 'list', () => page.click('#ai-manager-refresh'));
    await page.locator('#ai-manager-list pre').filter({ hasText: 'pwd' }).waitFor();
    await manage(page, 'reject', () => page.click('#ai-reject-0'));
    await guest.locator('#progress').filter({ hasText: '已拒绝' }).waitFor();
    await submit('id -u');
    await manage(page, 'list', () => page.click('#ai-manager-refresh'));
    await page.locator('#ai-manager-list pre').filter({ hasText: 'id -u' }).waitFor();
    await manage(page, 'approve', () => page.click('#ai-approve-0'));
    await result('id -u');
    await manage(page, 'revoke', () => confirmClick(page, '#ai-end-0', manual.target));
    await page.click('#ai-manager-close');
    console.log('Rejected and approved distinct requests from the home page after reloading.');

    await connect(page);
    await invite(page, 'checks');
    await check('uptime');
    await guest.goto(origin);
    assert.deepEqual(await manage(guest, 'list', () => guest.click('#nav-ai')), []);
    await page.click('#ai-revoke');
    console.log('Verified manual review, pre-approved checks and management isolation.');

    const link = await invite(page, 'pair');
    await guest.click('#pair');
    await guest.locator('#pair-code').waitFor();
    const code = (await guest.textContent('#pair-code')).match(/[0-9A-F]{8}$/);
    assert.ok(code);
    await page.fill('#ai-pair-code', code[0]);
    await confirmClick(page, '#ai-grant', 'test@127.0.0.1:' + cfg.sshPort);
    await guest.locator('#proposal').waitFor();
    await page.locator('#ai-label').filter({ hasText: '已授权' }).waitFor();
    assert.equal(await page.locator('#ai-activity').isVisible(), false);
    console.log('Paired a separate browser with owner confirmation.');

    const other = await visitor.newPage({ httpCredentials });
    other.setDefaultTimeout(15000);
    await page.click('#ai-new');
    assert.equal(await page.inputValue('#ai-access'), 'review');
    const otherLink = await invite(page, 'pair', other, 2);
    assert.notEqual(otherLink, link);
    await other.click('#pair');
    await other.locator('#pair-code').waitFor();
    const otherCode = (await other.textContent('#pair-code')).match(/[0-9A-F]{8}$/)[0];
    await page.fill('#ai-pair-code', otherCode);
    await confirmClick(page, '#ai-grant', 'test@127.0.0.1:' + cfg.sshPort);
    await other.locator('#proposal').waitFor();
    await Promise.all([check('pwd'), check('id -u', other)]);
    const secondLabel = await page.textContent('#ai-select option[value="1"]');
    await page.selectOption('#ai-select', '0');
    assert.equal(await page.inputValue('#ai-url'), link);
    const rows = await manage(page, 'list', () => page.click('#ai-manage-all'));
    assert.equal(rows.length, 2);
    assert.ok(rows.every(row => row.mode.includes('已授权')));
    const i = rows.findIndex(row => secondLabel.includes(row.id.slice(-6)));
    assert.notEqual(i, -1);
    const remaining = await manage(page, 'revoke', () => confirmClick(page, '#ai-end-' + i, rows[i].id.slice(-6)));
    assert.equal(remaining.length, 1);
    await page.click('#ai-manager-close');
    await page.locator('#ai-select option[value="1"]').waitFor({ state: 'detached' });
    assert.equal(await page.inputValue('#ai-url'), link);
    await submit('uptime', 410, other);
    await other.close();
    console.log('Ran two independently paired guests on one terminal and revoked only the second.');

    const ownerActions = [];
    page.on('request', r => {
      if (r.url() === origin + '/api/ai' || r.url() === origin + '/api/ai/manage') ownerActions.push(r.postDataJSON().action);
    });
    await owner.setOffline(true);
    await check('uptime');
    await owner.setOffline(false);
    await manage(page, 'list', () => page.click('#ai-manage-all'));
    await check('pwd');
    assert.deepEqual(ownerActions, ['list'], 'neither owner panel should poll after pairing');
    assert.equal(await page.locator('#ai-manager-list pre').count(), 0);
    await page.click('#ai-manager-close');
    await page.click('#ai-hide');
    const [status] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + '/api/ai'), page.click('#btn-ai')
    ]);
    const snapshot = await status.json();
    assert.equal(snapshot.paired, true);
    assert.ok(!('job' in snapshot) && !('recent' in snapshot));
    assert.deepEqual(ownerActions, ['list', 'status']);
    assert.equal(await page.textContent('#ai-output'), '');
    await owner.close();
    owner = null;
    await check('df -h /');
    console.log('Verified no owner polling or mirrored output while the paired guest worked offline, after recovery and after owner exit.');

    // Measure inside the guest, from submitting the form to displaying the
    // result. Do not include Playwright's input simulation or locator polling.
    let posts = 0;
    const countPost = r => { if (r.url() === link && r.method() === 'POST') posts++; };
    guest.on('request', countPost);
    const times = await guest.evaluate(async () => {
      const form = document.querySelector('#proposal'), submit = form.querySelector('#submit');
      const result = document.querySelector('#result'), samples = [];
      for (let i = 0; i < 10; i++) {
        const command = i % 2 ? 'id -u' : 'pwd';
        form.querySelector('#command').value = command;
        const start = performance.now();
        await new Promise(resolve => {
          const observer = new MutationObserver(() => {
            if (submit.disabled) return;
            observer.disconnect();
            resolve();
          });
          observer.observe(submit, { attributeFilter: ['disabled'] });
          form.requestSubmit();
        });
        samples.push(performance.now() - start);
        if (result.hidden || result.textContent !== 'simulated: ' + command) throw new Error('Missing paired result');
      }
      return samples;
    });
    guest.off('request', countPost);
    assert.equal(posts, times.length, 'short paired commands should need just one POST each');
    console.log(`Paired loopback: ${times.length} commands, ${posts} POSTs, ${(times.reduce((a, b) => a + b) / times.length).toFixed(2)} ms/command.`, times.map(ms => ms.toFixed(1)).join(', '));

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
    await submit('uptime', 410);
    await guest.locator('#proposal').waitFor({ state: 'hidden' });
    assert.equal((await guest.goto(link)).status(), 410);
    console.log('Reopened the owner profile, extended 30 minutes and revoked. Guest POST/GET: 410.');

    await home.click('#ai-manager-close');
    await connect(home);
    await invite(home, 'pair');
    await guest.click('#pair');
    await guest.locator('#pair-code').waitFor();
    const pendingCode = (await guest.textContent('#pair-code')).match(/[0-9A-F]{8}$/)[0];
    await owner.close();
    owner = await startOwner();
    const restored = owner.pages()[0];
    restored.setDefaultTimeout(15000);
    await restored.setViewportSize({ width: 390, height: 844 });
    await restored.goto(origin);
    const [pending] = await manage(restored, 'list', () => restored.click('#nav-ai'));
    assert.equal(pending.pending.pairing, true);
    await restored.fill('#ai-code-0', pendingCode.toLowerCase());
    await manage(restored, 'list', () => restored.click('#ai-manager-refresh'));
    assert.equal(await restored.inputValue('#ai-code-0'), pendingCode.toLowerCase());
    const [granted] = await manage(restored, 'grant', () => confirmClick(restored, '#ai-grant-0', pending.target));
    assert.match(granted.mode, /已授权/);
    await guest.locator('#proposal').waitFor();
    await check('pwd');
    await manage(restored, 'revoke', () => confirmClick(restored, '#ai-end-0', pending.target));
    console.log('Recovered a pending pairing after browser exit, confirmed the code, ran a simulated command and revoked.');
  } finally {
    await Promise.all([owner?.close(), visitor.close()]);
  }
}

main().catch(err => {
  // Browser errors may include the invitation path. Never log the URL.
  console.error(err.stack.replace(/\/ai\/[a-f0-9]{32}/ig, '/ai/[redacted]'));
  process.exitCode = 1;
});
