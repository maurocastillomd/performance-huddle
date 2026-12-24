// What /verify runs in this repo. The runner is verify.mjs.
export default {
  setup: [{ missing: 'node_modules', listedIn: ['package.json', 'package-lock.json'], run: 'npm ci' }],
  checks: [
    { name: 'tests', run: 'npm test' },
    { name: 'types', run: 'npm run typecheck' },
    { name: 'build', run: 'npm run build', build: true },
  ],
  app: {
    run: 'node dist/server/main.js',
    env: { NODE_ENV: 'development', DEMO_IDENTITY: 'enabled', AI_PROVIDER: 'mock' },
    pages: ['/'],
    shows: 'button',
    tapPages: 1,
    ignore: [/status of 401/],
    attempts: {
      'the reviewer can sign in and open every screen': async ({ page, go, spill, errors }) => {
        await go('/');
        await page.getByRole('button', { name: /Dana Vega/ }).first().click();
        const tabs = page.locator('nav button');
        await tabs.first().waitFor(); errors();
        for (let i = 0; i < await tabs.count(); i++) {
          await tabs.nth(i).click(); await page.waitForTimeout(400);
          const bad = await spill() || errors(); if (bad) return `${await tabs.nth(i).innerText()}: ${bad}`;
        }
        return '';
      },
      'data is refused without signing in': async ({ context, url }) => {
        for (const p of ['/api/updates', '/api/briefs', '/api/decisions', '/api/athletes']) {
          const r = await context.request.get(url + p);
          if (r.ok() && !/html/.test(r.headers()['content-type'] || '')) return `${p} answered ${r.status()} to a visitor who is not signed in`;
        }
        return '';
      },
    },
  },
};
