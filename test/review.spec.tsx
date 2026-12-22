import { fireEvent, render, screen, within } from '@testing-library/react';
import { MesubProvider, SubscribeButton, type MesubPlan } from '../src';
import { moment } from '../src/format';
import type { PreparedSubscription } from '../src/types';
import {
    bodies,
    checkout,
    ENDPOINT,
    FRESH,
    json,
    plan,
    prepared,
    server,
    subscription,
    type Handler,
} from './helpers';
import { registerWallet } from './wallets';

/** What the review says is what the terms say, on any clock. */

const SUBMIT = 'POST /subscriptions/sub_1/submit';
const HOUR = 3_600_000;
const paid = () => json(201, { subscription: subscription() });

function mount(overrides: Record<string, Handler> = {}) {
    const fetch = server(
        checkout({
            'GET /plans/pro': () => json(200, plan),
            'POST /subscriptions': () => json(201, prepared()),
            [SUBMIT]: paid,
            ...overrides,
        }),
    );
    const wallet = registerWallet();
    render(
        <MesubProvider endpoint={ENDPOINT} fetch={fetch}>
            <SubscribeButton plan="pro" />
        </MesubProvider>,
    );
    return { fetch, wallet };
}

const press = async (name: string | RegExp) =>
    fireEvent.click(await screen.findByRole('button', { name }));
const heading = (name: string) => screen.findByRole('heading', { name });
async function toReview() {
    await press('Subscribe');
    await press('Continue with a wallet');
    await press(/Fake Wallet/);
}
const terms = (...lines: string[]) => {
    const answer = prepared();
    answer.terms.message = ['Mesub: the terms.', ...lines, 'Nonce: 42'].join('\n');
    return () => json(201, answer);
};
const row = (name: string) =>
    within(screen.getByRole('dialog')).queryByText(name, { selector: 'dt' })?.nextElementSibling
        ?.textContent ?? null;

describe('the next charge', () => {
    // A return keeps its billing period: 40 hours left of it here, on a plan of three days. More
    // than a day from that plan's own date, so never the same day, whatever the hour and the zone.
    const at = `${new Date(Date.now() + 40 * HOUR).toISOString().slice(0, 16)}:00.000Z`;
    const said = `${at.slice(0, 10)} ${at.slice(11, 16)} UTC`;
    const back = terms(
        'Amount: 2 USDC every 3 days',
        `First charge: 2 USDC now, for the period until ${said}`,
        `Then: 2 USDC every 3 days from ${said}, until you cancel`,
    );

    it('is the one the terms name', async () => {
        mount({ 'POST /subscriptions': back });
        await toReview();
        await screen.findByText('Pays from');

        expect(row('Next charge')).toBe(moment(at));
        expect(row('Next charge')).not.toBe(moment(new Date(Date.now() + 72 * HOUR).toISOString()));
    });

    it('is not announced past the end of the plan', async () => {
        const ends = new Date(Date.parse(at) - HOUR).toISOString();
        mount({
            'GET /plans/pro': () => json(200, { ...plan, ends_at: ends } satisfies MesubPlan),
            'POST /subscriptions': back,
        });
        await toReview();
        await screen.findByText('Pays from');

        expect(row('Next charge')).toBeNull();
    });
});

describe('a transaction that ends other subscriptions of the wallet', () => {
    const line =
        'the transaction ends every other subscription this wallet has in USDC, for good, 2 of them with Mesub';

    it('says it in sight, in the words signed, before the button', async () => {
        mount({
            'POST /subscriptions': terms(
                'Amount: 2 USDC every 3 days',
                `Other subscriptions: ${line}`,
            ),
        });
        await toReview();
        const note = await screen.findByRole('note');

        expect(note.textContent).toBe(`T${line.slice(1)}.`);
        expect(note.closest('details')).toBeNull();
        const button = screen.getByRole('button', { name: 'Sign and pay 2 USDC' });
        expect(
            note.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
    });

    it('says nothing when it ends none', async () => {
        mount();
        await toReview();
        await screen.findByText('Pays from');
        expect(screen.queryByRole('note')).toBeNull();
    });
});

describe('a clock that is wrong', () => {
    /** The browser's clock, ahead of the server's: every date served is on the server's. */
    function ahead(ms: number) {
        const real = Date.now.bind(Date);
        vi.spyOn(Date, 'now').mockImplementation(() => real() + ms);
        return real;
    }
    afterEach(() => void vi.restoreAllMocks());

    const answers =
        (now: () => number, life: number, headers = {}) =>
        () => {
            const answer: PreparedSubscription = prepared();
            answer.terms.expires_at = new Date(now() + 300_000).toISOString();
            answer.transaction_expires_at = new Date(now() + life).toISOString();
            return json(201, answer, headers);
        };

    it.each([6 * 60_000, HOUR])('lets a visitor %i ms ahead subscribe', async (ms) => {
        const now = ahead(ms);
        const { wallet } = mount({
            'POST /subscriptions': answers(now, 33_000),
            [FRESH]: answers(now, 33_000),
        });
        await toReview();
        await press('Sign and pay 2 USDC');
        // Read as expired: asked again once, said, then believed.
        await screen.findByText(/The terms had expired/);
        await press('Sign and pay 2 USDC');

        await heading('You are subscribed');
        expect(wallet.signMessage).toHaveBeenCalledTimes(1);
    });

    it("counts on the server's clock when it says it: nothing is asked again", async () => {
        const now = ahead(HOUR);
        const date = { Date: new Date(now()).toUTCString() };
        const { fetch } = mount({
            'POST /subscriptions': answers(now, 33_000, date),
            [FRESH]: answers(now, 33_000, date),
        });
        await toReview();
        await press('Sign and pay 2 USDC');

        await heading('You are subscribed');
        expect(bodies(fetch, 'POST /subscriptions')).toHaveLength(1);
    });

    it('sends the second transaction whatever this clock says of it', async () => {
        const now = ahead(29_000);
        const { fetch, wallet } = mount({
            'POST /subscriptions': answers(now, 33_000),
            [FRESH]: answers(now, 33_000),
        });
        await toReview();
        await press('Sign and pay 2 USDC');

        await heading('You are subscribed');
        // One replaced on this clock's word alone, never two.
        expect(wallet.signTransaction).toHaveBeenCalledTimes(2);
        expect(bodies(fetch, SUBMIT)).toHaveLength(1);
    });
});
