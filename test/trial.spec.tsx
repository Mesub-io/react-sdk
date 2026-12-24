import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
    ManageButton,
    ManageSubscriptions,
    MesubProvider,
    SubscribeButton,
    type MesubPlan,
    type MesubSubscription,
} from '../src';
import { moment } from '../src/format';
import { noteOf } from '../src/subscriptions';
import { cadenceOf, firstChargeAt, termsCadence, trialDays, checkoutRefusal } from '../src/trial';
import type { PreparedSubscription } from '../src/types';
import {
    bodies,
    checkout,
    ENDPOINT,
    FRESH,
    json,
    made,
    never,
    plan as noTrial,
    prepared as preparedNow,
    refusal,
    server,
    subscription,
    TX_BASE64,
    type Handler,
} from './helpers';
import { registerWallet, type FakeWalletOptions } from './wallets';

/**
 * A free trial, end to end: nothing the subscriber reads may say something was
 * paid. The same steps run without a trial at the end, word for word as before.
 */

const DAY = 86_400_000;
const iso = (days: number) => new Date(Date.now() + days * DAY).toISOString();
/** To the minute, as the terms write an instant. */
const minute = (days: number) => `${iso(days).slice(0, 16)}:00.000Z`;

const plan: MesubPlan = { ...noTrial, amount: '10000000', amount_display: '10', period_hours: 720 };
const withTrial: MesubPlan = { ...plan, trial_days: 7 };

/** The terms as the contract writes them, the first charge `at`. */
function trialTerms(days: number, at: string, single = false): string {
    const when = `${at.slice(0, 10)} ${at.slice(11, 16)} UTC`;
    return [
        'Mesub: the terms of the subscription you are about to sign.',
        ...(single ? ['Amount: 10 USDC, a single charge'] : ['Amount: 10 USDC every 30 days']),
        `Free trial: ${days} days. Cancel before it ends and Mesub will charge you nothing`,
        ...(single
            ? [`Single charge: 10 USDC when the trial ends, on ${when} at the earliest`]
            : [
                  `First charge: 10 USDC when the trial ends, on ${when} at the earliest`,
                  'Then: 10 USDC every 30 days, until you cancel',
              ]),
        'Subscription: Pro, from Fraise',
        `Token: USDC, mint ${plan.mint}`,
        'Cancel any time: https://mesub.io/subscriptions',
        'Nonce: 42',
    ].join('\n');
}

function prepared(days: number | null, at = minute(days ?? 0), single = false) {
    const answer: PreparedSubscription = { ...preparedNow(), trial_days: days };
    if (days) answer.terms.message = trialTerms(days, at, single);
    return answer;
}

/** A subscription in its trial, as Mesub serves it. */
const trialing = (overrides: Partial<MesubSubscription> = {}): MesubSubscription => {
    const ends = overrides.trial_ends_at ?? iso(7);
    return subscription({
        status: 'trialing',
        payment_status: 'none',
        current_period_start: null,
        current_period_end: null,
        next_charge_at: ends,
        access_until: ends,
        trial_ends_at: ends,
        created_at: iso(0),
        confirmed_at: iso(0),
        closable: false,
        closable_from: null,
        ...overrides,
    });
};

const SUBMIT = 'POST /subscriptions/sub_1/submit';

function setup({
    served = withTrial,
    answer = prepared(7),
    settled = trialing(),
    overrides = {},
    wallet = {},
}: {
    served?: MesubPlan;
    answer?: PreparedSubscription;
    settled?: MesubSubscription;
    overrides?: Record<string, Handler>;
    wallet?: FakeWalletOptions;
} = {}) {
    const fetch = server(
        checkout({
            'GET /plans/pro': () => json(200, served),
            'POST /subscriptions': () => json(201, answer),
            [SUBMIT]: () => json(201, { subscription: settled }),
            ...overrides,
        }),
    );
    const onSubscribed = vi.fn();
    const fake = registerWallet(wallet);
    render(
        <MesubProvider endpoint={ENDPOINT} fetch={fetch}>
            <SubscribeButton plan="pro" onSubscribed={onSubscribed} />
        </MesubProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Subscribe' }));
    return { fetch, onSubscribed, wallet: fake };
}

const press = async (name: string | RegExp) =>
    fireEvent.click(await screen.findByRole('button', { name }));
const heading = (name: string | RegExp) => screen.findByRole('heading', { name });
const said = () => screen.getByRole('dialog').textContent ?? '';

async function toReview() {
    await press('Continue with a wallet');
    await press(/Fake Wallet/);
    await screen.findByText('Pays from');
}

/** Each row of the list on screen, `name: value`, the terms left out. */
const rows = () =>
    Array.from(
        screen
            .getByRole('dialog')
            .querySelectorAll(':not([data-mesub-terms]) > dl > [data-mesub-row]'),
    ).map(
        (row) => `${row.querySelector('dt')!.textContent}: ${row.querySelector('dd')!.textContent}`,
    );

/** Said on a checkout that pays now, false on one that starts a trial. */
const PAID_WORDS = /pay \d|the payment|paid|payment may|next charge|every month|receipt/i;

describe('a checkout that starts a free trial', () => {
    it('says it from the plan to Done, and never that anything is paid', async () => {
        const ends = minute(7);
        const { fetch, wallet, onSubscribed } = setup({
            answer: prepared(7, ends),
            settled: trialing({ trial_ends_at: ends }),
        });

        await heading('Pro');
        expect(said()).toContain('Free for 7 days');
        expect(said()).toContain('then 10 USDC every 30 days');
        expect(said()).toContain('Cancel anytime before day 7 and Mesub will charge you nothing.');
        // Before the wallet is known: one that comes back has no trial.
        expect(screen.getByText('For new subscribers')).toBeTruthy();
        expect(said()).not.toMatch(PAID_WORDS);

        await toReview();
        expect(said()).not.toContain('For new subscribers');
        expect(rows()).toEqual(['Pays from: Wa11…1111', `First charge: ${moment(ends)}`]);
        expect(said()).toContain(
            'Two approvals in Fake Wallet: the terms, then the subscription. Cancel anytime before day 7 and Mesub will charge you nothing.',
        );
        expect(said()).not.toMatch(PAID_WORDS);
        // The terms are the message's own lines.
        const terms = screen.getByRole('dialog').querySelector('[data-mesub-terms]')!;
        expect(terms.textContent).toContain(
            'Free trial7 days. Cancel before it ends and Mesub will charge you nothing',
        );
        expect(terms.textContent).toContain('First charge10 USDC when the trial ends, on ');
        expect(terms.textContent).toContain('Then10 USDC every 30 days, until you cancel');

        // Held open, to read what the wallet's step says.
        let approve!: () => void;
        const sign = wallet.signTransaction.getMockImplementation()!;
        wallet.signTransaction.mockImplementation(async (...inputs) => {
            await new Promise<void>((resolve) => (approve = resolve));
            return sign(...inputs);
        });
        await press('Start free trial');
        await heading('Approve the subscription in Fake Wallet');
        expect(said()).toContain('Step 2 of 2: free for 7 days, then 10 USDC every 30 days.');
        expect(said()).not.toMatch(PAID_WORDS);
        approve();

        await heading('Your free trial has started');
        expect(said()).toContain('Pro, 10 USDC every 30 days after the free trial');
        expect(rows()).toEqual([
            `Free until: ${moment(ends)}`,
            'First charge: 10 USDC',
            'Pays from: Wa11…1111',
            'Transaction: View',
        ]);
        expect(said()).not.toMatch(PAID_WORDS);
        expect(onSubscribed).toHaveBeenCalledWith(expect.objectContaining({ status: 'trialing' }));

        await press('Done');
        expect(document.querySelector('[data-mesub-receipt]')!.textContent).toBe(
            `First charge ${moment(ends)} · Transaction`,
        );
        // Mesub builds no trial for a widget that does not say it can show one.
        for (const key of ['POST /subscriptions', FRESH]) {
            expect(bodies(fetch, key)).toEqual([
                expect.objectContaining({ features: expect.arrayContaining(['trial']) }),
            ]);
        }
    });

    it('announces it in the body only: no header a site on another origin would have to allow', async () => {
        const { fetch } = setup();
        await toReview();

        for (const [, init] of fetch.mock.calls) {
            const names = Object.keys(init.headers as Record<string, string>);
            expect(['Accept', 'Content-Type']).toEqual(expect.arrayContaining(names));
        }
    });

    it("goes by the checkout's own length, not the plan's", async () => {
        setup({ served: plan, answer: prepared(14) });

        await heading('Pro');
        expect(said()).toContain('every month');
        expect(said()).not.toContain('Free for');
        await toReview();
        expect(said()).toContain('Free for 14 days');
        expect(said()).toContain('Cancel anytime before day 14 and Mesub will charge you nothing.');
        expect(screen.getByRole('button', { name: 'Start free trial' })).toBeTruthy();
    });

    it('says so when the plan has one and this checkout does not, and pays as usual', async () => {
        setup({ answer: prepared(null), settled: subscription({ next_charge_at: iso(30) }) });

        await toReview();
        expect(said()).toContain(
            'This checkout has no free trial: the first payment is taken now.',
        );
        await press('Sign and pay 10 USDC');
        await heading('You are subscribed');
        expect(rows()[0]).toBe('Paid today: 10 USDC');
    });

    it('is one charge when the plan ends before a second one', async () => {
        const at = minute(7);
        setup({
            served: { ...withTrial, ends_at: iso(20) },
            answer: prepared(7, at, true),
            settled: trialing({ trial_ends_at: at }),
        });

        await heading('Pro');
        expect(said()).toContain('then 10 USDC once');
        await toReview();
        expect(rows()).toContain(`First charge: ${moment(at)}`);
        await press('Start free trial');
        await heading('Your free trial has started');
        expect(said()).toContain('Pro, 10 USDC once after the free trial');
    });

    it('counts the trial before deciding on one charge', async () => {
        // 30 days fit before the end, 7 more do not.
        setup({ served: { ...withTrial, ends_at: iso(33) } });

        await heading('Pro');
        expect(said()).toContain('then 10 USDC once');
    });

    it('believes Mesub once settled: a trial it names was not paid today', async () => {
        const answer = prepared(null);
        setup({ served: plan, answer });
        await toReview();
        await press('Sign and pay 10 USDC');

        await heading('Your free trial has started');
        expect(said()).not.toContain('Paid today');
    });

    it('names no payment when it did not start, nor while it may have', async () => {
        let answer: Handler = () => json(201, { subscription: trialing(), reason: 'It failed.' });
        setup({ overrides: { [SUBMIT]: (body) => answer(body) } });
        await toReview();
        await press('Start free trial');

        await heading('Your free trial did not start');
        expect(said()).toContain('Nothing was charged.');
        expect(said()).not.toMatch(PAID_WORDS);

        answer = () =>
            json(201, {
                subscription: trialing(),
                reason: 'Not yet.',
                reason_code: 'nothing_landed',
            });
        await press('Try again');
        await press('Start free trial');
        await heading('Still confirming');
        expect(said()).toContain('you are never subscribed twice');
        expect(said()).toContain('Your free trial may still start.');
        expect(said()).not.toMatch(PAID_WORDS);

        answer = () => refusal(502, 'network', 'No answer.');
        await press('Check again');
        await waitFor(() => expect(said()).toContain('No answer yet'));
        expect(said()).not.toMatch(PAID_WORDS);

        answer = () => refusal(503, 'unavailable', 'Too many submits.', { 'Retry-After': '30' });
        await press('Check again');
        await heading('Busy right now');
        expect(said()).toContain('the same transaction is sent, never a second one');
        expect(said()).not.toMatch(PAID_WORDS);
    });

    it('waits for its date once it landed, and never starts a second one', async () => {
        let answer: Handler = () =>
            json(201, {
                subscription: trialing({ status: 'pending' }),
                reason: 'We could not read when it started yet.',
                reason_code: 'trial_unverified',
            });
        const { wallet } = setup({ overrides: { [SUBMIT]: (body) => answer(body) } });
        await toReview();
        await press('Start free trial');

        await heading('Still confirming');
        expect(said()).toContain('Your free trial is on Solana');
        expect(said()).not.toMatch(PAID_WORDS);
        expect(screen.queryByRole('button', { name: /Try again|another wallet/ })).toBeNull();

        answer = () => json(201, { subscription: trialing() });
        await press('Check again');
        await heading('Your free trial has started');
        expect(wallet.signTransaction).toHaveBeenCalledTimes(1);
    });

    it('keeps its words when the transaction expired and another is signed', async () => {
        let submits = 0;
        const { wallet } = setup({
            overrides: {
                [SUBMIT]: () =>
                    ++submits === 1
                        ? refusal(409, 'transaction_expired', 'Expired.')
                        : json(201, { subscription: trialing() }),
            },
        });
        await toReview();
        await press('Start free trial');

        await heading('Your free trial has started');
        expect(wallet.signTransaction).toHaveBeenCalledTimes(2);
        expect(wallet.signMessage).toHaveBeenCalledTimes(1);
    });

    it('names no payment while the transaction is built', async () => {
        setup({ overrides: { [FRESH]: never } });
        await toReview();
        await press('Start free trial');

        await heading('Preparing the subscription');
        expect(said()).not.toMatch(PAID_WORDS);
    });
});

describe('a trial Mesub refuses', () => {
    const API_WORDS =
        'This plan has a free trial, and the app that opened this checkout cannot show it. Update @mesub/node to 0.3.0 and @mesub/react to 0.2.0.';

    it.each([
        [
            409,
            'trial_client_outdated',
            'Cannot start the free trial',
            /cannot start this free trial/,
        ],
        [400, 'trial_length_unavailable', 'Cannot start the free trial', /cannot start this free/],
        [409, 'trial_not_available', 'No free trial here', /for new subscribers/],
    ])(
        '%i %s: says it to the subscriber, and why to the developer',
        async (status, code, title, words) => {
            const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
            const { wallet } = setup({
                overrides: { 'POST /subscriptions': () => refusal(status, code, API_WORDS) },
            });
            await press('Continue with a wallet');
            await press(/Fake Wallet/);

            await heading(title);
            const alert = screen.getByRole('alert').textContent!;
            expect(alert).toMatch(words);
            expect(alert).toContain('Contact Fraise');
            expect(said()).toContain('Nothing was charged.');
            expect(said()).not.toMatch(/@mesub|update/i);
            // Asking again changes nothing.
            expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
            expect(wallet.signMessage).not.toHaveBeenCalled();

            expect(logged).toHaveBeenCalledWith(
                '[@mesub/react]',
                expect.objectContaining({ code, status, message: API_WORDS }),
            );
            logged.mockRestore();
        },
    );

    it('sends the subscriber the merchant stopped back to the merchant, with or without a trial', async () => {
        const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        setup({
            served: plan,
            overrides: {
                'POST /subscriptions': () =>
                    refusal(409, 'stopped_by_merchant', 'Send reopen: true from your server.'),
            },
        });
        await press('Continue with a wallet');
        await press(/Fake Wallet/);

        await heading('Cannot subscribe');
        expect(screen.getByRole('alert').textContent).toBe(
            'Fraise stopped this subscription. Contact them to subscribe again.',
        );
        expect(said()).toContain('Nothing was charged.');
        expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
        // A decision of the merchant's, not a setup to fix.
        expect(logged).not.toHaveBeenCalled();
        logged.mockRestore();
    });

    it('leaves every other refusal in the words of Mesub', () => {
        expect(checkoutRefusal('already_subscribed', 'Fraise')).toBeNull();
        expect(checkoutRefusal(null, 'Fraise')).toBeNull();
    });
});

describe('a trial in the list and in Manage', () => {
    const built = () => json(201, { transaction: TX_BASE64, last_valid_block_height: '100' });

    function list(held: MesubSubscription[], overrides: Record<string, Handler> = {}) {
        const fetch = server({
            'GET /plans/pro': () => json(200, withTrial),
            'GET /subscriptions': () => json(200, { subscriptions: held }),
            'GET /subscriptions/sub_1': () =>
                json(200, {
                    subscription: held[0],
                    upcoming: [
                        {
                            kind: 'charge',
                            due_at: held[0]!.next_charge_at,
                            amount: plan.amount,
                            amount_display: plan.amount_display,
                        },
                    ],
                    payments: [],
                    paid: { count: 0, amount: null },
                }),
            ...overrides,
        });
        registerWallet({ connected: true });
        render(
            <MesubProvider endpoint={ENDPOINT} fetch={fetch}>
                <ManageSubscriptions />
                <ManageButton />
            </MesubProvider>,
        );
        return fetch;
    }

    it('is listed, dated, and cancelled with nothing charged', async () => {
        const row = trialing();
        const until = moment(row.trial_ends_at);
        const fetch = list([row], {
            'POST /subscriptions/sub_1/cancel': built,
            'POST /subscriptions/sub_1/cancel/confirm': () =>
                json(201, {
                    subscription: { ...row, status: 'cancelled', next_charge_at: null },
                }),
        });

        const item = within(await screen.findByRole('list', { name: 'Your subscriptions' }));
        expect(item.getByText('Free trial').getAttribute('data-mesub-status')).toBe('trialing');
        expect(item.getByText('First charge').nextElementSibling!.textContent).toBe(until);
        expect(
            item.getByText(
                `Free trial until ${until}. Cancel before then and Mesub will charge you nothing.`,
            ),
        ).toBeTruthy();
        expect(await item.findByText('every 30 days')).toBeTruthy();
        expect(item.getByText('Pays from')).toBeTruthy();

        fireEvent.click(item.getByRole('button', { name: 'Cancel' }));
        expect(said()).toContain(`You keep access until ${until}. Mesub will charge you nothing.`);
        await press('Cancel subscription');
        await heading('Subscription cancelled');
        expect(said()).toContain(`You keep access until ${until}.`);
        expect(made(fetch)).toContain('POST /subscriptions/sub_1/cancel/confirm');
    });

    it('is the one Manage opens, over a newer one that ended', async () => {
        const row = trialing({ created_at: iso(-2) });
        const over = subscription({ id: 'sub_2', status: 'ended', created_at: iso(-1) });
        list([row, over]);

        await press('Manage subscription');
        const dialog = within(await screen.findByRole('dialog'));
        expect(await dialog.findByText('Free trial')).toBeTruthy();
        expect(dialog.getByRole('button', { name: 'Cancel subscription' })).toBeTruthy();
        // The charge to come is the first one.
        expect(await dialog.findByText('First charge')).toBeTruthy();
        expect(dialog.queryByText('Next charge')).toBeNull();
        expect(said()).not.toContain('every month');
    });

    describe('once its end is past, on a page left open', () => {
        const PROMISE = /nothing (more )?is charged|charges? you nothing/i;
        const late = 'Your free trial has ended: the first charge may already have been taken.';

        it('stops promising, in the list and in a cancel window already open', async () => {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            list([trialing({ trial_ends_at: iso(1) })]);
            const item = await screen.findByRole('listitem');
            expect(item.textContent).toMatch(PROMISE);
            fireEvent.click(within(item).getByRole('button', { name: 'Cancel' }));
            expect(said()).toMatch(PROMISE);

            await act(() => vi.advanceTimersByTimeAsync(DAY + 5_000));

            expect(item.textContent).toContain(late);
            expect(item.textContent).not.toMatch(PROMISE);
            expect(said()).toContain(`${late} Cancelling stops any charge after it.`);
            expect(said()).not.toMatch(PROMISE);
        });

        it('says the same on a parked one as its cancel window does', async () => {
            const row = trialing({ paused: true, trial_ends_at: iso(-0.1) });
            list([row]);
            const item = await screen.findByRole('listitem');

            expect(item.textContent).toContain(late);
            expect(item.textContent).not.toMatch(PROMISE);
            fireEvent.click(within(item).getByRole('button', { name: 'Cancel' }));
            expect(said()).toContain(late);
            // Parked with its trial still running: nothing is charged, on both.
            const running = trialing({ paused: true });
            expect(noteOf({ ...running, action: 'cancel', payable: false })).toMatch(PROMISE);
        });

        it('says the first charge was taken when the cancel comes back with a paid period', async () => {
            const row = trialing({ trial_ends_at: iso(-0.1) });
            const until = iso(29);
            list([row], {
                'POST /subscriptions/sub_1/cancel': built,
                'POST /subscriptions/sub_1/cancel/confirm': () =>
                    json(201, {
                        subscription: {
                            ...row,
                            status: 'cancelled',
                            next_charge_at: null,
                            current_period_start: row.trial_ends_at,
                            current_period_end: until,
                            access_until: until,
                        },
                    }),
            });
            fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
            await press('Cancel subscription');
            await heading('Subscription cancelled');

            expect(said()).toContain(
                `Your free trial had ended, and the first charge was taken. You keep access until ${moment(until)}.`,
            );
            expect(said()).not.toMatch(PROMISE);
        });

        it.each([
            [false, 'Your free trial has ended, and this subscription gives no access.'],
            [true, 'Your free trial has ended.'],
        ])(
            'promises nothing when the cancel comes back unpaid, access %s',
            async (access, words) => {
                const row = trialing({ trial_ends_at: iso(-0.1) });
                list([row], {
                    'POST /subscriptions/sub_1/cancel': built,
                    'POST /subscriptions/sub_1/cancel/confirm': () =>
                        json(201, {
                            subscription: {
                                ...row,
                                status: 'cancelled',
                                access,
                                next_charge_at: null,
                            },
                        }),
                });
                fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
                await press('Cancel subscription');
                await heading('Subscription cancelled');

                expect(said()).toContain(words);
                expect(said()).not.toContain('You keep access until');
                expect(said()).not.toMatch(PROMISE);
            },
        );

        it('sends a resume left open to a new subscribe', async () => {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            list([trialing({ status: 'cancelled', next_charge_at: null, trial_ends_at: iso(1) })]);
            fireEvent.click(await screen.findByRole('button', { name: 'Resume' }));
            expect(said()).toContain('Your free trial goes on.');

            await act(() => vi.advanceTimersByTimeAsync(DAY + 5_000));
            expect(said()).toContain('Your free trial has ended. To come back, subscribe again');
        });
    });

    describe('on a plan that ends before it', () => {
        const cut = () =>
            trialing({ trial_ends_at: iso(7), access_until: iso(5), next_charge_at: null });

        it('dates it by its access and announces no charge', async () => {
            const row = cut();
            const until = moment(row.access_until);
            list([row]);
            const item = await screen.findByRole('listitem');

            expect(within(item).getByText('Access until').nextElementSibling!.textContent).toBe(
                until,
            );
            expect(item.textContent).toContain(
                `Free trial until ${until}, when the plan ends: no payment is taken.`,
            );
            expect(item.textContent).not.toContain(moment(row.trial_ends_at));
            expect(item.textContent).not.toContain('First charge');
        });

        it('announces none even when a date for it is served', async () => {
            const row = { ...cut(), next_charge_at: iso(7) };
            list([row]);
            expect((await screen.findByRole('listitem')).textContent).not.toContain('First charge');

            await press('Manage subscription');
            const dialog = within(await screen.findByRole('dialog'));
            await dialog.findByText('Free trial');
            await dialog.findByText('Access until');
            expect(said()).not.toContain('First charge');
        });

        it('promises no first charge on a resume', async () => {
            const row = { ...cut(), status: 'cancelled' as const };
            list([row]);
            fireEvent.click(await screen.findByRole('button', { name: 'Resume' }));

            expect(said()).toContain(
                `Your free trial goes on until ${moment(row.access_until)}, when the plan ends: no payment is taken.`,
            );
        });
    });

    it('says its payments are on hold, as on any other', () => {
        const row = trialing({ blocked_since: iso(-1) });

        expect(noteOf({ ...row, action: 'cancel', payable: false })).toContain(
            'Payments are on hold for now.',
        );
    });

    it('promises nothing on a trial with no charge after it', () => {
        const row = trialing({ next_charge_at: null });
        const held = { ...row, action: 'cancel', payable: false } as const;

        expect(noteOf(held)).toBe(`Free trial until ${moment(row.trial_ends_at)}.`);
    });

    it('says a trial cancelled while it runs, then over, and never a missed payment', async () => {
        const running = trialing({ status: 'cancelled', next_charge_at: null });
        const over = trialing({
            id: 'sub_2',
            status: 'cancelled',
            next_charge_at: null,
            access: false,
            trial_ends_at: iso(-1),
            closable_from: iso(20),
        });
        list([running, over]);
        await screen.findByRole('list', { name: 'Your subscriptions' });
        const [first, second] = screen.getAllByRole('listitem');

        expect(first!.textContent).toContain(
            'Cancelled during the free trial: Mesub will charge you nothing. Resume before it ends',
        );
        fireEvent.click(within(first!).getByRole('button', { name: 'Resume' }));
        expect(said()).toContain(
            `Your free trial goes on. The first charge is on ${moment(running.trial_ends_at)}.`,
        );

        expect(second!.textContent).toContain(
            'Your free trial is over. To come back, subscribe again',
        );
        // Nothing was paid from it, cancelled or not.
        for (const each of [first!, second!]) {
            expect(within(each).getByText('Pays from')).toBeTruthy();
            expect(each.textContent).not.toContain('Paid from');
        }
        expect(second!.textContent).not.toContain('missed');
        // Its period on Solana runs past its access: Close waits for Mesub's date.
        expect(second!.textContent).toContain(`Close from${moment(over.closable_from)}`);
        expect(within(second!).queryByRole('button')).toBeNull();
    });

    it('offers no Resume once the trial is over, the page still open: coming back is a payment', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        list([trialing({ status: 'cancelled', next_charge_at: null, trial_ends_at: iso(1) })]);
        const item = within(await screen.findByRole('listitem'));
        expect(item.getByRole('button', { name: 'Resume' })).toBeTruthy();

        await act(() => vi.advanceTimersByTimeAsync(DAY + 5_000));
        expect(item.queryByRole('button')).toBeNull();
        expect(item.getByText(/Your free trial is over\. To come back/)).toBeTruthy();
    });

    it('offers no Resume on a cancellation the merchant had stopped', async () => {
        list([trialing({ status: 'cancelled', stop_reason: 'merchant', next_charge_at: null })]);
        const item = await screen.findByRole('listitem');

        expect(within(item).queryByRole('button', { name: 'Resume' })).toBeNull();
        expect(item.textContent).toContain('Cancelled, after the merchant stopped it.');
        expect(item.textContent).not.toContain('Resume');
    });

    it('says the first charge again on a cancelled trial resumed', async () => {
        const running = trialing({ status: 'cancelled', next_charge_at: null });
        const back = trialing({ trial_ends_at: running.trial_ends_at! });
        list([running], {
            'POST /subscriptions/sub_1/resume': built,
            'POST /subscriptions/sub_1/resume/confirm': () => json(201, { subscription: back }),
        });
        fireEvent.click(await screen.findByRole('button', { name: 'Resume' }));
        await press('Resume subscription');
        await heading('Subscription resumed');
        expect(said()).toContain(`First charge ${moment(running.trial_ends_at)}.`);
    });

    it('says "Paid from" once a payment landed, after a trial as without one', async () => {
        const paid = { current_period_start: iso(-1), trial_ends_at: iso(-1) };
        list([trialing({ status: 'active', ...paid }), subscription({ id: 'sub_2' })]);

        await screen.findByRole('list', { name: 'Your subscriptions' });
        expect(screen.getAllByText('Paid from')).toHaveLength(2);
        expect(screen.queryByText('Pays from')).toBeNull();
    });

    it('says what a cancel does to one the merchant stopped, before and after', async () => {
        const row = trialing({ status: 'stopped', stop_reason: 'merchant', next_charge_at: null });
        list([row], {
            'POST /subscriptions/sub_1/cancel': built,
            'POST /subscriptions/sub_1/cancel/confirm': () =>
                json(201, { subscription: { ...row, status: 'cancelled' } }),
        });
        fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
        expect(said()).toContain('The cancel takes effect when the current period on Solana ends');
        expect(said()).not.toMatch(/nothing (more )?is charged|charges? you nothing/i);

        await press('Cancel subscription');
        await heading('Subscription cancelled');
        expect(said()).toContain(
            "The plan's owner could still charge it until its current period on Solana ends.",
        );
    });

    it('says why one resumed after its trial does not run, with Cancel and no Resume', async () => {
        const row = trialing({
            status: 'stopped',
            stop_reason: 'trial_over',
            access: false,
            next_charge_at: null,
            trial_ends_at: iso(-2),
            resume_until: null,
        });
        list([row]);
        const item = await screen.findByRole('listitem');

        expect(item.textContent).toContain(
            "Stopped: you resumed it after its free trial had ended, so it gives no access and Mesub charges nothing. The plan's owner could still charge it until you cancel it.",
        );
        expect(item.textContent).toContain('To come back, subscribe again');
        expect(item.textContent).not.toContain('missed');
        expect(within(item).queryByRole('button', { name: 'Resume' })).toBeNull();

        fireEvent.click(within(item).getByRole('button', { name: 'Cancel' }));
        expect(said()).toContain("until then, the plan's owner could still charge it");
        expect(said()).not.toContain('Nothing more is charged');
    });

    it('says who stopped it when a resume is refused for that', async () => {
        list([trialing({ status: 'cancelled', next_charge_at: null })], {
            'POST /subscriptions/sub_1/resume': () =>
                refusal(409, 'stopped_by_merchant', 'Send reopen: true from your server.'),
        });
        fireEvent.click(await screen.findByRole('button', { name: 'Resume' }));
        await press('Resume subscription');

        await heading('Cannot resume it');
        expect(screen.getByRole('alert').textContent).toBe(
            'Fraise stopped this subscription. Contact them to subscribe again.',
        );
    });

    it('never speaks of subscribing again on one the merchant stopped, cancelled or ended', () => {
        const over = { access: false, trial_ends_at: iso(-1), stop_reason: 'merchant' } as const;
        const held = { action: null, payable: false } as const;

        for (const status of ['stopped', 'cancelled', 'ended'] as const) {
            expect(noteOf({ ...trialing({ ...over, status }), ...held })).not.toMatch(
                /subscribe|resume/i,
            );
        }
        // Its account is closed: nobody can charge it.
        expect(
            noteOf({ ...trialing({ ...over, status: 'ended', closable: false }), ...held }),
        ).toBe('Ended. Nothing more is charged.');
    });

    it('never guesses when a cancelled trial can be closed', async () => {
        const over = trialing({ status: 'cancelled', access: false, trial_ends_at: iso(-1) });
        list([over]);
        const item = within(await screen.findByRole('listitem'));

        expect(item.queryByRole('button', { name: 'Close' })).toBeNull();
    });

    it('says the merchant stopped it, and until when it is open', () => {
        const stopped = {
            status: 'stopped',
            stop_reason: 'merchant',
            next_charge_at: null,
        } as const;
        const held = { action: 'cancel', payable: false } as const;
        const open = trialing(stopped);

        expect(noteOf({ ...open, ...held })).toContain(
            `Stopped by the merchant, and you keep access until ${moment(open.access_until)}. Mesub charges nothing more, but the plan's owner could still charge it until you cancel it. A cancel takes effect when the current period on Solana ends.`,
        );
        expect(noteOf({ ...open, ...held, access: false })).toContain(
            'this subscription no longer gives access',
        );
        // Cancelled, its account still open: the plan's owner can pull until the period ends.
        const cancelled = noteOf({ ...open, ...held, status: 'cancelled', action: null });
        expect(cancelled).toContain(
            "The plan's owner could still charge it until its current period on Solana ends.",
        );
        expect(cancelled).not.toContain('until you cancel');
        expect(cancelled).not.toContain('Nothing more is charged');
    });
});

describe('resume_until, how long a cancellation can be taken back', () => {
    /** Paid on day 7, cancelled on day 15: resumed until day 30, access until day 37. */
    const cancelledPaid = (overrides: Partial<MesubSubscription> = {}) =>
        subscription({
            status: 'cancelled',
            next_charge_at: null,
            trial_ends_at: iso(-8),
            current_period_start: iso(-8),
            current_period_end: iso(22),
            access_until: iso(22),
            closable: false,
            closable_from: iso(15),
            resume_until: iso(15),
            ...overrides,
        });

    function list(held: MesubSubscription[]) {
        const fetch = server({
            'GET /plans/pro': () => json(200, withTrial),
            'GET /subscriptions': () => json(200, { subscriptions: held }),
        });
        registerWallet({ connected: true });
        render(
            <MesubProvider endpoint={ENDPOINT} fetch={fetch}>
                <ManageSubscriptions />
            </MesubProvider>,
        );
        return fetch;
    }
    const item = () => screen.findByRole('listitem');

    it('offers Resume until that date, then nothing while the access still runs', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        const row = cancelledPaid();
        list([row]);
        const card = await item();
        const access = moment(row.access_until);
        expect(within(card).getByRole('button', { name: 'Resume' })).toBeTruthy();
        expect(card.textContent).toContain(
            `Resume before ${moment(row.resume_until)} to keep the subscription.`,
        );
        // Closing waits for the access that was paid.
        expect(within(card).getByText('Close from').nextElementSibling!.textContent).toBe(access);

        // The page stays open: day 30 passes, then day 37.
        await act(() => vi.advanceTimersByTimeAsync(15 * DAY + 5_000));
        expect(within(card).queryByRole('button')).toBeNull();
        expect(within(card).getByText('Access until')).toBeTruthy();
        expect(card.textContent).toContain(
            'It can no longer be resumed, and you keep access until',
        );

        await act(() => vi.advanceTimersByTimeAsync(7 * DAY + 5_000));
        expect(within(card).getByRole('button', { name: 'Close' })).toBeTruthy();
    });

    it('offers no Close either while access runs, once the chain would allow it', async () => {
        list([cancelledPaid({ closable: true, closable_from: null, resume_until: null })]);
        const card = await item();

        expect(within(card).queryByRole('button')).toBeNull();
        expect(card.textContent).not.toContain('Cancelled, and over');
    });

    it('keeps the paid access on screen when it is served as ended meanwhile', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        const { resume_until: _, ...row } = cancelledPaid({
            status: 'ended',
            end_reason: 'cancelled',
            closable: true,
            closable_from: null,
            access_until: iso(7),
        });
        list([row]);
        const card = await item();
        const until = moment(row.access_until);
        expect(within(card).queryByRole('button')).toBeNull();
        expect(within(card).getByText('Access until').nextElementSibling!.textContent).toBe(until);
        expect(card.textContent).toContain(`Ended. You keep access until ${until}.`);

        await act(() => vi.advanceTimersByTimeAsync(7 * DAY + 5_000));
        expect(within(card).getByRole('button', { name: 'Close' })).toBeTruthy();
    });

    it('guesses no Close on a cancelled trial whose date the server does not know', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        const row = trialing({
            status: 'cancelled',
            next_charge_at: null,
            trial_ends_at: iso(1),
            resume_until: iso(1),
        });
        list([row]);
        const card = await item();

        await act(() => vi.advanceTimersByTimeAsync(DAY + 5_000));
        expect(within(card).queryByRole('button')).toBeNull();
        expect(card.textContent).toContain(
            'Your free trial is over. To come back, subscribe again',
        );
    });

    it('takes the button out of a window left open', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        const row = cancelledPaid({ resume_until: iso(1) });
        const fetch = list([row]);
        fireEvent.click(within(await item()).getByRole('button', { name: 'Resume' }));
        expect(said()).toContain(`Charges start again on ${moment(row.access_until)}, as before.`);

        await act(() => vi.advanceTimersByTimeAsync(DAY + 5_000));
        const dialog = within(screen.getByRole('dialog'));
        expect(said()).toContain('It can no longer be resumed, and you keep access until');
        expect(dialog.queryByRole('button', { name: 'Resume subscription' })).toBeNull();
        expect(dialog.getByRole('button', { name: 'Done' })).toBeTruthy();
        expect(made(fetch)).not.toContain('POST /subscriptions/sub_1/resume');
    });

    it('reads null as no Resume, and an absent one as an older server does', async () => {
        const { resume_until: _, ...older } = cancelledPaid({ id: 'sub_2' });
        list([cancelledPaid({ resume_until: null }), older]);
        await screen.findByRole('list', { name: 'Your subscriptions' });
        const [none, before] = screen.getAllByRole('listitem');

        expect(within(none!).queryByRole('button')).toBeNull();
        expect(none!.textContent).toContain('It can no longer be resumed');
        expect(within(before!).getByRole('button', { name: 'Resume' })).toBeTruthy();
        expect(before!.textContent).toContain('Cancelled. Resume before the end to keep it.');
    });

    it('goes by that date on a trial longer than a period', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        const row = trialing({
            status: 'cancelled',
            next_charge_at: null,
            trial_ends_at: iso(10),
            resume_until: iso(3),
        });
        list([row]);
        const card = await item();
        expect(card.textContent).toContain(
            `Cancelled during the free trial: Mesub will charge you nothing. Resume before ${moment(row.resume_until)}`,
        );

        await act(() => vi.advanceTimersByTimeAsync(3 * DAY + 5_000));
        expect(within(card).queryByRole('button')).toBeNull();
        expect(card.textContent).toContain('It can no longer be resumed');
    });

    it('never offers it on a late one, nor on one the merchant stopped', async () => {
        list([
            cancelledPaid({ access: false }),
            cancelledPaid({ id: 'sub_2', stop_reason: 'merchant' }),
        ]);
        await screen.findByRole('list', { name: 'Your subscriptions' });

        expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
    });
});

describe('what a trial is read from', () => {
    it('is a whole number of days, or none', () => {
        expect(
            [7, 1, 0, null, undefined, -1, 1.5].map((days) => trialDays({ trial_days: days })),
        ).toEqual([7, 1, 0, 0, 0, 0, 0]);
    });

    it('counts periods as the terms do, never in months', () => {
        expect([24, 168, 720, 8760, 5, 72].map(termsCadence)).toEqual([
            'every day',
            'every week',
            'every 30 days',
            'every 365 days',
            'every 5 hours',
            'every 3 days',
        ]);
        expect(cadenceOf({ trial_ends_at: iso(-90) }, 720)).toBe('every 30 days');
        expect(cadenceOf({ trial_ends_at: null }, 720)).toBe('every month');
        expect(cadenceOf({}, 720)).toBe('every month');
    });

    it('dates the first charge as the terms do, else from this clock', () => {
        const at = minute(7);
        const now = Date.now();

        expect(firstChargeAt(trialTerms(7, at), 7)).toBe(at);
        expect(firstChargeAt(trialTerms(7, at, true), 7)).toBe(at);
        expect(firstChargeAt('Mesub terms\nNonce: 42', 7, now)).toBe(
            new Date(now + 7 * DAY).toISOString(),
        );
    });
});

/** `trial_days` null as a new server says it, absent as today's: both read as before. */
describe.each([
    ['absent', plan, preparedNow],
    ['null', { ...plan, trial_days: null }, () => prepared(null)],
    ['0', { ...plan, trial_days: 0 }, () => prepared(0)],
] as const)('a checkout without a trial, trial_days %s', (_, served, answer) => {
    it('reads word for word as it did', async () => {
        const next = iso(30);
        setup({ served, answer: answer(), settled: subscription({ next_charge_at: next }) });

        await heading('Pro');
        expect(said()).toBe(
            'mesub.ioFraisePro10 USDCevery monthEvery report, every week.Continue with a walletCancel',
        );

        await toReview();
        expect(rows()).toEqual(['Pays from: Wa11…1111', `Next charge: ${moment(next)}`]);
        expect(said()).toContain('10 USDCevery month');
        expect(said()).toContain(
            'Two approvals in Fake Wallet: the terms, then the payment. Cancel anytime.Sign and pay 10 USDCCancel',
        );

        await press('Sign and pay 10 USDC');
        await heading('You are subscribed');
        expect(said()).toContain('Pro, 10 USDC every month');
        expect(rows()).toEqual([
            'Paid today: 10 USDC',
            `Next charge: ${moment(next)}`,
            'Pays from: Wa11…1111',
            'Receipt: View',
        ]);
        await press('Done');
        expect(document.querySelector('[data-mesub-receipt]')!.textContent).toBe(
            `Next charge ${moment(next)} · Receipt`,
        );
    });
});
