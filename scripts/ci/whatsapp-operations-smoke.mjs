// UI-only synthetic smoke. The anonymous API is real; owner data and all
// mutation requests are intercepted. This never contacts Meta or sends a message.
import { chromium } from 'playwright-core';
import AxeBuilder from '@axe-core/playwright';

function assert(condition, message) { if (!condition) throw new Error(message); }

export async function whatsappOperationsSmoke(base, executablePath) {
  if (process.env.GITHUB_ACTIONS !== 'true' || base !== 'http://127.0.0.1:3190') throw new Error('Disposable CI server required');
  const browser = await chromium.launch({ ...(executablePath ? { executablePath } : { channel: 'chrome' }), headless: true, args: ['--no-sandbox'] });
  try {
    for (const [name, viewport] of [['mobile', { width: 390, height: 844 }], ['desktop', { width: 1440, height: 900 }]]) {
      const context = await browser.newContext({ viewport, reducedMotion: 'reduce' });
      try {
        // No external requests, even if a future page adds them.
        await context.route('**/*', (route) => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
        const page = await context.newPage();
        const errors = [];
        page.on('pageerror', (error) => errors.push(error.message));
        const [anonymous] = await Promise.all([
          page.waitForResponse((response) => response.url() === `${base}/api/staff/whatsapp/operations`),
          page.goto(`${base}/staff/whatsapp/operations`, { waitUntil: 'domcontentloaded' }),
        ]);
        assert(anonymous.status() === 403, `${name}: anonymous operations API not denied`);
        await page.getByRole('status').filter({ hasText: 'Sign in as the owner with recent MFA' }).waitFor();
        assert(await page.getByRole('heading', { name: 'WhatsApp operations' }).isVisible(), `${name}: heading missing`);

        let outboundControl = 'PAUSED'; let deadLetter = true;
        const controls = []; const replays = [];
        await page.route('**/api/staff/whatsapp/operations', (route) => route.fulfill({ status: 200, json: {
          observedAt: '2026-11-29T12:00:00.000Z', connection: 'UNKNOWN', outboundControl, lastWorkerCompletedAt: null,
          sample: { candidateLimit: 20, candidateLimitReached: false, eventLimitReached: false, scopedReceipts: 1, latestReceivedAt: null },
          inbound: { persisted: 1, processed: 0, pending: 1, withRecordedError: 0, optOuts: 0 },
          deliveryStatusEvents: { sent: 1, delivered: 0, read: 0, failed: 0 },
          queue: { processed: 0, pending: 0, leased: 0, deadLettered: deadLetter ? 1 : 0, withRetryAttempts: 1, withRecordedError: 1 },
          deadLetterEventIds: deadLetter ? ['synthetic-dead-letter-1'] : [],
          unhandled: { inbound: 0, statuses: 0, other: 0 }, unavailable: ['live connection', 'continuous worker health'],
        } }));
        await page.route('**/api/staff/whatsapp/outbound-control', (route) => {
          const body = route.request().postDataJSON(); controls.push(body);
          outboundControl = body.state;
          return route.fulfill({ status: 200, json: { state: body.state, changed: true } });
        });
        await page.route('**/api/staff/outbox/replay', (route) => {
          replays.push(route.request().postDataJSON()); deadLetter = false;
          return route.fulfill({ status: 200, json: { replayed: true, eventId: 'synthetic-dead-letter-1' } });
        });
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.getByRole('heading', { name: 'Outbound control: PAUSED' }).waitFor();
        assert(await page.getByText('Connection:').isVisible(), `${name}: connection disclosure missing`);
        assert(await page.getByText('This is not continuous health.').isVisible(), `${name}: worker-health disclosure missing`);
        assert(await page.getByText('Events, not unique messages; acceptance is not delivery.').isVisible(), `${name}: delivery disclosure missing`);
        const dimensions = await page.evaluate(() => ({ width: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }));
        assert(dimensions.scroll <= dimensions.width + 1, `${name}: horizontal overflow ${dimensions.scroll}/${dimensions.width}`);
        const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
        assert(axe.violations.length === 0, `${name}: accessibility ${axe.violations.map((item) => item.id).join(', ')}`);

        page.once('dialog', (dialog) => dialog.accept());
        await page.getByRole('button', { name: 'Resume gate' }).click();
        await page.getByRole('heading', { name: 'Outbound control: ACTIVE' }).waitFor();
        await page.getByRole('status').filter({ hasText: 'this alone does not enable messaging' }).waitFor();
        page.once('dialog', (dialog) => dialog.accept());
        await page.getByRole('button', { name: 'Pause outbound' }).click();
        await page.getByRole('heading', { name: 'Outbound control: PAUSED' }).waitFor();
        await page.getByRole('status').filter({ hasText: 'In-flight requests may still be accepted or delivered' }).waitFor();
        page.once('dialog', (dialog) => dialog.accept());
        await page.getByRole('button', { name: 'Requeue inbound' }).click();
        await page.getByRole('status').filter({ hasText: 'Processing is not yet proven' }).waitFor();
        assert(controls.length === 2 && controls[0].state === 'ACTIVE' && controls[0].reason === 'CONTROLLED_ACTIVATION' &&
          controls[1].state === 'PAUSED' && controls[1].reason === 'INCIDENT', `${name}: unexpected control requests`);
        assert(replays.length === 1 && replays[0].eventId === 'synthetic-dead-letter-1', `${name}: unexpected replay request`);
        assert(errors.length === 0, `${name}: page errors ${errors.join(', ')}`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log('PASS: WhatsApp operations anonymous boundary and synthetic mobile/desktop UI, actions, disclosures and automated WCAG checks');
}
