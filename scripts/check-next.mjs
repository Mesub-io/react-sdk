/**
 * Builds a Next.js app as `create-next-app` writes one today, with
 * `cacheComponents`, every component of this package on a page. Next refuses
 * to prerender a client component that reads the clock: that builds and tests
 * fine here, and only breaks in somebody else's app.
 *
 * Run after `pnpm build`. Installs Next from npm in a temporary folder.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const app = mkdtempSync(join(tmpdir(), 'mesub-next-'));
const env = { ...process.env, CI: '1', NEXT_TELEMETRY_DISABLED: '1' };
const run = (command, args, cwd = app) =>
    execFileSync(command, args, { cwd, env, stdio: 'inherit' });

const COMPONENTS = {
    subscribe: '<SubscribeButton plan="pro" />',
    subscriptions: '<ManageSubscriptions purchases />',
    manage: '<ManageButton />',
    buy: '<BuyButton offer="offer_1" />',
    purchases: '<MesubPurchases />',
};

try {
    // As npm would serve it. Built already: the scripts are not run again.
    run('npm', ['pack', '--ignore-scripts', '--pack-destination', app], root);
    const tarball = readdirSync(app).find((file) => file.endsWith('.tgz'));

    const files = {
        'package.json': JSON.stringify({
            private: true,
            dependencies: {
                '@mesub/react': `file:./${tarball}`,
                next: '^16',
                react: '^19',
                'react-dom': '^19',
            },
        }),
        'next.config.mjs': 'export default { cacheComponents: true };\n',
        'app/layout.jsx':
            "import '@mesub/react/styles.css';\n" +
            'export default ({ children }) => <html lang="en"><body>{children}</body></html>;\n',
        'app/page.jsx': 'export default () => <p>Home</p>;\n',
    };
    // One page each: a page that fails names its component.
    for (const [path, element] of Object.entries(COMPONENTS)) {
        const name = /^<(\w+)/.exec(element)[1];
        files[`app/${path}/page.jsx`] =
            `import { MesubProvider, ${name} } from '@mesub/react';\n` +
            `export default () => <MesubProvider endpoint="/api/mesub">${element}</MesubProvider>;\n`;
    }
    for (const [path, content] of Object.entries(files)) {
        mkdirSync(join(app, path, '..'), { recursive: true });
        writeFileSync(join(app, path), content);
    }

    run('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts']);
    run('npx', ['next', 'build']);
    console.log(`next build passes with ${Object.keys(COMPONENTS).length} components.`);
} finally {
    rmSync(app, { recursive: true, force: true });
}
