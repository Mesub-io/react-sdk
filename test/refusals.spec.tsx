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
