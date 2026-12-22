// @vitest-environment node
import { renderToString } from 'react-dom/server';
import {
    BuyButton,
    ManageButton,
    ManageSubscriptions,
    MesubProvider,
    MesubPurchases,
    SubscribeButton,
} from '../src';

/**
 * Next.js prerenders client components with `cacheComponents`, on in a new
 * app, and fails the build of one that reads the clock. `pnpm check:next`
 * builds the real thing.
 */
describe('prerendered with no clock', () => {
    it.each([
        ['SubscribeButton', <SubscribeButton plan="pro" />],
        ['ManageSubscriptions', <ManageSubscriptions purchases />],
        ['ManageButton', <ManageButton />],
        ['BuyButton', <BuyButton offer="offer_1" />],
        ['MesubPurchases', <MesubPurchases />],
    ])('%s', (_, element) => {
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => {
            throw new Error('Date.now() read while prerendering');
        });
        try {
            expect(
                renderToString(<MesubProvider endpoint="/api/mesub">{element}</MesubProvider>),
            ).toContain('data-mesub-');
        } finally {
            clock.mockRestore();
        }
    });
});
