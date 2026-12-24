import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
    ManageSubscriptions,
    MesubProvider,
    SubscribeButton,
    useSubscribe,
    type MesubPlan,
    type MesubSubscription,
} from '../src';
import { moment, planEnd } from '../src/format';
import { forgetSends } from '../src/sends';
import type { PreparedSubscription } from '../src/types';
import {
    bodies,
    checkout,
    ENDPOINT,
    FRESH,
    json,
    plan as shortPlan,
    prepared as preparedNow,
    refusal,
    server,
    subscription,
    type Handler,
} from './helpers';
import { registerWallet } from './wallets';

/**
 * What the opening of free trials brings besides the trial: a customer the
 * merchant lets back pays nothing before a date (`no_charge_until`), and a
 * resume made around the end of a trial can be undated, or too late.
 */

const DAY = 86_400_000;
/** To the minute, as the terms write an instant. */
const minute = (days: number) =>
    `${new Date(Date.now() + days * DAY).toISOString().slice(0, 16)}:00.000Z`;
const utc = (at: string) => `${at.slice(0, 10)} ${at.slice(11, 16)} UTC`;

const plan: MesubPlan = {
    ...shortPlan,
    amount: '10000000',
    amount_display: '10',
    period_hours: 720,
};
const SUBMIT = 'POST /subscriptions/sub_1/submit';

/** The terms of a return that pays nothing now, as Mesub writes them (`returnInTerms`). */
function freeTerms(until: string, trial: boolean, planEnds?: string): string {
    const held = trial ? 'your free trial goes on until' : 'what you paid for runs until';
    return [
        'Mesub: the terms of the subscription you are about to sign.',
        ...(planEnds
            ? [
                  `No charge now: ${held} ${utc(until)}`,
                  `Access: until the plan ends on ${utc(planEnds)}`,
                  `No further charge: the plan ends on ${utc(planEnds)}`,
              ]
            : [
                  'Amount: 10 USDC every 30 days',
                  `No charge now: ${held} ${utc(until)}`,
                  `Then: 10 USDC every 30 days from ${utc(until)}, until you cancel`,
              ]),
        'Subscription: Pro, from Fraise',
        'Nonce: 42',
    ].join('\n');
}

const free = (until: string, trial = false, planEnds?: string): PreparedSubscription => {
    const answer = { ...preparedNow(), trial_days: null, no_charge_until: until };
    answer.terms.message = freeTerms(until, trial, planEnds);
    return answer;
};
/** The same return, asked once what was held is over: paid now. */
const paidNow = (): PreparedSubscription => {
    const answer = { ...preparedNow(), trial_days: null, no_charge_until: null };
    answer.terms.message = [
        'Mesub: the terms of the subscription you are about to sign.',
        'Amount: 10 USDC every 30 days',
        'First charge: 10 USDC now, in the transaction you sign next',
        'Then: 10 USDC every 30 days, until you cancel',
        'Nonce: 43',
    ].join('\n');
    return answer;
};

const back = (until: string, overrides: Partial<MesubSubscription> = {}) =>
    subscription({ next_charge_at: until, access_until: until, ...overrides });

function mount({
    served = plan,
    answer,
    settled,
    overrides = {},
}: {
    served?: MesubPlan;
    answer: PreparedSubscription;
    settled: MesubSubscription;
    overrides?: Record<string, Handler>;
}) {
    const fetch = server(
        checkout({
            'GET /plans/pro': () => json(200, served),
            'GET /subscriptions/sub_1': () => json(200, { subscription: settled }),
            'POST /subscriptions': () => json(201, answer),
            [SUBMIT]: () => json(201, { subscription: settled }),
            ...overrides,
        }),
    );
    const onSubscribed = vi.fn();
    const wallet = registerWallet();
    const page = () =>
        render(
            <MesubProvider endpoint={ENDPOINT} fetch={fetch}>
                <SubscribeButton plan="pro" onSubscribed={onSubscribed} />
            </MesubProvider>,
        );
    page();
    return { fetch, onSubscribed, wallet, page };
}

const press = async (name: string | RegExp) =>
    fireEvent.click(await screen.findByRole('button', { name }));
const heading = (name: string | RegExp) => screen.findByRole('heading', { name });
const said = () => screen.getByRole('dialog').textContent ?? '';
const buttons = () =>
    within(screen.getByRole('dialog'))
        .getAllByRole('button')
        .map((button) => button.textContent || button.getAttribute('aria-label'));
const rows = () =>
    Array.from(
        screen
            .getByRole('dialog')
            .querySelectorAll(':not([data-mesub-terms]) > dl > [data-mesub-row]'),
    ).map(
        (row) => `${row.querySelector('dt')!.textContent}: ${row.querySelector('dd')!.textContent}`,
    );

async function toReview() {
    await press('Subscribe');
    await press('Continue with a wallet');
    await press(/Fake Wallet/);
    await screen.findByText('Pays from');
}

/** Said when the transaction pays, or starts a trial: never on a return that does neither. */
const PAYS =
    /sign and pay|the payment|first payment|paid today: ?10|payment may|10 USDC now|receipt|free for|start free trial|trial has started/i;

describe('a customer let back, with nothing to pay before a date', () => {
    it.each([
        ['what they paid for', false],
        ['their free trial', true],
    ])('says it from the review to the receipt, over %s', async (_, trial) => {
        const until = minute(20);
        const { wallet, onSubscribed } = mount({
            // The plan's own trial is for newcomers: nothing of it is promised, nor called missing.
            served: { ...plan, trial_days: 7 },
            answer: free(until, trial),
            settled: trial
                ? back(until, {
                      status: 'trialing',
                      payment_status: 'none',
                      current_period_start: null,
                      current_period_end: null,
                      trial_ends_at: until,
                  })
                : back(until),
        });
        const nothing = `Mesub will charge you nothing before ${moment(until)}.`;

        await toReview();
        expect(said()).toContain('No payment nowthen 10 USDC every 30 days');
        expect(rows()).toEqual(['Pays from: Wa11…1111', `Next charge: ${moment(until)}`]);
        expect(said()).toContain(
            `Two approvals in Fake Wallet: the terms, then the subscription. ${nothing} Cancel anytime.`,
        );
        expect(said()).not.toMatch(PAYS);

        let approve!: () => void;
        const sign = wallet.signTransaction.getMockImplementation()!;
        wallet.signTransaction.mockImplementation(async (...inputs) => {
            await new Promise<void>((resolve) => (approve = resolve));
            return sign(...inputs);
        });
        await press('Sign and subscribe');
        await heading('Approve the subscription in Fake Wallet');
        expect(said()).toContain('Step 2 of 2: no payment now, then 10 USDC every 30 days.');
        expect(said()).toContain(nothing);
        expect(said()).not.toMatch(PAYS);
        await act(async () => approve());

        await heading('You are subscribed');
        expect(said()).toContain(nothing);
        expect(rows()).toEqual([
            'Paid today: Nothing',
            `Next charge: ${moment(until)}`,
            'Pays from: Wa11…1111',
            'Transaction: View',
        ]);
        expect(said()).not.toMatch(PAYS);

        await press('Done');
        const receipt = document.querySelector('[data-mesub-receipt]')!.textContent;
        expect(receipt).toContain(moment(until));
        expect(receipt).toContain('Transaction');
        expect(receipt).not.toContain('Receipt');
        expect(onSubscribed).toHaveBeenCalledTimes(1);
        expect(onSubscribed.mock.calls[0]![0]).toMatchObject({ no_charge_until: until });
    });

    it('announces no charge at all when the plan ends first', async () => {
        const until = minute(40);
        // Far enough for a period to fit: only the terms say that none is charged.
        const ends = minute(35);
        mount({
            served: { ...plan, ends_at: ends },
            answer: free(until, false, ends),
            settled: back(until, { next_charge_at: null, access_until: ends }),
        });
        const never = `Mesub will charge you nothing: the plan ends on ${planEnd(ends)}.`;

        await toReview();
        expect(said()).toContain('No payment now');
        expect(said()).not.toContain('then 10 USDC');
        expect(said()).toContain(never);
        expect(rows()).toEqual(['Pays from: Wa11…1111', `Access until: ${planEnd(ends)}`]);
        expect(said()).not.toMatch(PAYS);

        await press('Sign and subscribe');
        await heading('You are subscribed');
        expect(said()).toContain(never);
        expect(rows()).toEqual([
            'Paid today: Nothing',
            `Access until: ${planEnd(ends)}`,
            'Pays from: Wa11…1111',
            'Transaction: View',
        ]);
        expect(said()).not.toContain('10 USDC');
    });

    it('names no payment while it may land, nor once it did not, even after a reload', async () => {
        const until = minute(20);
        let submit: Handler = () =>
            json(201, {
                subscription: back(until, { status: 'pending' }),
                reason: 'Not yet.',
                reason_code: 'nothing_landed',
            });
        const { page } = mount({
            answer: free(until),
            settled: back(until),
            overrides: { [SUBMIT]: (body) => submit(body) },
        });
        await toReview();
        await press('Sign and subscribe');

        await heading('Still confirming');
        expect(said()).toContain('you are never subscribed twice');
        expect(said()).toContain('Your subscription may still start.');
        expect(said()).not.toMatch(PAYS);

        submit = () => refusal(502, 'network', 'No answer.');
        await press('Check again');
        await waitFor(() => expect(said()).toContain('No answer yet'));
        expect(said()).not.toMatch(PAYS);

        // The page is loaded again: what the tab kept says it too.
        cleanup();
        forgetSends();
        page();
        await press('Subscribe');
        await heading('Still confirming');
        expect(said()).toContain('Your last try to subscribe got no answer.');
        expect(said()).not.toMatch(PAYS);

        submit = () => json(201, { subscription: back(until) });
        await press('Check again');
        await heading('You are subscribed');
        expect(rows()).toContain('Paid today: Nothing');
        expect(said()).toContain(`Mesub will charge you nothing before ${moment(until)}.`);
    });

    it('says that it did not start, not that a payment failed', async () => {
        const until = minute(20);
        mount({
            answer: free(until),
            settled: back(until),
            overrides: {
                [SUBMIT]: () =>
                    json(201, {
                        subscription: back(until, { status: 'pending' }),
                        reason: 'The transaction failed on chain.',
                        reason_code: 'transaction_failed',
                    }),
            },
        });
        await toReview();
        await press('Sign and subscribe');
        await heading('Your subscription did not start');
        expect(said()).not.toMatch(PAYS);
    });

    it.each([
        ['to pay now, what they held being over', () => free(minute(20)), paidNow, true],
        ['to pay nothing now', paidNow, () => free(minute(20)), false],
    ])('shows what the fresh transaction says: %s', async (_, first, then, pays) => {
        mount({
            answer: first(),
            settled: back(minute(20)),
            overrides: { [FRESH]: () => json(201, then()) },
        });
        await toReview();
        await press(pays ? 'Sign and subscribe' : 'Sign and pay 10 USDC');

        await screen.findByText(/^The terms had expired/);
        expect(buttons()).toContain(pays ? 'Sign and pay 10 USDC' : 'Sign and subscribe');
        expect(said().includes('Mesub will charge you nothing before')).toBe(!pays);
    });

    it('says it to a button of your own, and to who waits on subscribe()', async () => {
        const until = minute(20);
        const answered = vi.fn();
        function Buy() {
            const { subscribe, subscription: made } = useSubscribe('pro');
            return (
                <button onClick={() => void subscribe().then(answered)}>
                    {made ? `free until ${made.no_charge_until}` : 'Subscribe'}
                </button>
            );
        }
        const fetch = server(
            checkout({
                'GET /plans/pro': () => json(200, plan),
                'POST /subscriptions': () => json(201, free(until)),
                [SUBMIT]: () => json(201, { subscription: back(until) }),
            }),
        );
        registerWallet();
        render(
            <MesubProvider endpoint={ENDPOINT} fetch={fetch}>
                <Buy />
            </MesubProvider>,
        );
        await toReview();
        await press('Sign and subscribe');
        await press('Done');
        await screen.findByRole('button', { name: `free until ${until}` });
        await waitFor(() =>
            expect(answered).toHaveBeenCalledWith(
                expect.objectContaining({ no_charge_until: until }),
            ),
        );
    });

    it.each([
        ['absent, from an older Mesub', undefined],
        ['null', null],
    ])('pays as before when the date is %s', async (_, until) => {
        const answer = paidNow();
        if (until === undefined) delete answer.no_charge_until;
        const { onSubscribed } = mount({ answer, settled: back(minute(30)) });
        await toReview();
        expect(said()).toContain('10 USDCevery month');
        expect(said()).toContain(
            'Two approvals in Fake Wallet: the terms, then the payment. Cancel anytime.',
        );
        await press('Sign and pay 10 USDC');
        await heading('You are subscribed');
        expect(rows()[0]).toBe('Paid today: 10 USDC');
        expect(rows().at(-1)).toBe('Receipt: View');
        expect(said()).not.toContain('Mesub will charge you nothing');
        expect(onSubscribed.mock.calls[0]![0]).not.toHaveProperty('no_charge_until');
    });
});

describe('a resume around the end of a free trial', () => {
    const UNDATED =
        'We cannot tell yet whether this resume landed before the free trial ended, so the subscription stays cancelled for now. Mesub checks again on its own.';
    const OVER =
        'The free trial is over, so this resume starts nothing again and Mesub will charge you nothing. Subscribe again to come back.';
    const cancelled = subscription({
        status: 'cancelled',
        payment_status: 'none',
        current_period_start: null,
        current_period_end: null,
        next_charge_at: null,
        trial_ends_at: minute(1),
        access_until: minute(1),
        resume_until: minute(1),
    });
    const running = { ...cancelled, status: 'trialing' as const, next_charge_at: minute(1) };
    const stopped = {
        ...cancelled,
        status: 'stopped' as const,
        stop_reason: 'trial_over' as const,
        access: false,
        resume_until: null,
    };
    const RESUME = 'POST /subscriptions/sub_1/resume';
    const CONFIRM = `${RESUME}/confirm`;
    const built = (more = {}) =>
        json(201, {
            transaction: preparedNow().transaction,
            last_valid_block_height: '1',
            ...more,
        });

    function list(overrides: Record<string, Handler>) {
        const fetch = server(
            checkout({
                'GET /plans/pro': () => json(200, { ...plan, trial_days: 7 }),
                'GET /subscriptions': () =>
                    json(200, { subscriptions: [cancelled], has_more: false }),
                'POST /subscriptions': () => json(201, paidNow()),
                [RESUME]: () => built(),
                ...overrides,
            }),
        );
        const wallet = registerWallet();
        render(
            <MesubProvider endpoint={ENDPOINT} fetch={fetch}>
                <ManageSubscriptions />
            </MesubProvider>,
        );
        return { fetch, wallet };
    }
    async function resume() {
        await press('Resume');
        await press('Resume subscription');
        const wallets = await screen
            .findByRole('button', { name: /Fake Wallet/ }, { timeout: 300 })
            .catch(() => null);
        if (wallets) fireEvent.click(wallets);
    }

    it.each([
        ['sent by the wallet', CONFIRM, {}],
        ['sent by Mesub', `${RESUME}/submit`, { signs_first: 'wallet' }],
    ])('is checked again while undated, and never signed twice: %s', async (_, route, more) => {
        const answers = [
            () =>
                json(201, {
                    subscription: cancelled,
                    reason: UNDATED,
                    reason_code: 'resume_undated',
                }),
            // A silence in between is no refusal: it was sent.
            () => refusal(502, 'network', 'No answer.'),
            () => json(201, { subscription: running }),
        ];
        const { fetch } = list({
            [RESUME]: () => built(more),
            [route]: () => answers.shift()!(),
        });
        await resume();

        await heading('Still confirming');
        expect(screen.getByRole('alert').textContent).toBe(UNDATED);
        // It landed: nothing says that it may, nor that nothing changed.
        expect(said()).not.toMatch(/may still land|Nothing changed/);
        expect(buttons()).toEqual(['Close', 'Check again']);

        await press('Check again');
        await waitFor(() => expect(said()).not.toContain(UNDATED));
        await press('Check again');
        await heading('Subscription resumed');
        expect(bodies(fetch, RESUME)).toHaveLength(1);
        expect(new Set(bodies(fetch, route).map((body) => JSON.stringify(body))).size).toBe(1);
    });

    it('asks again when Mesub cannot date the one made in the wallet', async () => {
        const answers = [() => refusal(409, 'resume_undated', UNDATED), () => built()];
        list({
            [RESUME]: () => answers.shift()!(),
            [CONFIRM]: () => json(201, { subscription: running }),
        });
        await resume();
        await heading('Still confirming');
        expect(screen.getByRole('alert').textContent).toBe(UNDATED);
        expect(buttons()).toEqual(['Close', 'Check again']);
        await press('Check again');
        await heading('Subscription resumed');
    });

    it.each<[string, Record<string, Handler>, string]>([
        [
            'said by the confirm',
            {
                [CONFIRM]: () =>
                    json(201, { subscription: stopped, reason: OVER, reason_code: 'trial_over' }),
            },
            OVER,
        ],
        [
            // Mesub settled it on its own between two checks: the confirm finds it stopped.
            'settled since',
            {
                [CONFIRM]: () =>
                    json(201, {
                        subscription: stopped,
                        reason: 'This subscription is no longer cancelled, so there is nothing to resume.',
                        reason_code: 'subscription_not_cancelled',
                    }),
            },
            'Your free trial has ended. To come back, subscribe again: the first payment is then taken right away.',
        ],
        [
            'said as it is built',
            {
                [RESUME]: () =>
                    refusal(409, 'subscription_stopped', 'It is stopped. Subscribe again.'),
            },
            'It is stopped. Subscribe again.',
        ],
    ])('leads to a new subscribe once too late: %s', async (_, overrides, words) => {
        list(overrides);
        await resume();

        await heading('Too late to resume');
        expect(screen.getByRole('alert').textContent).toBe(words);
        expect(buttons()).toEqual(['Close', 'Subscribe again']);

        await press('Subscribe again');
        await press('Continue with a wallet');
        await press(/Fake Wallet/);
        await screen.findByText('Pays from');
        expect(buttons()).toContain('Sign and pay 10 USDC');
    });

    it('goes back to the checkout that offered the resume', async () => {
        const answers = [
            () =>
                json(409, {
                    error: {
                        code: 'subscription_cancelled',
                        message: 'Cancelled.',
                        subscription_id: 'sub_1',
                        can_resume: true,
                        closable_from: null,
                    },
                }),
            () => json(201, paidNow()),
        ];
        mount({
            answer: paidNow(),
            settled: cancelled,
            overrides: {
                'POST /subscriptions': () => answers.shift()!(),
                [RESUME]: () => built(),
                [CONFIRM]: () =>
                    json(201, { subscription: stopped, reason: OVER, reason_code: 'trial_over' }),
            },
        });
        await press('Subscribe');
        await press('Continue with a wallet');
        await press(/Fake Wallet/);
        await press('Resume it');
        await press('Resume subscription');
        await heading('Too late to resume');
        await press('Subscribe again');
        await screen.findByText('Pays from');
        expect(buttons()).toContain('Sign and pay 10 USDC');
    });
});

describe('what else Mesub answers once trials can be turned off', () => {
    const OFF =
        'This plan takes no new subscribers right now, because its free trial is not available. You were not charged. Contact the merchant to know when it opens again.';

    it.each(['POST /subscriptions', FRESH])(
        'plan_sunset on %s: its words, and nothing to try again',
        async (route) => {
            mount({
                answer: paidNow(),
                settled: back(minute(30)),
                overrides: { [route]: () => refusal(409, 'plan_sunset', OFF) },
            });
            await press('Subscribe');
            await press('Continue with a wallet');
            await press(/Fake Wallet/);
            if (route === FRESH) await press('Sign and pay 10 USDC');
            await heading('Cannot subscribe');
            expect(screen.getByRole('alert').textContent).toBe(OFF);
            expect(screen.queryByRole('button', { name: /Try again|Sign/ })).toBeNull();
        },
    );
});
