import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MesubProvider, SubscribeButton } from '../src';
import {
    checkout,
    ENDPOINT,
    json,
    made,
    plan,
    prepared,
    refusal,
    server,
    subscription,
    type Handler,
} from './helpers';
import { registerWallet } from './wallets';

/** What went wrong, said for what it is: whose it is, whether to try again, and no more. */

const SUBMIT = 'POST /subscriptions/sub_1/submit';
const paid = () => json(201, { subscription: subscription() });

function mount(overrides: Record<string, Handler> = {}, onSubscribed: () => void = vi.fn()) {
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
            <SubscribeButton plan="pro" onSubscribed={onSubscribed} />
        </MesubProvider>,
    );
    return { fetch, wallet };
}

const said = () => screen.getByRole('dialog').textContent ?? '';
const press = async (name: string | RegExp) =>
    fireEvent.click(await screen.findByRole('button', { name }));
const heading = (name: string) => screen.findByRole('heading', { name });
async function toReview() {
    await press('Subscribe');
    await press('Continue with a wallet');
    await press(/Fake Wallet/);
}

describe('an error of the page in onSubscribed', () => {
    const realTimeout = globalThis.setTimeout;

    it('changes nothing to the payment, and reaches the page', async () => {
        const bug = new Error('gtag is not defined');
        const thrown = vi.fn();
        const later = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
            run: () => void,
            wait?: number,
            ...rest: unknown[]
        ) => {
            // The one that throws it anew, caught here: a test run would fail on it.
            if (wait === undefined) {
                try {
                    run();
                } catch (error) {
                    thrown(error);
                }
                return 0;
            }
            return realTimeout(run, wait, ...rest);
        }) as unknown as typeof setTimeout);
        const told = vi.fn(() => {
            throw bug;
        });
        mount({}, told);
        await toReview();
        await press('Sign and pay 2 USDC');

        await heading('You are subscribed');
        expect(said()).toContain('Paid today');
        expect(told).toHaveBeenCalledTimes(1);
        await waitFor(() => expect(thrown).toHaveBeenCalledWith(bug));
        later.mockRestore();
    });
});

describe('a plan that cannot be read', () => {
    it.each([
        [404, 'Plan not found', false],
        [429, 'Could not read this plan', true],
        [500, 'Could not read this plan', true],
        [503, 'Could not read this plan', true],
        [403, 'Could not read this plan', false],
    ])('on a %i says "%s"', async (status, title, again) => {
        let answer: Handler = () => refusal(status, 'code', 'Mesub said so.');
        mount({ 'GET /plans/pro': (body) => answer(body) });
        await press('Subscribe');
        await heading(title);
        expect(said()).toContain('Mesub said so.');
        if (!again) {
            expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
            return;
        }
        answer = () => json(200, plan);
        await press('Try again');
        await heading('Pro');
    });
});

/** What Mesub answers a customer whose earlier payment was never confirmed to them (Mesub-io/backend#938). */
describe('a customer who may have paid already', () => {
    const UNPROVEN =
        'Solana has not confirmed your payment yet. Do not pay again. Try again in a few seconds.';
    const ELSEWHERE =
        'This wallet already has a subscription to this plan on Solana that was not made through Mesub.';
    const HELD = 'You are already subscribed to this plan.';
    const FRESH = 'POST /subscriptions/sub_1/transaction';
    const buttons = () =>
        screen
            .getAllByRole('button')
            .map((button) => button.textContent || button.getAttribute('aria-label'));
    const expiredOnChain = () =>
        json(201, {
            subscription: subscription({ status: 'pending', access: false }),
            reason: 'The transaction expired before it landed.',
            reason_code: 'transaction_expired',
        });

    /** Refused as the checkout is made, or as its transaction is built once the terms are signed. */
    async function refusedAt(route: string, answer: Handler) {
        const site = mount({ [route]: answer });
        await toReview();
        if (route === FRESH) await press('Sign and pay 2 USDC');
        return site;
    }

    describe.each(['POST /subscriptions', FRESH])('refused by %s', (route) => {
        it('is told to wait, with no other wallet, while the payment is not proven', async () => {
            const { fetch } = await refusedAt(route, () =>
                refusal(503, 'network_unavailable', UNPROVEN, { 'Retry-After': '10' }),
            );
            await heading('Could not subscribe');

            expect(screen.getByRole('alert').textContent).toBe(UNPROVEN);
            expect(said()).not.toContain('Nothing was charged');
            expect(buttons()).toEqual(expect.arrayContaining(['Close', 'Try again']));
            expect(buttons()).not.toContain('Use another wallet');
            expect(buttons()).not.toContain('Back');

            const asked = made(fetch).filter((call) => call === 'POST /subscriptions').length;
            await press('Try again');
            await waitFor(() =>
                expect(made(fetch).filter((call) => call === 'POST /subscriptions')).toHaveLength(
                    asked + 1,
                ),
            );
        });

        it('is offered neither another try nor another wallet over one made elsewhere', async () => {
            await refusedAt(route, () => refusal(409, 'transaction_refused', ELSEWHERE));
            await heading('Cannot subscribe');

            expect(screen.getByRole('alert').textContent).toBe(ELSEWHERE);
            expect(said()).not.toContain('Nothing was charged');
            expect(new Set(buttons().filter((name) => name !== 'Subscribe'))).toEqual(
                new Set(['Close']),
            );
        });

        it('is told they are subscribed, with nothing said of the money', async () => {
            await refusedAt(route, () => refusal(409, 'already_subscribed', HELD));
            await heading('Cannot subscribe');

            expect(screen.getByRole('alert').textContent).toBe(HELD);
            expect(said()).not.toContain('Nothing was charged');
            expect(buttons()).not.toContain('Try again');
            // For somebody else's subscription, on a wallet that holds it.
            expect(buttons()).toContain('Back');
        });
    });

    it('is promised nothing when their other tab paid this checkout meanwhile', async () => {
        const SETTLED = 'This subscription is not waiting for a signature.';
        const { wallet } = await refusedAt(FRESH, () =>
            refusal(409, 'not_awaiting_signature', SETTLED),
        );
        await heading('Cannot subscribe');

        expect(screen.getByRole('alert').textContent).toBe(SETTLED);
        expect(said()).not.toContain('Nothing was charged');
        // Another wallet would pay a second time.
        expect(new Set(buttons().filter((name) => name !== 'Subscribe'))).toEqual(
            new Set(['Close']),
        );
        expect(wallet.signTransaction).not.toHaveBeenCalled();
    });

    it('is told so at submit too, when they subscribed from another tab meanwhile', async () => {
        await refusedAt(SUBMIT, () => refusal(409, 'already_subscribed', HELD));
        await press('Sign and pay 2 USDC');
        await heading('Could not subscribe');

        expect(screen.getByRole('alert').textContent).toBe(HELD);
        expect(said()).not.toContain('Nothing was charged');
        expect(buttons()).toContain('Use another wallet');
    });

    it('is asked for a new approval with no word on the money once a sent one is said expired', async () => {
        const { wallet } = mount({ [SUBMIT]: expiredOnChain });
        await toReview();
        // The next one waits in the wallet, its notice on screen.
        wallet.signTransaction
            .mockImplementationOnce(wallet.signTransaction.getMockImplementation()!)
            .mockImplementationOnce(() => new Promise(() => undefined));
        await press('Sign and pay 2 USDC');
        await screen.findByText('The transaction expired before it landed: approve this one.');

        expect(said()).not.toContain('Nothing was charged');
    });

    it('is not sent to another wallet when it is said expired twice', async () => {
        mount({ [SUBMIT]: expiredOnChain });
        await toReview();
        await press('Sign and pay 2 USDC');
        await heading('Transaction expired');

        expect(screen.getByRole('alert').textContent).toBe(
            'The transaction expired again before it landed. Try again in a moment.',
        );
        expect(said()).not.toContain('Nothing was charged');
        expect(buttons()).toContain('Try again');
        expect(buttons()).not.toContain('Use another wallet');
    });

    it('is promised nothing when the one that replaces it is refused', async () => {
        let sent = 0;
        mount({
            [SUBMIT]: (body) =>
                ++sent === 1
                    ? expiredOnChain()
                    : refusal(409, 'transaction_refused', `Refused ${String(Boolean(body))}.`),
        });
        await toReview();
        await press('Sign and pay 2 USDC');
        await heading('Could not subscribe');

        expect(said()).not.toContain('Nothing was charged');
        expect(buttons()).not.toContain('Use another wallet');
    });
});

/** What an earlier payment has nothing to do with reads as it always did. */
describe('a refusal that says nothing of an earlier payment', () => {
    it.each([
        [409, 'insufficient_balance', 'Cannot subscribe', 'Back'],
        [409, 'plan_closed', 'Cannot subscribe', 'Back'],
        [500, 'internal_error', 'Could not subscribe', 'Use another wallet'],
        [502, 'unavailable', 'Could not subscribe', 'Use another wallet'],
    ])('still says that nothing was charged: %s %s', async (status, code, title, way) => {
        mount({ 'POST /subscriptions': () => refusal(status, code, 'Its own words.') });
        await toReview();
        await heading(title);

        expect(said()).toContain('Its own words.');
        expect(said()).toContain('Nothing was charged.');
        expect(screen.getAllByRole('button', { name: way }).length).toBeGreaterThan(0);
    });

    it('says so too when the transaction was refused before it was sent', async () => {
        mount({ [SUBMIT]: () => refusal(409, 'transaction_refused', 'This wallet holds less.') });
        await toReview();
        await press('Sign and pay 2 USDC');
        await heading('Could not subscribe');

        expect(said()).toContain('Nothing was charged.');
        expect(screen.getByRole('button', { name: 'Use another wallet' })).toBeTruthy();
    });

    it('and when it expired before Mesub sent it, by its error code', async () => {
        const { wallet } = mount({
            [SUBMIT]: () => refusal(409, 'transaction_expired', 'Expired.'),
        });
        await toReview();
        wallet.signTransaction
            .mockImplementationOnce(wallet.signTransaction.getMockImplementation()!)
            .mockImplementationOnce(() => new Promise(() => undefined));
        await press('Sign and pay 2 USDC');
        await screen.findByText(
            'The transaction expired before it was sent. Nothing was charged: approve this one.',
        );
    });
});

describe('a checkout refused before anything is signed', () => {
    it.each([
        ['comeback_in_flight', 'Try again'],
        ['comeback_landed', 'Close'],
    ])('promises nothing on the money on %s', async (code, action) => {
        mount({
            'POST /subscriptions': () => refusal(409, code, 'A payment of yours is on its way.'),
        });
        await toReview();
        await heading('Still confirming');

        expect(said()).toContain('A payment of yours is on its way.');
        expect(said()).not.toContain('Nothing was charged');
        expect(screen.getAllByRole('button', { name: action }).length).toBeGreaterThan(0);
        // Another wallet would pay a second time.
        expect(screen.queryByRole('button', { name: 'Use another wallet' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Back' })).toBeNull();
        if (action === 'Close') {
            expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
        }
    });

    it.each(['POST /subscriptions', SUBMIT])(
        'tells who has lifetime access so, not their merchant: %s',
        async (route) => {
            mount({
                [route]: () =>
                    refusal(409, 'lifetime_access_held', 'This customer holds lifetime access.'),
            });
            await toReview();
            if (route === SUBMIT) await press('Sign and pay 2 USDC');

            await waitFor(() =>
                expect(screen.getByRole('alert').textContent).toBe(
                    'You already have lifetime access. There is nothing to subscribe to.',
                ),
            );
        },
    );
});

it('frees Check again when the step it waited on is left', async () => {
    const down = () => new Response('<h1>504</h1>', { status: 504 });
    let answer: Handler = down;
    const { fetch, wallet } = mount({ [SUBMIT]: (body) => answer(body) });
    await toReview();
    await press('Sign and pay 2 USDC');
    await heading('Still confirming');

    // Expired, and the wallet never answers for the next one.
    answer = () =>
        json(201, {
            subscription: subscription({ status: 'pending', access: false }),
            reason: 'Expired.',
            reason_code: 'transaction_expired',
        });
    wallet.signTransaction.mockImplementationOnce(() => new Promise(() => undefined));
    await press('Check again');
    await heading('Approve the payment in Fake Wallet');
    await press('Back');

    answer = down;
    await press(/Fake Wallet/);
    await press('Sign and pay 2 USDC');
    await heading('Still confirming');
    const check = screen.getByRole<HTMLButtonElement>('button', { name: 'Check again' });
    expect(check.disabled).toBe(false);
    answer = paid;
    await act(async () => fireEvent.click(check));
    await heading('You are subscribed');
    expect(made(fetch).filter((call) => call === SUBMIT)).toHaveLength(4);
});
