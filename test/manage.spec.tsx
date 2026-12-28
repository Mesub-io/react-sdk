import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import {
    ManageButton,
    ManageSubscriptions,
    MesubProvider,
    SubscribeButton,
    useSubscriptions,
    type MesubSubscription,
} from '../src';
import {
    base58,
    bodies,
    checkout,
    ENDPOINT,
    json,
    made,
    never,
    OTHER_WALLET,
    plan,
    prepared,
    refusal,
    server,
    subscription,
    TX_BASE64,
    TX_BYTES,
    base64,
    type Handler,
} from './helpers';
import { paidIn, paymentSaid, pickSubscription, retryOf } from '../src/detail-logic';
import { PAYMENTS_UNREAD } from '../src/detail';
import { MORE_NOT_LISTED, noteOf } from '../src/subscriptions';
import { registerWallet, signedBy, type FakeWalletOptions } from './wallets';

const built = () => json(201, { transaction: TX_BASE64, last_valid_block_height: '100' });
const cancelled = subscription({ status: 'cancelled', next_charge_at: null });

/** A server holding one list, which a confirm replaces: the next read shows it. */
function setup({
    held = [subscription()],
    overrides,
    wallet: walletOptions = { connected: true },
    onChanged,
}: {
    held?: MesubSubscription[];
    overrides?: Record<string, Handler>;
    // False: no wallet installed.
    wallet?: FakeWalletOptions | false;
    onChanged?: (subscription: MesubSubscription) => void;
} = {}) {
    let list = held;
    const settle = (next: MesubSubscription) => () => {
        list = list.map((row) => (row.id === next.id ? next : row));
        return json(201, { subscription: next });
    };
    const fetch = server({
        'GET /plans/pro': () => json(200, plan),
        'GET /subscriptions': () => json(200, { subscriptions: list }),
        'POST /subscriptions/sub_1/cancel': built,
        'POST /subscriptions/sub_1/cancel/confirm': settle(cancelled),
        'POST /subscriptions/sub_1/resume': built,
        'POST /subscriptions/sub_1/resume/confirm': settle(subscription()),
        'POST /subscriptions/sub_1/close': built,
        'POST /subscriptions/sub_1/close/confirm': settle(
            subscription({ status: 'ended', end_reason: 'closed', access: false }),
        ),
        ...overrides,
    });
    const wallet = walletOptions === false ? null : registerWallet(walletOptions);
    render(
        <MesubProvider endpoint={ENDPOINT} fetch={fetch}>
            <ManageSubscriptions onChanged={onChanged} />
        </MesubProvider>,
    );
    return { fetch, wallet: wallet! };
}

const row = async (id = 'sub_1') => {
    await screen.findByRole('list', { name: 'Your subscriptions' });
    return document.querySelector<HTMLElement>(`[data-mesub-subscription="${id}"]`)!;
};

/** Click the row's action, then the dialog's own button. */
async function start(action: 'Cancel' | 'Resume' | 'Close') {
    fireEvent.click(within(await row()).getByRole('button', { name: action }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: `${action} subscription` }));
    return dialog;
}

describe('the list', () => {
    it('shows each subscription with its status, plan, date and what it allows now', async () => {
        const { fetch } = setup({
            held: [
                subscription({ id: 'sub_active' }),
                subscription({
                    id: 'sub_late',
                    status: 'unpaid',
                    payment_status: 'late',
                    next_charge_at: null,
                    next_retry_at: '2026-10-06T12:00:00.000Z',
                }),
                subscription({
                    id: 'sub_cancelled',
                    status: 'cancelled',
                    next_charge_at: null,
                    access_until: '2999-01-02T12:00:00.000Z',
                }),
                subscription({
                    id: 'sub_over',
                    status: 'ended',
                    end_reason: 'cancelled',
                    access: false,
                    access_until: null,
                    next_charge_at: null,
                }),
                subscription({
                    id: 'sub_closed',
                    status: 'ended',
                    end_reason: 'closed',
                    access: false,
                    access_until: null,
                    next_charge_at: null,
                }),
                subscription({ id: 'sub_stopped', status: 'stopped', access: false }),
                // Checkouts nobody signed, and rows a newer one replaced: not listed.
                subscription({ id: 'sub_pending', status: 'pending' }),
                subscription({ id: 'sub_expired', status: 'expired' }),
                subscription({ id: 'sub_failed', status: 'failed' }),
                subscription({ id: 'sub_old', status: 'superseded' }),
            ],
        });

        const active = await row('sub_active');
        // The plan's name and price come from the plan, read once for them all.
        expect(await within(active).findByText('Pro')).toBeTruthy();
        // The price stands out, its period follows; the merchant and when it began are said too.
        expect(within(active).getByText('2 USDC')).toBeTruthy();
        expect(active.querySelector('[data-mesub-subscription-price]')?.textContent).toBe(
            '2 USDC every 3 days',
        );
        expect(within(active).getByText(`by ${plan.project_name}`)).toBeTruthy();
        expect(within(active).getByText('Since')).toBeTruthy();
        expect(within(active).getByText('Active')).toBeTruthy();
        expect(within(active).getByText('Next charge')).toBeTruthy();
        expect(within(active).getByText('Wa11…1111')).toBeTruthy();
        expect(within(active).getByRole('button', { name: 'Cancel' })).toBeTruthy();

        const late = await row('sub_late');
        expect(within(late).getByText('Payment late')).toBeTruthy();
        expect(within(late).getByText('Next try')).toBeTruthy();
        expect(within(late).getByRole('button', { name: 'Cancel' })).toBeTruthy();

        const stopping = await row('sub_cancelled');
        expect(within(stopping).getByText('Cancelled')).toBeTruthy();
        expect(within(stopping).getByText('Access until')).toBeTruthy();
        expect(within(stopping).getByRole('button', { name: 'Resume' })).toBeTruthy();

        const over = await row('sub_over');
        expect(within(over).getByText('Ended')).toBeTruthy();
        expect(within(over).getByRole('button', { name: 'Close' })).toBeTruthy();

        // Closed already: nothing left to do.
        expect(within(await row('sub_closed')).queryByRole('button')).toBeNull();
        expect(
            within(await row('sub_stopped')).getByRole('button', { name: 'Cancel' }),
        ).toBeTruthy();

        expect(document.querySelectorAll('[data-mesub-subscription]')).toHaveLength(6);
        expect(made(fetch).filter((call) => call === 'GET /plans/pro')).toHaveLength(1);
        expect(fetch.mock.calls[0]![1].credentials).toBe('include');
    });

    it('offers Close on a cancellation whose end has passed', async () => {
        setup({
            held: [
                subscription({
                    status: 'cancelled',
                    next_charge_at: null,
                    access_until: '2020-01-01T00:00:00.000Z',
                }),
            ],
        });

        expect(within(await row()).getByRole('button', { name: 'Close' })).toBeTruthy();
    });

    it.each(['closed_elsewhere', 'authority_closed'])(
        'offers no Close on one whose account was closed outside Mesub (%s)',
        async (end_reason) => {
            setup({
                held: [
                    subscription({
                        status: 'ended',
                        end_reason,
                        access: false,
                        access_until: null,
                        next_charge_at: null,
                    }),
                ],
            });

            const gone = await row();
            expect(within(gone).getByText('Ended')).toBeTruthy();
            expect(within(gone).queryByRole('button')).toBeNull();
        },
    );

    describe('as `closable` says, on a server that serves it', () => {
        it.each([
            ['an ended one', { status: 'ended', end_reason: 'cancelled', access: false }],
            [
                'one stopped because its wallet closed the approval for good',
                { status: 'stopped', stop_reason: 'authority_closed', access: false },
            ],
            // Whatever the dates say: the server read the chain.
            ['a cancellation', { status: 'cancelled', next_charge_at: null }],
        ] as const)('offers Close on %s', async (_, over) => {
            setup({
                held: [subscription({ ...(over as Partial<MesubSubscription>), closable: true })],
            });

            const held = await row();
            expect(within(held).getByRole('button', { name: 'Close' })).toBeTruthy();
            expect(within(held).queryByText('Close from')).toBeNull();
        });

        it('offers no Close on an ended one that is not closable', async () => {
            setup({
                held: [
                    subscription({
                        status: 'ended',
                        end_reason: 'plan_removed',
                        access: false,
                        closable: false,
                        closable_from: null,
                    }),
                ],
            });

            expect(within(await row()).queryByRole('button')).toBeNull();
        });

        it('says from when a cancellation can be closed, and offers Resume meanwhile', async () => {
            setup({
                held: [
                    subscription({
                        status: 'cancelled',
                        next_charge_at: null,
                        closable: false,
                        closable_from: '2999-10-04T12:00:00.000Z',
                    }),
                ],
            });

            const held = await row();
            expect(within(held).getByText('Close from')).toBeTruthy();
            expect(within(held).getByRole('button', { name: 'Resume' })).toBeTruthy();
            expect(within(held).queryByRole('button', { name: 'Close' })).toBeNull();
        });

        it('offers Close once `closable_from` passed with the page open', async () => {
            setup({
                held: [
                    subscription({
                        status: 'cancelled',
                        next_charge_at: null,
                        // The access the server served, ahead: the close date decides.
                        access_until: '2999-10-04T12:00:00.000Z',
                        closable: false,
                        closable_from: '2020-01-01T00:00:00.000Z',
                    }),
                ],
            });

            const held = await row();
            expect(within(held).getByRole('button', { name: 'Close' })).toBeTruthy();
            expect(within(held).queryByText('Close from')).toBeNull();
        });

        it('offers no Resume on a cancellation with no access: it can only be closed later', async () => {
            setup({
                held: [
                    subscription({
                        status: 'cancelled',
                        access: false,
                        access_until: null,
                        next_charge_at: null,
                        closable: false,
                        closable_from: '2999-10-04T12:00:00.000Z',
                        // As Mesub serves a late one cancelled: no payment, and none to come.
                        payment_status: 'none',
                    }),
                ],
            });

            const held = await row();
            expect(within(held).queryByRole('button')).toBeNull();
            expect(within(held).getByText('Close from')).toBeTruthy();
            expect(held.querySelector('[data-mesub-subscription-note]')!.textContent).toMatch(
                // No `deposit` served: an older server, where the wallet paid every one.
                /Mesub will not collect that payment\. Close it once it ends to get its deposit back\.$/,
            );
        });

        it('offers Cancel on one stopped after its retries, with no close date yet', async () => {
            setup({
                held: [
                    subscription({
                        status: 'stopped',
                        stop_reason: 'out_of_retries',
                        access: false,
                        closable: false,
                        closable_from: null,
                    }),
                ],
            });

            const held = await row();
            expect(within(held).getByRole('button', { name: 'Cancel' })).toBeTruthy();
            expect(within(held).queryByText('Close from')).toBeNull();
        });

        it('offers nothing on one stopped for good that Mesub does not read as closable', async () => {
            setup({
                held: [
                    subscription({
                        status: 'stopped',
                        stop_reason: 'authority_closed',
                        access: false,
                        closable: false,
                    }),
                ],
            });

            expect(within(await row()).queryByRole('button')).toBeNull();
        });
    });

    it('says when access ends on one in its last period, and announces no charge', async () => {
        const ends = new Date(Date.now() + 86_400_000).toISOString();
        setup({ held: [subscription({ next_charge_at: null, access_until: ends })] });

        const last = await row();

        expect(within(last).getByText('Access until')).toBeTruthy();
        expect(within(last).queryByText('Next charge')).toBeNull();
    });

    it('falls back on the slug when the plan cannot be read', async () => {
        setup({
            overrides: { 'GET /plans/pro': () => refusal(404, 'plan_not_found', 'No such plan.') },
        });

        expect(within(await row()).getByText('pro')).toBeTruthy();
    });

    it('marks a paused seat', async () => {
        setup({ held: [subscription({ paused: true })] });

        const parked = await row();

        expect(within(parked).getByText('Parked')).toBeTruthy();
        expect(within(parked).getByText('Parked: nothing is charged while it is.')).toBeTruthy();
    });

    it('says to sign in on the site on a 401, and lists nothing', async () => {
        const { fetch } = setup({
            overrides: {
                'GET /subscriptions': () => refusal(401, 'unauthenticated', 'Sign in first.'),
            },
        });

        expect(
            await screen.findByText('Sign in on this site to see your subscriptions.'),
        ).toBeTruthy();
        expect(screen.queryByRole('button')).toBeNull();
        expect(
            document.querySelector('[data-mesub-subscriptions]')!.getAttribute('data-mesub-state'),
        ).toBe('signed-out');
        expect(made(fetch)).toEqual(['GET /subscriptions']);
    });

    it('says so when there is none', async () => {
        setup({ held: [] });

        expect(await screen.findByText('You have no subscription yet.')).toBeTruthy();
        expect(screen.queryByText(MORE_NOT_LISTED)).toBeNull();
    });

    it('says older ones are not listed when the server cut the list short', async () => {
        setup({
            overrides: {
                'GET /subscriptions': () =>
                    json(200, { subscriptions: [subscription()], has_more: true }),
            },
        });

        expect(await row()).toBeTruthy();
        expect(screen.getByText(MORE_NOT_LISTED)).toBeTruthy();
    });

    it('says nothing of older ones on a whole list', async () => {
        setup();

        expect(await row()).toBeTruthy();
        expect(screen.queryByText(MORE_NOT_LISTED)).toBeNull();
    });

    it('shows a failed read, and reads again on Try again', async () => {
        let failed = false;
        const { fetch } = setup({
            overrides: {
                'GET /subscriptions': () => {
                    if (failed) return json(200, { subscriptions: [subscription()] });
                    failed = true;
                    throw new TypeError('Failed to fetch');
                },
            },
        });

        expect((await screen.findByRole('alert')).textContent).toBe('Could not reach the server.');
        fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

        expect(await row()).toBeTruthy();
        expect(made(fetch).filter((call) => call === 'GET /subscriptions')).toHaveLength(2);
    });

    it('gives up on the read after 15 seconds', async () => {
        vi.useFakeTimers();
        setup({ overrides: { 'GET /subscriptions': never } });

        expect(screen.getByRole('status').textContent).toBe('Loading your subscriptions');
        await act(async () => {
            await vi.advanceTimersByTimeAsync(15_000);
        });
        vi.useRealTimers();

        expect((await screen.findByRole('alert')).textContent).toBe('No answer within 15 seconds.');
    });

    it('reads again once a subscription was made through the button', async () => {
        const fetch = server(
            checkout({
                'GET /plans/pro': () => json(200, plan),
                'GET /subscriptions': () => json(200, { subscriptions: [] }),
                'POST /subscriptions': () => json(201, prepared()),
                'POST /subscriptions/sub_1/submit': () =>
                    json(201, { subscription: subscription() }),
            }),
        );
        registerWallet();
        render(
            <MesubProvider endpoint={ENDPOINT} fetch={fetch}>
                <SubscribeButton plan="pro" />
                <ManageSubscriptions />
            </MesubProvider>,
        );
        await screen.findByText('You have no subscription yet.');

        fireEvent.click(screen.getByRole('button', { name: 'Subscribe' }));
        const dialog = await screen.findByRole('dialog');
        fireEvent.click(
            await within(dialog).findByRole('button', { name: 'Continue with a wallet' }),
        );
        fireEvent.click(await within(dialog).findByRole('button', { name: 'Fake Wallet' }));
        fireEvent.click(await within(dialog).findByRole('button', { name: 'Sign and pay 2 USDC' }));
        await within(dialog).findByRole('heading', { name: 'You are subscribed' });

        await waitFor(() =>
            expect(made(fetch).filter((call) => call === 'GET /subscriptions')).toHaveLength(2),
        );
    });
});

describe('cancel, resume, close: the wallet signs and sends, the server confirms', () => {
    it.each([
        ['Cancel', 'cancel', subscription(), 'Subscription cancelled', 'Resume'],
        [
            'Resume',
            'resume',
            subscription({ ...cancelled, access_until: '2999-01-01T00:00:00.000Z' }),
            'Subscription resumed',
            'Cancel',
        ],
        [
            'Close',
            'close',
            subscription({ status: 'ended', end_reason: 'cancelled', access: false }),
            'Subscription closed',
            null,
        ],
    ] as const)(
        '%s: builds, has the wallet send it, confirms, and reads the list again',
        async (label, action, held, done, next) => {
            const onChanged = vi.fn();
            const { fetch, wallet } = setup({ held: [held], onChanged });

            const dialog = await start(label);
            expect(await within(dialog).findByRole('heading', { name: done })).toBeTruthy();
            expect(dialog.getAttribute('data-mesub-step')).toBe('done');

            // Signed AND sent by the wallet, on the provider's chain: never the subscribe order.
            expect(wallet.signAndSendTransaction).toHaveBeenCalledTimes(1);
            expect(wallet.signAndSendTransaction.mock.calls[0]![0]).toEqual({
                account: wallet.account,
                chain: 'solana:mainnet',
                transaction: TX_BYTES,
            });
            expect(wallet.signTransaction).not.toHaveBeenCalled();
            expect(wallet.signMessage).not.toHaveBeenCalled();
            expect(wallet.disconnect).not.toHaveBeenCalled();
            // Already authorised on this site: found silently, no prompt.
            expect(wallet.connect).toHaveBeenCalledTimes(1);
            expect(wallet.connect).toHaveBeenCalledWith({ silent: true });

            expect(bodies(fetch, `POST /subscriptions/sub_1/${action}`)).toEqual([
                { features: ['signs-first', 'trial'] },
            ]);
            expect(bodies(fetch, `POST /subscriptions/sub_1/${action}/confirm`)).toEqual([
                { signature: base58(wallet.signature) },
            ]);
            for (const [, init] of fetch.mock.calls) expect(init.credentials).toBe('include');
            expect(
                within(dialog).getByRole('link', { name: 'View transaction' }).getAttribute('href'),
            ).toBe(`https://explorer.solana.com/tx/${base58(wallet.signature)}`);

            // The list is read again, and the row shows what it allows now.
            await waitFor(() =>
                expect(
                    made(fetch).filter((call) => call === 'GET /subscriptions').length,
                ).toBeGreaterThan(1),
            );
            fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
            await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
            if (next)
                expect(await within(await row()).findByRole('button', { name: next })).toBeTruthy();
            else
                await waitFor(async () =>
                    expect(within(await row()).queryByRole('button')).toBeNull(),
                );
            expect(onChanged).toHaveBeenCalledTimes(1);
            expect(onChanged.mock.calls[0]![0].id).toBe('sub_1');
        },
    );

    it('says what cancelling does before anything is signed, and leaves on Keep it', async () => {
        const { fetch, wallet } = setup();

        fireEvent.click(within(await row()).getByRole('button', { name: 'Cancel' }));
        const dialog = await screen.findByRole('dialog');

        expect(await within(dialog).findByRole('heading', { name: 'Cancel Pro?' })).toBeTruthy();
        expect(
            within(dialog).getByText(/^You keep access until .+\. Nothing more is charged\.$/),
        ).toBeTruthy();
        expect(within(dialog).getByText('Wa11…1111')).toBeTruthy();

        fireEvent.click(within(dialog).getByRole('button', { name: 'Keep it' }));
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        expect(wallet.connect).not.toHaveBeenCalled();
        expect(made(fetch)).toEqual(['GET /subscriptions', 'GET /plans/pro']);
    });

    it.each([
        [
            true,
            'This subscription stops giving access now, and Mesub will not collect the missed payment.',
        ],
        [false, 'It stops now, and Mesub will not collect the missed payment.'],
    ])('keeps no access on a late one cancelled, access %s before', async (access, words) => {
        // Still open while Mesub retries: its date is not one a cancel keeps.
        const late = subscription({ status: 'unpaid', payment_status: 'late', access });
        setup({
            held: [late],
            overrides: {
                'POST /subscriptions/sub_1/cancel/confirm': () =>
                    json(201, { subscription: { ...cancelled, access: false } }),
            },
        });
        fireEvent.click(within(await row()).getByRole('button', { name: 'Cancel' }));
        const dialog = await screen.findByRole('dialog');
        expect(dialog.textContent).toContain(words);
        expect(dialog.textContent).not.toContain('You keep access');

        fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel subscription' }));
        await within(dialog).findByRole('heading', { name: 'Subscription cancelled' });
        expect(dialog.textContent).toContain(
            'This subscription no longer gives access, and Mesub will not collect the missed payment.',
        );
        expect(dialog.textContent).not.toContain('You keep access');
    });

    it('promises no charge when resuming on a plan that ends before the next one', async () => {
        const ends = new Date(Date.now() + 86_400_000).toISOString();
        const held = subscription({ ...cancelled, access_until: ends });
        setup({
            held: [held],
            overrides: {
                'GET /plans/pro': () => json(200, { ...plan, ends_at: ends }),
                // Resumed in its last period: active again, and still nothing to charge.
                'POST /subscriptions/sub_1/resume/confirm': () =>
                    json(201, { subscription: { ...held, status: 'active' } }),
            },
        });

        fireEvent.click(within(await row()).getByRole('button', { name: 'Resume' }));
        const dialog = await screen.findByRole('dialog');

        expect(
            await within(dialog).findByText(
                /^It runs again until [A-Z][a-z]{2} \d{1,2}, \d{4}, \d{2}:\d{2} UTC, when the plan ends\. Nothing more is charged\.$/,
            ),
        ).toBeTruthy();
        expect(within(dialog).queryByText(/Charges start again/)).toBeNull();

        fireEvent.click(within(dialog).getByRole('button', { name: 'Resume subscription' }));
        await within(dialog).findByRole('heading', { name: 'Subscription resumed' });
        expect(within(dialog).getByText(/^You keep access until .+\.$/)).toBeTruthy();
        expect(within(dialog).queryByText(/Next charge/)).toBeNull();
    });

    it('still says when charges start again on a plan that outlives the period', async () => {
        const ends = new Date(Date.now() + 86_400_000).toISOString();
        setup({
            held: [subscription({ ...cancelled, access_until: ends })],
            overrides: {
                'GET /plans/pro': () => json(200, { ...plan, ends_at: '2999-12-01T00:00:00.000Z' }),
            },
        });

        fireEvent.click(within(await row()).getByRole('button', { name: 'Resume' }));
        const dialog = await screen.findByRole('dialog');

        expect(
            await within(dialog).findByText(/^Charges start again on .+, as before\.$/),
        ).toBeTruthy();
    });

    it('builds and sends once on a double click', async () => {
        const { fetch, wallet } = setup();

        fireEvent.click(within(await row()).getByRole('button', { name: 'Cancel' }));
        const dialog = await screen.findByRole('dialog');
        const go = within(dialog).getByRole('button', { name: 'Cancel subscription' });
        fireEvent.click(go);
        fireEvent.click(go);
        await within(dialog).findByRole('heading', { name: 'Subscription cancelled' });

        expect(bodies(fetch, 'POST /subscriptions/sub_1/cancel')).toHaveLength(1);
        expect(wallet.signAndSendTransaction).toHaveBeenCalledTimes(1);
    });
});

describe('the wallet that pays', () => {
    it('asks which wallet when none shows the paying account yet, then connects it', async () => {
        const { fetch, wallet } = setup({ wallet: { connected: false } });
        // Not authorised on this site: a silent connect shares nothing.
        wallet.connect.mockResolvedValueOnce({ accounts: [] });

        const dialog = await start('Cancel');
        const pick = await within(dialog).findByRole('button', { name: 'Fake Wallet' });
        expect(
            within(dialog).getByText('The one that pays this subscription: Wa11…1111.'),
        ).toBeTruthy();
        expect(made(fetch)).not.toContain('POST /subscriptions/sub_1/cancel');

        fireEvent.click(pick);
        expect(
            await within(dialog).findByRole('heading', { name: 'Subscription cancelled' }),
        ).toBeTruthy();
        expect(wallet.connect).toHaveBeenCalledTimes(2);
        expect(wallet.connect).toHaveBeenLastCalledWith(undefined);
        expect(wallet.signAndSendTransaction).toHaveBeenCalledTimes(1);
    });

    it.each(['Backpack', 'Phantom'])(
        'signs with the wallet last picked here when two hold the address, %s installed first',
        async (first) => {
            localStorage.setItem('mesub:last-wallet', 'Phantom');
            const { wallet } = setup({ wallet: { name: first } });
            const second = registerWallet({
                name: first === 'Phantom' ? 'Backpack' : 'Phantom',
                connected: true,
            });
            const [phantom, backpack] = first === 'Phantom' ? [wallet, second] : [second, wallet];

            const dialog = await start('Cancel');
            await within(dialog).findByRole('heading', { name: 'Subscription cancelled' });

            expect(phantom.signAndSendTransaction).toHaveBeenCalledTimes(1);
            expect(backpack.signAndSendTransaction).not.toHaveBeenCalled();
        },
    );

    it('asks which wallet when one never answers the silent connect', async () => {
        const { wallet } = setup();
        wallet.connect.mockReturnValueOnce(new Promise(() => undefined));

        fireEvent.click(within(await row()).getByRole('button', { name: 'Cancel' }));
        const dialog = await screen.findByRole('dialog');
        vi.useFakeTimers();
        fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel subscription' }));
        await act(async () => {
            await vi.advanceTimersByTimeAsync(4_000);
        });
        vi.useRealTimers();

        expect(await within(dialog).findByRole('button', { name: 'Fake Wallet' })).toBeTruthy();
        expect(wallet.signAndSendTransaction).not.toHaveBeenCalled();
    });

    it('refuses a wallet on another account: nothing is built, nothing is signed', async () => {
        const { fetch, wallet } = setup({ wallet: { address: OTHER_WALLET } });

        const dialog = await start('Cancel');
        fireEvent.click(await within(dialog).findByRole('button', { name: 'Fake Wallet' }));

        expect(await within(dialog).findByRole('heading', { name: 'Wrong wallet' })).toBeTruthy();
        expect(within(dialog).getByRole('alert').textContent).toBe(
            'Fake Wallet is on Othe…1111, and this subscription is paid from Wa11…1111. Switch to that account in your wallet, then try again.',
        );
        expect(within(dialog).getByText('Nothing changed.')).toBeTruthy();
        expect(wallet.signAndSendTransaction).not.toHaveBeenCalled();
        expect(made(fetch)).not.toContain('POST /subscriptions/sub_1/cancel');

        fireEvent.click(within(dialog).getByRole('button', { name: 'Use another wallet' }));
        expect(await within(dialog).findByRole('button', { name: /Fake Wallet/ })).toBeTruthy();
    });

    it('offers to install one when no wallet is there', async () => {
        const { fetch } = setup({ wallet: false });

        const dialog = await start('Cancel');

        expect(
            await within(dialog).findByRole('heading', { name: 'No Solana wallet found' }),
        ).toBeTruthy();
        expect(made(fetch)).not.toContain('POST /subscriptions/sub_1/cancel');
    });

    it('says what a wallet that can neither send nor sign only lacks', async () => {
        setup({
            wallet: {
                name: 'Old Wallet',
                without: ['solana:signAndSendTransaction', 'solana:signTransaction'],
            },
        });

        const dialog = await start('Cancel');

        expect((await within(dialog).findByRole('alert')).textContent).toBe(
            'Old Wallet cannot send a transaction or sign a transaction without sending it.',
        );
    });

    it('takes a wallet that only signs, and says so when the build wants it sent', async () => {
        const { fetch, wallet } = setup({
            wallet: { connected: true, without: ['solana:signAndSendTransaction'] },
        });

        const dialog = await start('Cancel');

        expect(
            await within(dialog).findByRole('heading', { name: 'Use another wallet' }),
        ).toBeTruthy();
        expect(within(dialog).getByRole('alert').textContent).toBe(
            'Fake Wallet cannot send a transaction. Open this account in another wallet, then try again.',
        );
        expect(within(dialog).getByText('Nothing changed.')).toBeTruthy();
        expect(wallet.signTransaction).not.toHaveBeenCalled();
        expect(made(fetch)).not.toContain('POST /subscriptions/sub_1/cancel/confirm');
    });

    it('shows a refusal to connect', async () => {
        const { wallet } = setup({ wallet: { connected: false } });
        wallet.connect
            .mockResolvedValueOnce({ accounts: [] })
            .mockRejectedValueOnce(new Error('User rejected the request.'));

        const dialog = await start('Cancel');
        fireEvent.click(await within(dialog).findByRole('button', { name: 'Fake Wallet' }));

        expect((await within(dialog).findByRole('alert')).textContent).toBe(
            'Fake Wallet said: User rejected the request.',
        );
    });

    it('stops when the wallet refuses the transaction, and builds a fresh one to try again', async () => {
        const { fetch, wallet } = setup();
        wallet.signAndSendTransaction.mockRejectedValueOnce(
            new Error('User rejected the request.'),
        );

        const dialog = await start('Cancel');

        expect(await within(dialog).findByRole('heading', { name: 'Not approved' })).toBeTruthy();
        expect(within(dialog).getByRole('alert').textContent).toBe(
            'Fake Wallet said: User rejected the request.',
        );
        expect(within(dialog).getByText('Nothing changed.')).toBeTruthy();
        expect(made(fetch)).not.toContain('POST /subscriptions/sub_1/cancel/confirm');

        fireEvent.click(within(dialog).getByRole('button', { name: 'Try again' }));
        expect(
            await within(dialog).findByRole('heading', { name: 'Subscription cancelled' }),
        ).toBeTruthy();
        expect(bodies(fetch, 'POST /subscriptions/sub_1/cancel')).toHaveLength(2);
    });
});

describe("what the merchant's server answers", () => {
    it('says nothing changed when the confirm carries a reason', async () => {
        const onChanged = vi.fn();
        setup({
            onChanged,
            overrides: {
                'POST /subscriptions/sub_1/cancel/confirm': () =>
                    json(201, {
                        subscription: subscription(),
                        reason: 'The transaction expired before it landed.',
                    }),
            },
        });

        const dialog = await start('Cancel');

        expect(
            await within(dialog).findByRole('heading', { name: 'It did not go through' }),
        ).toBeTruthy();
        expect(within(dialog).getByRole('alert').textContent).toBe(
            'The transaction expired before it landed.',
        );
        expect(within(dialog).getByText('Nothing changed.')).toBeTruthy();
        fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        expect(onChanged).not.toHaveBeenCalled();
    });

    it('builds a new transaction when the confirm says it expired, by its code', async () => {
        let first = true;
        const { fetch, wallet } = setup({
            overrides: {
                'POST /subscriptions/sub_1/cancel/confirm': () => {
                    if (!first) return json(201, { subscription: cancelled });
                    first = false;
                    return json(201, {
                        subscription: subscription(),
                        // Reworded any day: the code decides.
                        reason: 'Your transaction ran out of time.',
                        reason_code: 'transaction_expired',
                    });
                },
            },
        });

        const dialog = await start('Cancel');

        expect(
            await within(dialog).findByRole('heading', { name: 'Transaction expired' }),
        ).toBeTruthy();
        expect(within(dialog).getByRole('alert').textContent).toBe(
            'The transaction expired before it landed. Try again with a new one.',
        );
        expect(within(dialog).getByText('Nothing changed.')).toBeTruthy();

        fireEvent.click(within(dialog).getByRole('button', { name: 'Try again' }));
        expect(
            await within(dialog).findByRole('heading', { name: 'Subscription cancelled' }),
        ).toBeTruthy();
        expect(bodies(fetch, 'POST /subscriptions/sub_1/cancel')).toHaveLength(2);
        expect(wallet.signAndSendTransaction).toHaveBeenCalledTimes(2);
    });

    it.each([
        ['cancel', 'Cancel', 'cancellation_not_landed'],
        ['resume', 'Resume', 'resume_not_landed'],
        ['close', 'Close', 'close_not_landed'],
    ] as const)(
        'checks the same %s again when it has not landed yet, and builds nothing',
        async (action, label, code) => {
            let first = true;
            const done = {
                cancel: cancelled,
                resume: subscription(),
                close: subscription({ status: 'ended', end_reason: 'closed', access: false }),
            }[action];
            const { fetch, wallet } = setup({
                held: [
                    action === 'cancel'
                        ? subscription()
                        : action === 'resume'
                          ? cancelled
                          : subscription({
                                status: 'ended',
                                end_reason: 'cancelled',
                                access: false,
                            }),
                ],
                overrides: {
                    [`POST /subscriptions/sub_1/${action}/confirm`]: () => {
                        if (!first) return json(201, { subscription: done });
                        first = false;
                        return json(201, {
                            subscription: subscription(),
                            reason: 'It did not land.',
                            reason_code: code,
                        });
                    },
                },
            });

            const dialog = await start(label);

            expect(
                await within(dialog).findByRole('heading', { name: 'Still confirming' }),
            ).toBeTruthy();
            expect(within(dialog).getByRole('alert').textContent).toBe(
                `The ${action} has not landed yet. Wait a moment, then check again.`,
            );
            expect(within(dialog).getByText('The transaction may still land.')).toBeTruthy();

            fireEvent.click(within(dialog).getByRole('button', { name: 'Check again' }));
            await within(dialog).findByRole('heading', { name: /^Subscription / });
            expect(wallet.signAndSendTransaction).toHaveBeenCalledTimes(1);
            expect(bodies(fetch, `POST /subscriptions/sub_1/${action}`)).toHaveLength(1);
            expect(bodies(fetch, `POST /subscriptions/sub_1/${action}/confirm`)).toEqual([
                { signature: base58(wallet.signature) },
                { signature: base58(wallet.signature) },
            ]);
        },
    );

    it("shows Mesub's own words on a 409, and asks the wallet nothing", async () => {
        const { wallet } = setup({
            overrides: {
                'POST /subscriptions/sub_1/cancel': () =>
                    refusal(409, 'not_cancellable', 'This subscription is already cancelled.'),
            },
        });

        const dialog = await start('Cancel');

        expect(
            await within(dialog).findByRole('heading', { name: 'Cannot cancel it' }),
        ).toBeTruthy();
        expect(within(dialog).getByRole('alert').textContent).toBe(
            'This subscription is already cancelled.',
        );
        expect(within(dialog).queryByRole('button', { name: 'Try again' })).toBeNull();
        expect(wallet.signAndSendTransaction).not.toHaveBeenCalled();
    });

    it('says to sign in on the site on a 401, and asks the wallet nothing', async () => {
        const { wallet } = setup({
            overrides: {
                'POST /subscriptions/sub_1/cancel': () =>
                    refusal(401, 'unauthenticated', 'Sign in first.'),
            },
        });

        const dialog = await start('Cancel');

        expect(await within(dialog).findByRole('heading', { name: 'Sign in first' })).toBeTruthy();
        expect(within(dialog).getByRole('alert').textContent).toBe(
            'You are not signed in on this site. Sign in here first, then try again.',
        );
        expect(wallet.signAndSendTransaction).not.toHaveBeenCalled();
    });

    it('offers to try again when the build fails on the network', async () => {
        let failed = false;
        setup({
            overrides: {
                'POST /subscriptions/sub_1/cancel': () => {
                    if (failed) return built();
                    failed = true;
                    throw new TypeError('Failed to fetch');
                },
            },
        });

        const dialog = await start('Cancel');

        expect(await within(dialog).findByRole('heading', { name: 'No answer' })).toBeTruthy();
        expect(within(dialog).getByText('Nothing changed.')).toBeTruthy();
        fireEvent.click(within(dialog).getByRole('button', { name: 'Try again' }));
        expect(
            await within(dialog).findByRole('heading', { name: 'Subscription cancelled' }),
        ).toBeTruthy();
    });

    it('gives up on the build after 15 seconds', async () => {
        setup({ overrides: { 'POST /subscriptions/sub_1/cancel': never } });

        fireEvent.click(within(await row()).getByRole('button', { name: 'Cancel' }));
        const dialog = await screen.findByRole('dialog');
        await within(dialog).findByRole('heading', { name: 'Cancel Pro?' });
        vi.useFakeTimers();
        fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel subscription' }));
        await act(async () => {
            await vi.advanceTimersByTimeAsync(15_000);
        });
        vi.useRealTimers();

        expect((await within(dialog).findByRole('alert')).textContent).toBe(
            'No answer within 15 seconds.',
        );
    });

    it('waits 90 seconds on the confirm, then checks again with the same signature', async () => {
        let hang = true;
        const { fetch, wallet } = setup({
            overrides: {
                'POST /subscriptions/sub_1/cancel/confirm': () =>
                    hang ? never() : json(201, { subscription: cancelled }),
            },
        });

        fireEvent.click(within(await row()).getByRole('button', { name: 'Cancel' }));
        const dialog = await screen.findByRole('dialog');
        await within(dialog).findByRole('heading', { name: 'Cancel Pro?' });
        vi.useFakeTimers();
        fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel subscription' }));
        await act(async () => {
            await vi.advanceTimersByTimeAsync(89_000);
        });
        expect(within(dialog).getByRole('heading', { name: 'Confirming on Solana' })).toBeTruthy();
        await act(async () => {
            await vi.advanceTimersByTimeAsync(1_000);
        });
        vi.useRealTimers();

        expect(
            await within(dialog).findByRole('heading', { name: 'Still confirming' }),
        ).toBeTruthy();
        expect(within(dialog).getByText('The transaction may still land.')).toBeTruthy();
        expect(within(dialog).queryByRole('button', { name: /Back|Try again/ })).toBeNull();

        hang = false;
        fireEvent.click(within(dialog).getByRole('button', { name: 'Check again' }));
        expect(
            await within(dialog).findByRole('heading', { name: 'Subscription cancelled' }),
        ).toBeTruthy();

        // The wallet sent once; the same signature is confirmed twice.
        expect(wallet.signAndSendTransaction).toHaveBeenCalledTimes(1);
        expect(bodies(fetch, 'POST /subscriptions/sub_1/cancel/confirm')).toEqual([
            { signature: base58(wallet.signature) },
            { signature: base58(wallet.signature) },
        ]);
    });
});

// Mesub-io/backend#742: Mesub pays the fee, the wallet only signs, the server submits.
describe('cancel, resume, close when Mesub pays the fee: the wallet signs, the server submits', () => {
    const signsFirst = () =>
        json(201, {
            transaction: TX_BASE64,
            last_valid_block_height: '100',
            signs_first: true,
            fee_paid_by: 'mesub',
            deposit: { paid_by: 'mesub', comes_back_to: 'mesub' },
        });
    const SIGNED = base64(signedBy(new Uint8Array(64).fill(7), TX_BYTES));

    it.each([
        ['Cancel', 'cancel', subscription(), cancelled, 'Subscription cancelled'],
        [
            'Resume',
            'resume',
            subscription({ ...cancelled, access_until: '2999-01-01T00:00:00.000Z' }),
            subscription(),
            'Subscription resumed',
        ],
        [
            'Close',
            'close',
            subscription({ status: 'ended', end_reason: 'cancelled', access: false }),
            subscription({ status: 'ended', end_reason: 'closed', access: false }),
            'Subscription closed',
        ],
    ] as const)(
        '%s: has the wallet sign it only, then submits it',
        async (label, action, held, settled, done) => {
            const { fetch, wallet } = setup({
                held: [held],
                overrides: {
                    [`POST /subscriptions/sub_1/${action}`]: signsFirst,
                    [`POST /subscriptions/sub_1/${action}/submit`]: () =>
                        json(201, { subscription: settled }),
                },
            });

            const dialog = await start(label);
            expect(await within(dialog).findByRole('heading', { name: done })).toBeTruthy();

            expect(wallet.signTransaction).toHaveBeenCalledTimes(1);
            expect(wallet.signTransaction.mock.calls[0]![0]).toEqual({
                account: wallet.account,
                chain: 'solana:mainnet',
                transaction: TX_BYTES,
            });
            expect(wallet.signAndSendTransaction).not.toHaveBeenCalled();
            expect(bodies(fetch, `POST /subscriptions/sub_1/${action}/submit`)).toEqual([
                { transaction: SIGNED },
            ]);
            expect(made(fetch)).not.toContain(`POST /subscriptions/sub_1/${action}/confirm`);
            // Its id is Mesub's fee payer's signature, which the widget never sees.
            expect(within(dialog).queryByRole('link', { name: 'View transaction' })).toBeNull();
            if (action === 'close') {
                expect(
                    within(dialog).getByText('Its deposit went back to Mesub, which paid it.'),
                ).toBeTruthy();
            }
        },
    );

    it('reads any truthy signs_first the same, as the string a subscribe writes', async () => {
        const { fetch, wallet } = setup({
            overrides: {
                'POST /subscriptions/sub_1/cancel': () =>
                    json(201, {
                        transaction: TX_BASE64,
                        last_valid_block_height: '100',
                        signs_first: 'wallet',
                    }),
                'POST /subscriptions/sub_1/cancel/submit': () =>
                    json(201, { subscription: cancelled }),
            },
        });

        const dialog = await start('Cancel');

        expect(
            await within(dialog).findByRole('heading', { name: 'Subscription cancelled' }),
        ).toBeTruthy();
        expect(wallet.signAndSendTransaction).not.toHaveBeenCalled();
        expect(bodies(fetch, 'POST /subscriptions/sub_1/cancel/submit')).toHaveLength(1);
    });

    it('says Mesub pays the fee, and on a resume that the wallet pays it in the token', async () => {
        const held = subscription({ ...cancelled, access_until: '2999-01-01T00:00:00.000Z' });
        const { wallet } = setup({
            held: [held],
            overrides: { 'POST /subscriptions/sub_1/resume': signsFirst },
        });
        wallet.signTransaction.mockImplementation(() => new Promise(() => undefined));

        const dialog = await start('Resume');

        expect(
            await within(dialog).findByText(
                'One transaction, signed by your wallet. Mesub sends it, and your wallet pays the network fee in USDC.',
            ),
        ).toBeTruthy();
    });

    // Mesub-io/backend#742, final: the resume's build carries its fee in the token.
    it("shows a resume's network fee in the token, as the build carries it", async () => {
        const held = subscription({ ...cancelled, access_until: '2999-01-01T00:00:00.000Z' });
        const { wallet } = setup({
            held: [held],
            overrides: {
                'POST /subscriptions/sub_1/resume': () =>
                    json(201, {
                        transaction: TX_BASE64,
                        last_valid_block_height: '100',
                        signs_first: 'wallet',
                        fee_paid_by: 'mesub',
                        deposit: { paid_by: 'mesub', comes_back_to: 'mesub' },
                        token_fee: {
                            amount: '10000',
                            mint: plan.mint,
                            symbol: 'USDC',
                            decimals: 6,
                        },
                    }),
            },
        });
        wallet.signTransaction.mockImplementation(() => new Promise(() => undefined));

        const dialog = await start('Resume');

        expect(
            await within(dialog).findByText(
                'One transaction, signed by your wallet. Mesub sends it, and your wallet pays the network fee: 0.01 USDC.',
            ),
        ).toBeTruthy();
    });

    it.each([
        [
            'the wallet',
            { paid_by: 'wallet', comes_back_to: 'wallet' },
            'It is over. Closing it returns its deposit to your wallet.',
            'Its deposit is back in your wallet.',
        ],
        [
            'Mesub',
            { paid_by: 'mesub', comes_back_to: 'mesub' },
            'It is over. Closing it returns its deposit to Mesub, which paid it.',
            'Its deposit went back to Mesub, which paid it.',
        ],
        [
            'a holder this version does not name',
            { paid_by: 'team', comes_back_to: 'team' },
            'It is over. Closing it ends it for good.',
            'It is closed.',
        ],
    ])(
        'says where the deposit goes when %s gets it back',
        async (_label, deposit, before, after) => {
            setup({
                held: [
                    subscription({
                        status: 'ended',
                        end_reason: 'cancelled',
                        access: false,
                        deposit,
                    }),
                ],
                overrides: {
                    'POST /subscriptions/sub_1/close': () =>
                        json(201, {
                            transaction: TX_BASE64,
                            last_valid_block_height: '100',
                            deposit,
                        }),
                },
            });

            fireEvent.click(within(await row()).getByRole('button', { name: 'Close' }));
            const dialog = await screen.findByRole('dialog');
            expect(within(dialog).getByText(before)).toBeTruthy();
            fireEvent.click(within(dialog).getByRole('button', { name: 'Close subscription' }));

            expect(
                await within(dialog).findByRole('heading', { name: 'Subscription closed' }),
            ).toBeTruthy();
            expect(within(dialog).getByText(after)).toBeTruthy();
        },
    );

    it('says the plan charges nothing more on a resume Mesub may pay the fee of', async () => {
        const ends = new Date(Date.now() + 24 * 3_600_000).toISOString();
        setup({
            held: [
                subscription({
                    ...cancelled,
                    access_until: new Date(Date.now() + 48 * 3_600_000).toISOString(),
                    deposit: { paid_by: 'mesub', comes_back_to: 'mesub' },
                }),
            ],
            overrides: { 'GET /plans/pro': () => json(200, { ...plan, ends_at: ends }) },
        });

        fireEvent.click(within(await row()).getByRole('button', { name: 'Resume' }));
        const dialog = await screen.findByRole('dialog');

        expect(
            await within(dialog).findByText(
                /The plan charges nothing more; the network fee shows before you approve\.$/,
            ),
        ).toBeTruthy();
    });

    it('refuses a wallet that cannot sign without sending, before it is asked', async () => {
        const { fetch, wallet } = setup({
            wallet: { connected: true, without: ['solana:signTransaction'] },
            overrides: { 'POST /subscriptions/sub_1/cancel': signsFirst },
        });

        const dialog = await start('Cancel');

        expect((await within(dialog).findByRole('alert')).textContent).toBe(
            'Fake Wallet cannot sign a transaction without sending it. Open this account in another wallet, then try again.',
        );
        expect(wallet.signAndSendTransaction).not.toHaveBeenCalled();
        expect(made(fetch)).not.toContain('POST /subscriptions/sub_1/cancel/submit');
    });

    it('submits the same transaction again when no answer said what became of it', async () => {
        let down = true;
        const { fetch, wallet } = setup({
            overrides: {
                'POST /subscriptions/sub_1/cancel': signsFirst,
                'POST /subscriptions/sub_1/cancel/submit': () =>
                    down
                        ? refusal(503, 'network_unavailable', 'The Solana network does not answer.')
                        : json(201, { subscription: cancelled }),
            },
        });

        const dialog = await start('Cancel');

        expect(
            await within(dialog).findByRole('heading', { name: 'Still confirming' }),
        ).toBeTruthy();
        expect(within(dialog).getByText('The transaction may still land.')).toBeTruthy();

        down = false;
        fireEvent.click(within(dialog).getByRole('button', { name: 'Check again' }));
        expect(
            await within(dialog).findByRole('heading', { name: 'Subscription cancelled' }),
        ).toBeTruthy();
        // Signed once, submitted twice: Mesub settles it again, never signs it twice.
        expect(wallet.signTransaction).toHaveBeenCalledTimes(1);
        expect(bodies(fetch, 'POST /subscriptions/sub_1/cancel/submit')).toEqual([
            { transaction: SIGNED },
            { transaction: SIGNED },
        ]);
    });

    it.each([
        [409, 'transaction_expired', 'This transaction expired. Ask for a new one and sign it.'],
        [400, 'sponsor_refused', "Mesub's fee payer refused it."],
        [503, 'sponsor_unavailable', "Mesub's fee payer cannot sign right now."],
    ])(
        'builds a new one on Try again after a %i %s: nothing was sent',
        async (status, code, message) => {
            let first = true;
            const { fetch, wallet } = setup({
                overrides: {
                    'POST /subscriptions/sub_1/cancel': signsFirst,
                    'POST /subscriptions/sub_1/cancel/submit': () => {
                        if (!first) return json(201, { subscription: cancelled });
                        first = false;
                        return refusal(status, code, message);
                    },
                },
            });

            const dialog = await start('Cancel');

            expect(
                await within(dialog).findByRole('heading', { name: 'It did not go through' }),
            ).toBeTruthy();
            expect(within(dialog).getByRole('alert').textContent).toBe(message);
            expect(within(dialog).getByText('Nothing changed.')).toBeTruthy();

            fireEvent.click(within(dialog).getByRole('button', { name: 'Try again' }));
            expect(
                await within(dialog).findByRole('heading', { name: 'Subscription cancelled' }),
            ).toBeTruthy();
            expect(bodies(fetch, 'POST /subscriptions/sub_1/cancel')).toHaveLength(2);
            expect(wallet.signTransaction).toHaveBeenCalledTimes(2);
        },
    );

    it("stops at Mesub's daily bound, and says so in its words", async () => {
        const { wallet } = setup({
            overrides: {
                'POST /subscriptions/sub_1/cancel': signsFirst,
                'POST /subscriptions/sub_1/cancel/submit': () =>
                    refusal(
                        429,
                        'sponsor_attempts_reached',
                        'Mesub paid for enough of these today.',
                    ),
            },
        });

        const dialog = await start('Cancel');

        expect(
            await within(dialog).findByRole('heading', { name: 'Cannot cancel it now' }),
        ).toBeTruthy();
        expect(within(dialog).getByRole('alert').textContent).toBe(
            'Mesub paid for enough of these today.',
        );
        expect(within(dialog).queryByRole('button', { name: 'Try again' })).toBeNull();
        expect(wallet.signTransaction).toHaveBeenCalledTimes(1);
    });

    it("says the site's server must update @mesub/node when it has no submit route", async () => {
        const { wallet } = setup({
            overrides: {
                'POST /subscriptions/sub_1/cancel': signsFirst,
                'POST /subscriptions/sub_1/cancel/submit': () =>
                    refusal(
                        404,
                        'not_found',
                        'Cannot POST /api/mesub/subscriptions/sub_1/cancel/submit',
                    ),
            },
        });

        const dialog = await start('Cancel');

        expect(
            await within(dialog).findByRole('heading', { name: 'Cannot cancel it' }),
        ).toBeTruthy();
        expect(within(dialog).getByRole('alert').textContent).toBe(
            "This site's server must update @mesub/node to do this.",
        );
        expect(within(dialog).queryByRole('button', { name: /Try again|Check again/ })).toBeNull();
        expect(wallet.signTransaction).toHaveBeenCalledTimes(1);
    });

    it("stops on Mesub's daily bound when the build is refused with it, with no Try again", async () => {
        const { wallet } = setup({
            overrides: {
                'POST /subscriptions/sub_1/cancel': () =>
                    refusal(429, 'sponsor_failures_reached', 'Too many failed today.'),
            },
        });

        const dialog = await start('Cancel');

        expect(
            await within(dialog).findByRole('heading', { name: 'Cannot cancel it' }),
        ).toBeTruthy();
        expect(within(dialog).queryByRole('button', { name: 'Try again' })).toBeNull();
        expect(wallet.signTransaction).not.toHaveBeenCalled();
        expect(wallet.signAndSendTransaction).not.toHaveBeenCalled();
    });

    it('never sends a transaction whose fee another account pays', async () => {
        const kora = new Uint8Array(32).fill(9);
        // No signature yet, a legacy header, one account: another fee payer than the wallet.
        const wire = Uint8Array.from([1, ...new Uint8Array(64), 1, 0, 0, 1, ...kora]);
        const { fetch, wallet } = setup({
            overrides: {
                'POST /subscriptions/sub_1/cancel': () =>
                    json(201, { transaction: base64(wire), last_valid_block_height: '100' }),
            },
        });

        const dialog = await start('Cancel');

        expect((await within(dialog).findByRole('alert')).textContent).toBe(
            'This transaction is not paid by your wallet, so it was not sent.',
        );
        expect(wallet.signAndSendTransaction).not.toHaveBeenCalled();
        expect(made(fetch)).not.toContain('POST /subscriptions/sub_1/cancel/confirm');
    });

    it('keeps the classic path for a build without signs_first', async () => {
        const { fetch, wallet } = setup();

        const dialog = await start('Cancel');

        expect(
            await within(dialog).findByRole('heading', { name: 'Subscription cancelled' }),
        ).toBeTruthy();
        expect(wallet.signAndSendTransaction).toHaveBeenCalledTimes(1);
        expect(wallet.signTransaction).not.toHaveBeenCalled();
        expect(made(fetch)).not.toContain('POST /subscriptions/sub_1/cancel/submit');
    });
});

describe('a wallet that can only sign (Mesub-io/backend#742)', () => {
    it('is never picked on its own when a wallet that can send shows the same account', async () => {
        const only = registerWallet({
            name: 'Signer Only',
            connected: true,
            without: ['solana:signAndSendTransaction'],
        });
        const { wallet } = setup({ wallet: { name: 'Full Wallet', connected: true } });

        const dialog = await start('Cancel');

        expect(
            await within(dialog).findByRole('heading', { name: 'Subscription cancelled' }),
        ).toBeTruthy();
        expect(wallet.signAndSendTransaction).toHaveBeenCalledTimes(1);
        expect(only.signTransaction).not.toHaveBeenCalled();
    });

    it('is listed after the wallets that can send, with what it cannot do', async () => {
        const only = registerWallet({
            name: 'Signer Only',
            without: ['solana:signAndSendTransaction'],
        });
        const { wallet } = setup({ wallet: { name: 'Full Wallet' } });
        // Neither is authorised on this site: a silent connect shares nothing.
        only.connect.mockResolvedValueOnce({ accounts: [] });
        wallet.connect.mockResolvedValueOnce({ accounts: [] });

        const dialog = await start('Cancel');

        const list = await within(dialog).findByRole('list', { name: 'Wallets in this browser' });
        expect(
            within(list)
                .getAllByRole('button')
                .map((button) => button.textContent),
        ).toEqual(['Full Wallet', 'Signer Only']);
        expect(within(dialog).getByRole('note').textContent).toBe(
            'Signer Only cannot send a transaction, so it works only when Mesub pays the network fee.',
        );
    });
});

describe('useSubscriptions, for a list of your own', () => {
    function Own() {
        const { state, subscriptions, error, manage } = useSubscriptions();
        const [answer, setAnswer] = useState('none');
        return (
            <>
                <output>
                    {state}:{error ?? '-'}:{answer}
                </output>
                {subscriptions.map((held) => (
                    <button
                        key={held.id}
                        type="button"
                        onClick={() =>
                            void manage(held.id).then((result) =>
                                setAnswer(result ? result.status : 'null'),
                            )
                        }
                    >
                        {held.id} {held.status} {held.action ?? 'nothing'}
                    </button>
                ))}
            </>
        );
    }

    function own(held: MesubSubscription[]) {
        let list = held;
        const fetch = server({
            'GET /plans/pro': () => json(200, plan),
            'GET /subscriptions': () => json(200, { subscriptions: list }),
            'POST /subscriptions/sub_1/cancel': built,
            'POST /subscriptions/sub_1/cancel/confirm': () => {
                list = [cancelled];
                return json(201, { subscription: cancelled });
            },
        });
        registerWallet({ connected: true });
        render(
            <MesubProvider endpoint={ENDPOINT} fetch={fetch}>
                <Own />
            </MesubProvider>,
        );
        return fetch;
    }

    it('gives each subscription with what it allows, and runs it through the dialog', async () => {
        own([subscription()]);

        expect(screen.getByRole('status').textContent).toBe('loading:-:none');
        fireEvent.click(await screen.findByRole('button', { name: 'sub_1 active cancel' }));
        const dialog = await screen.findByRole('dialog');
        fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel subscription' }));
        await within(dialog).findByRole('heading', { name: 'Subscription cancelled' });
        fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }));

        await waitFor(() =>
            expect(screen.getByRole('status').textContent).toBe('ready:-:cancelled'),
        );
        expect(await screen.findByRole('button', { name: 'sub_1 cancelled resume' })).toBeTruthy();
    });

    it('resolves with null when the dialog is closed, or when nothing is allowed', async () => {
        own([
            subscription(),
            subscription({ id: 'sub_2', status: 'ended', end_reason: 'closed', access: false }),
        ]);

        fireEvent.click(await screen.findByRole('button', { name: 'sub_2 ended nothing' }));
        await waitFor(() => expect(screen.getByRole('status').textContent).toBe('ready:-:null'));
        expect(screen.queryByRole('dialog')).toBeNull();

        fireEvent.click(screen.getByRole('button', { name: 'sub_1 active cancel' }));
        fireEvent.keyDown(await screen.findByRole('dialog'), { key: 'Escape' });
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    });
});

describe('ManageButton', () => {
    const DAY = 86_400_000;
    const iso = (days: number) => new Date(Date.now() + days * DAY).toISOString();
    const SIGNATURE = base58(new Uint8Array(64).fill(7));

    function mount({
        held = [subscription()],
        detail,
        plan: slug,
        children,
        ends,
        more = false,
    }: {
        held?: MesubSubscription[];
        // The list's has_more: the customer holds more than it lists.
        more?: boolean;
        // What GET /subscriptions/:id answers; left out, the route does not exist.
        detail?: unknown;
        plan?: string;
        children?: string;
        // The plan's ends_at; left out, the plan has no end.
        ends?: string;
    } = {}) {
        const fetch = server({
            'GET /plans/pro': () =>
                json(200, ends === undefined ? plan : { ...plan, ends_at: ends }),
            'GET /subscriptions': () => json(200, { subscriptions: held, has_more: more }),
            'GET /subscriptions/sub_1': () =>
                detail === undefined
                    ? refusal(404, 'not_found', 'Nothing here.')
                    : json(200, detail),
            'POST /subscriptions/sub_1/cancel': built,
        });
        registerWallet({ connected: true });
        render(
            <MesubProvider endpoint={ENDPOINT} fetch={fetch}>
                <ManageButton plan={slug}>{children}</ManageButton>
            </MesubProvider>,
        );
        return fetch;
    }

    const open = async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Manage subscription' }));
        return screen.findByRole('dialog');
    };

    it('reads nothing until it is clicked, then shows the one subscription', async () => {
        const fetch = mount();

        expect(screen.queryByRole('dialog')).toBeNull();
        expect(fetch).not.toHaveBeenCalled();

        const dialog = await open();

        expect(await within(dialog).findByRole('heading', { name: 'Pro' })).toBeTruthy();
        expect(within(dialog).getByText(`by ${plan.project_name}`)).toBeTruthy();
        expect(within(dialog).getByText('Active')).toBeTruthy();
        expect(within(dialog).getByText('Wa11…1111')).toBeTruthy();
        expect(within(dialog).getByRole('button', { name: 'Cancel subscription' })).toBeTruthy();
    });

    it('takes its own words', () => {
        mount({ children: 'Billing' });

        expect(screen.getByRole('button', { name: 'Billing' })).toBeTruthy();
    });

    it('lists what comes next, then what was charged, newest first, each paid one with its receipt', async () => {
        mount({
            detail: {
                subscription: subscription(),
                upcoming: [
                    { kind: 'charge', due_at: iso(3), amount: '2000000', amount_display: '2' },
                ],
                payments: [
                    {
                        attempted_at: iso(0),
                        outcome: 'paid',
                        amount: '2000000',
                        reason: null,
                        signature: SIGNATURE,
                    },
                    {
                        attempted_at: iso(-3),
                        outcome: 'rejected',
                        amount: '2000000',
                        reason: 'insufficient_balance',
                        signature: SIGNATURE,
                    },
                    {
                        attempted_at: iso(-3),
                        outcome: 'REFUNDED',
                        amount: '2000000',
                        reason: null,
                        signature: null,
                    },
                ],
            },
        });
        const dialog = await open();

        const lines = await waitFor(() => {
            const found = within(dialog).getAllByRole('listitem');
            expect(found).toHaveLength(4);
            return found;
        });

        expect(lines[0]!.getAttribute('data-mesub-payment')).toBe('upcoming');
        expect(within(lines[0]!).getByText('Next charge')).toBeTruthy();
        expect(lines[1]!.getAttribute('data-mesub-payment')).toBe('good');
        // Only a paid one links to its transaction.
        expect(within(lines[1]!).getByRole('link').getAttribute('href')).toContain(SIGNATURE);
        expect(within(lines[2]!).getByText('Missed, low balance')).toBeTruthy();
        expect(within(lines[2]!).queryByRole('link')).toBeNull();
        // An outcome this version does not know is shown as named, never as paid.
        expect(within(lines[3]!).getByText('refunded')).toBeTruthy();
        expect(lines[3]!.getAttribute('data-mesub-payment')).toBe('none');
        // What comes next is said once: not as a fact above too.
        expect(within(dialog).getAllByText('Next charge')).toHaveLength(1);
    });

    it('lists five past payments, and the rest on request', async () => {
        const payments = Array.from({ length: 18 }, (_, index) => ({
            attempted_at: iso(-index),
            outcome: 'paid',
            amount: '2000000',
            reason: null,
            signature: `${SIGNATURE}${index}`,
        }));

        mount({ detail: { subscription: subscription(), upcoming: [], payments } });
        const dialog = await open();

        await waitFor(() => expect(within(dialog).getAllByRole('listitem')).toHaveLength(5));
        fireEvent.click(within(dialog).getByRole('button', { name: 'Show more' }));
        expect(within(dialog).getAllByRole('listitem')).toHaveLength(15);
        fireEvent.click(within(dialog).getByRole('button', { name: 'Show more' }));
        expect(within(dialog).getAllByRole('listitem')).toHaveLength(18);
        // Nothing left to ask for.
        expect(within(dialog).queryByRole('button', { name: 'Show more' })).toBeNull();
    });

    const paid = (attempted_at: string) => ({
        attempted_at,
        outcome: 'paid',
        amount: '2000000',
        reason: null,
        signature: SIGNATURE,
    });

    it('groups the payments under one toggle: Incoming, then Past', async () => {
        mount({
            detail: {
                subscription: subscription(),
                upcoming: [
                    { kind: 'charge', due_at: iso(3), amount: '2000000', amount_display: '2' },
                ],
                payments: [paid(iso(0))],
                paid: { count: 1, amount: '2000000' },
            },
        });
        const dialog = await open();

        const toggle = await within(dialog).findByText('Payments');
        expect(toggle.tagName).toBe('SUMMARY');
        const groups = within(toggle.parentElement!).getAllByRole('heading', { level: 3 });
        expect(groups.map((heading) => heading.textContent)).toEqual(['Incoming', 'Past']);
    });

    it("shows the total the server gives, in the plan's token", async () => {
        mount({
            detail: {
                subscription: subscription(),
                upcoming: [],
                payments: [paid(iso(0))],
                paid: { count: 4, amount: '8000000' },
            },
        });
        const dialog = await open();

        const label = await within(dialog).findByText('Total paid');
        expect(label.nextElementSibling?.textContent).toBe('8 USDC');
    });

    it("shows the plan's end with its exact time in UTC", async () => {
        mount({
            detail: { subscription: subscription(), upcoming: [], payments: [] },
            ends: '2999-10-20T14:00:00.000Z',
        });
        const dialog = await open();

        const label = await within(dialog).findByText('Plan ends');
        expect(label.nextElementSibling?.textContent).toBe('Oct 20, 2999, 14:00 UTC');
    });

    it('takes the sum of the charges listed as the total only while the list is whole', async () => {
        mount({
            detail: {
                subscription: subscription(),
                upcoming: [],
                payments: [paid(iso(0)), paid(iso(-3))],
                listed_paid: { count: 2, amount: '4000000' },
            },
        });
        const dialog = await open();

        expect(
            (await within(dialog).findByText('Total paid')).nextElementSibling?.textContent,
        ).toBe('4 USDC');
    });

    it('shows no total when the list may be cut short and the server gives none', async () => {
        mount({
            detail: {
                subscription: subscription(),
                upcoming: [],
                payments: [0, -3, -6, -9, -12].map((days) => paid(iso(days))),
                listed_paid: { count: 5, amount: '10000000' },
            },
        });
        const dialog = await open();

        await waitFor(() => expect(within(dialog).getAllByRole('listitem')).toHaveLength(5));
        expect(within(dialog).queryByText('Total paid')).toBeNull();
    });

    it('stands without payments on a server that has no such route', async () => {
        mount();
        const dialog = await open();

        expect(await within(dialog).findByRole('heading', { name: 'Pro' })).toBeTruthy();
        expect(within(dialog).queryByText('Payments')).toBeNull();
        // The next charge is still said, as a fact.
        expect(within(dialog).getByText('Next charge')).toBeTruthy();
    });

    it('says when access ends on one in its last period, and lists no charge to come', async () => {
        const ends = iso(1);
        const last = subscription({ next_charge_at: null, access_until: ends });
        mount({ held: [last], detail: { subscription: last, upcoming: [], payments: [] } });
        const dialog = await open();

        expect(await within(dialog).findByText('Access until')).toBeTruthy();
        expect(within(dialog).queryByText('Next charge')).toBeNull();
        expect(within(dialog).queryByText('Incoming')).toBeNull();
    });

    it('stands without them when the server could not read them', async () => {
        mount({ detail: { subscription: subscription(), upcoming: [], payments: null } });
        const dialog = await open();

        expect(await within(dialog).findByRole('heading', { name: 'Pro' })).toBeTruthy();
        expect(within(dialog).queryByRole('listitem')).toBeNull();
        expect(within(dialog).queryByText(PAYMENTS_UNREAD)).toBeNull();
    });

    it('says the past payments could not be read when the server says why', async () => {
        mount({
            detail: {
                subscription: subscription(),
                upcoming: [],
                payments: null,
                payments_error: { code: 'unavailable', message: 'Mesub did not answer.' },
            },
        });
        const dialog = await open();

        expect(await within(dialog).findByText(PAYMENTS_UNREAD)).toBeTruthy();
        expect(within(dialog).getByText('Payments')).toBeTruthy();
        expect(within(dialog).queryByRole('listitem')).toBeNull();
        // Mesub's own words are for the merchant, not the subscriber.
        expect(within(dialog).queryByText('Mesub did not answer.')).toBeNull();
    });

    it('says so when the customer has no subscription to that plan', async () => {
        mount({ held: [subscription({ plan: 'team' })], plan: 'pro' });
        const dialog = await open();

        expect(
            await within(dialog).findByRole('heading', { name: 'No subscription yet' }),
        ).toBeTruthy();
        expect(within(dialog).getByText('You are not subscribed to this plan.')).toBeTruthy();
        expect(within(dialog).queryByRole('button', { name: 'Cancel subscription' })).toBeNull();
    });

    it('never says "not subscribed" when the one to that plan may be among those not listed', async () => {
        mount({ held: [subscription({ plan: 'team' })], plan: 'pro', more: true });
        const dialog = await open();

        expect(
            await within(dialog).findByText(
                'None of your most recent subscriptions is to this plan.',
            ),
        ).toBeTruthy();
        expect(within(dialog).queryByText('You are not subscribed to this plan.')).toBeNull();
    });

    it('steps aside for its action, and comes back when that one is left', async () => {
        mount();
        const dialog = await open();
        fireEvent.click(await within(dialog).findByRole('button', { name: 'Cancel subscription' }));

        // One dialog at a time: the cancel's own.
        fireEvent.click(await screen.findByRole('button', { name: 'Keep it' }));
        await waitFor(() => expect(screen.getAllByRole('dialog')).toHaveLength(1));

        expect(await screen.findByRole('heading', { name: 'Pro' })).toBeTruthy();
    });

    it('closes on Done, and opens again', async () => {
        mount();

        fireEvent.click(within(await open()).getByRole('button', { name: 'Done' }));
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

        expect(await open()).toBeTruthy();
    });
});

describe('which subscription the window is about', () => {
    const at = (id: string, status: MesubSubscription['status'], createdAt: string, slug = 'pro') =>
        subscription({ id, status, created_at: createdAt, plan: slug });

    it('takes the one to that plan, a live one before an ended one', () => {
        const rows = [
            at('ended_new', 'ended', '2026-10-03T00:00:00.000Z'),
            at('active_old', 'active', '2026-09-01T00:00:00.000Z'),
            at('other_plan', 'active', '2026-10-04T00:00:00.000Z', 'team'),
        ];

        expect(pickSubscription(rows, 'pro')?.id).toBe('active_old');
        expect(pickSubscription(rows, 'team')?.id).toBe('other_plan');
        // No plan named: the newest live one, whatever its plan.
        expect(pickSubscription(rows)?.id).toBe('other_plan');
    });

    it('takes the newest ended one when nothing is live', () => {
        const rows = [
            at('older', 'ended', '2026-08-01T00:00:00.000Z'),
            at('newer', 'ended', '2026-09-01T00:00:00.000Z'),
        ];

        expect(pickSubscription(rows, 'pro')?.id).toBe('newer');
    });

    it.each(['pending', 'expired', 'failed', 'superseded'] as const)(
        'never takes a %s row',
        (status) => {
            expect(
                pickSubscription([at('x', status, '2026-10-01T00:00:00.000Z')], 'pro'),
            ).toBeNull();
        },
    );

    it('answers null for nothing, and for no subscription to that plan', () => {
        expect(pickSubscription([], 'pro')).toBeNull();
        expect(
            pickSubscription([at('x', 'active', '2026-10-01T00:00:00.000Z', 'team')], 'pro'),
        ).toBeNull();
    });
});

describe('how a charge reads', () => {
    it.each([
        [{ retry_number: 2, retries_allowed: 3 }, '2 / 3'],
        [{ retry_number: null, retries_allowed: 3 }, null],
        [{ retry_number: 1, retries_allowed: 0 }, null],
        [{ retry_number: 1, retries_allowed: null }, null],
        [{}, null],
    ])('counts the retry of %j as %j', (of, said) => {
        expect(retryOf(of)).toBe(said);
    });

    it.each([
        [
            { outcome: 'paid', reason: null },
            { label: 'Paid', tone: 'good' },
        ],
        [
            { outcome: 'rejected', reason: 'insufficient_balance' },
            { label: 'Missed, low balance', tone: 'bad' },
        ],
        // The spelling of a server before Mesub-io/backend#475 reads the same.
        [
            { outcome: 'rejected', reason: 'insufficient-balance' },
            { label: 'Missed, low balance', tone: 'bad' },
        ],
        [
            { outcome: 'rejected', reason: 'program_4' },
            { label: 'Missed, approval was removed', tone: 'bad' },
        ],
        [
            { outcome: 'rejected', reason: 'program:4' },
            { label: 'Missed, approval was removed', tone: 'bad' },
        ],
        [
            { outcome: 'rejected', reason: 'something_new' },
            { label: 'Missed', tone: 'bad' },
        ],
        [
            { outcome: 'rejected', reason: null },
            { label: 'Missed', tone: 'bad' },
        ],
        [
            { outcome: 'skipped', reason: null },
            { label: 'Skipped', tone: 'none' },
        ],
        [
            { outcome: 'blocked', reason: 'terms_missing' },
            { label: 'Not charged', tone: 'none' },
        ],
        [
            { outcome: 'charged_back', reason: null },
            { label: 'charged back', tone: 'none' },
        ],
    ])('says %j as %j', (payment, said) => {
        expect(paymentSaid(payment)).toEqual(said);
    });

    it("writes an amount in the plan's token, and nothing when the plan is unknown", () => {
        const format = (amount: string, decimals: number) => `${Number(amount) / 10 ** decimals}`;

        expect(paidIn('2000000', { decimals: 6, symbol: 'USDC' }, format)).toBe('2 USDC');
        expect(paidIn('2000000', { decimals: 6, symbol: null }, format)).toBe('2');
        expect(paidIn('2000000', undefined, format)).toBeNull();
        expect(paidIn('2.5', { decimals: 6, symbol: 'USDC' }, format)).toBeNull();
    });
});

// Mesub-io/backend#354: the customer pays a late payment, with nothing to sign.
describe('paying a late payment now', () => {
    const late = (over: Partial<MesubSubscription> = {}) =>
        subscription({
            status: 'unpaid',
            payment_status: 'late',
            access: false,
            late_reason: 'insufficient_balance',
            next_charge_at: null,
            next_retry_at: '2099-10-05T00:00:00.000Z',
            ...over,
        });

    it('pays it, and says the payment is on its way', async () => {
        const asked: string[] = [];
        setup({
            held: [late()],
            overrides: {
                'POST /subscriptions/sub_1/retry': () => {
                    asked.push('retry');
                    return json(202, { subscription: late() });
                },
            },
        });

        fireEvent.click(within(await row()).getByRole('button', { name: 'Pay now' }));

        expect((await screen.findByRole('status')).textContent).toBe(
            'Payment sent. It shows here once the network confirms it.',
        );
        expect(asked).toEqual(['retry']);
    });

    it.each([
        [
            'insufficient_balance',
            'You need 9.99 USDC to pay the missed period, and this wallet holds 1 USDC.',
            {},
            'You need 9.99 USDC to pay the missed period, and this wallet holds 1 USDC. Add funds, then pay again: no retry was spent.',
        ],
        [
            'retry_too_soon',
            'Try again in 7 minutes.',
            { 'Retry-After': '400' },
            'You can pay again in 7 minutes.',
        ],
        [
            'retries_spent',
            'This subscription has no retries left.',
            {},
            'No retries are left for this period.',
        ],
        ['pull_running', 'A pull is running.', {}, 'A pull is running.'],
        [
            'unavailable',
            'The charge could not be queued.',
            { 'Retry-After': '20' },
            "Mesub can't take the payment right now. Nothing was charged.",
        ],
        ['unavailable', 'Mesub is unavailable.', {}, 'Mesub is unavailable.'],
    ])('says why on %s', async (code, message, headers, said) => {
        setup({
            held: [late()],
            overrides: {
                'POST /subscriptions/sub_1/retry': () =>
                    refusal(code === 'unavailable' ? 503 : 409, code, message, headers),
            },
        });

        fireEvent.click(within(await row()).getByRole('button', { name: 'Pay now' }));

        expect((await screen.findByRole('alert')).textContent).toBe(said);
    });

    it('holds Pay now with a countdown while Mesub is busy, then offers it again', async () => {
        setup({
            held: [late()],
            overrides: {
                'POST /subscriptions/sub_1/retry': () =>
                    refusal(503, 'unavailable', 'The charge could not be queued.', {
                        'Retry-After': '2',
                    }),
            },
        });

        fireEvent.click(within(await row()).getByRole('button', { name: 'Pay now' }));
        const held = await within(await row()).findByRole('button', { name: 'Pay again in 2 s' });
        expect((held as HTMLButtonElement).disabled).toBe(true);
        expect((await screen.findByRole('alert')).textContent).toBe(
            "Mesub can't take the payment right now. Nothing was charged.",
        );

        const again = await within(await row()).findByRole(
            'button',
            { name: 'Pay now' },
            { timeout: 3500 },
        );
        expect((again as HTMLButtonElement).disabled).toBe(false);
        expect(screen.queryByRole('alert')).toBeNull();
    });

    it.each([
        ['a wallet that no longer approves it', { late_reason: 'approval_revoked' }],
        ['an authority closed for good', { late_reason: 'authority_closed' }],
        ['a paused seat', { paused: true }],
        [
            'a Free one past its date to pay by',
            { next_retry_at: null, retry_deadline: '2020-01-01T00:00:00.000Z' },
        ],
        [
            'a running one',
            { status: 'active' as const, payment_status: 'paid' as const, access: true },
        ],
    ])('is not offered on %s', async (_, over) => {
        setup({ held: [late(over)] });

        expect(within(await row()).queryByRole('button', { name: 'Pay now' })).toBeNull();
    });

    it('dates a Free one by when to pay', async () => {
        setup({
            held: [late({ next_retry_at: null, retry_deadline: '2099-10-05T00:00:00.000Z' })],
        });

        expect(within(await row()).getByText('Pay by')).toBeTruthy();
        expect(within(await row()).getByRole('button', { name: 'Pay now' })).toBeTruthy();
    });

    it('is the hook too, for a page of your own', async () => {
        const seen: Array<{ ok: boolean; message: string }> = [];
        function Mine() {
            const { state, payNow } = useSubscriptions();
            return state === 'ready' ? (
                <button
                    type="button"
                    onClick={() => void payNow('sub_1').then((said) => seen.push(said))}
                >
                    Mine
                </button>
            ) : null;
        }
        const fetch = server({
            'GET /subscriptions': () => json(200, { subscriptions: [late()] }),
            'POST /subscriptions/sub_1/retry': () => refusal(409, 'retries_spent', 'No.'),
        });
        render(
            <MesubProvider endpoint={ENDPOINT} fetch={fetch}>
                <Mine />
            </MesubProvider>,
        );

        fireEvent.click(await screen.findByRole('button', { name: 'Mine' }));

        await waitFor(() =>
            expect(seen).toEqual([{ ok: false, message: 'No retries are left for this period.' }]),
        );
    });
});

describe('a subscription whose payments are on hold', () => {
    const UNTIL = '2999-10-07T12:00:00.000Z';
    const HOLD =
        /^Payments are on hold for now\. There is nothing for you to do, and your access runs until .+\.$/;
    const blocked = (over: Partial<MesubSubscription> = {}) =>
        subscription({
            blocked_since: '2026-10-04T12:00:00.000Z',
            blocked_reason: 'receiver_account_missing',
            access_until: UNTIL,
            ...over,
        });
    const held = (over: Partial<MesubSubscription>) => ({
        ...subscription(over),
        action: null,
        payable: false,
    });

    it('says one calm line on its card, and never whose setup it is', async () => {
        setup({ held: [blocked()] });

        const card = await row();
        const note = card.querySelector('[data-mesub-subscription-note]')!;

        expect(note.textContent).toMatch(HOLD);
        // Still the subscription it was: active, and cancellable.
        expect(within(card).getByText('Active')).toBeTruthy();
        expect(within(card).getByRole('button', { name: 'Cancel' })).toBeTruthy();
        expect(card.textContent).not.toMatch(/receiver|puller|mint|account|merchant|Mesub/i);
    });

    it('says the same in the window of one subscription', async () => {
        const fetch = server({
            'GET /plans/pro': () => json(200, plan),
            'GET /subscriptions': () => json(200, { subscriptions: [blocked()] }),
            'GET /subscriptions/sub_1': () => refusal(404, 'not_found', 'Nothing here.'),
        });
        render(
            <MesubProvider endpoint={ENDPOINT} fetch={fetch}>
                <ManageButton />
            </MesubProvider>,
        );

        fireEvent.click(screen.getByRole('button', { name: 'Manage subscription' }));
        const dialog = await screen.findByRole('dialog');
        await within(dialog).findByRole('heading', { name: 'Pro' });

        expect(dialog.querySelector('[data-mesub-state-note]')!.textContent).toMatch(HOLD);
        expect(dialog.textContent).not.toMatch(/receiver|puller|mint|merchant/i);
    });

    it.each([
        'puller_not_allowed',
        'receiver_not_allowed',
        'receiver_account_frozen',
        'receiver_account_needs_memo',
        'receiver_account_confidential_only',
        'mint_gone',
        'mint_paused',
        'mint_transfer_hook',
        'mesub',
    ] as const)('words %s the same', (reason) => {
        expect(noteOf(held(blocked({ blocked_reason: reason })))).toMatch(HOLD);
    });

    it('names no date when the server gives none', () => {
        expect(noteOf(held(blocked({ access_until: null })))).toBe(
            'Payments are on hold for now. There is nothing for you to do.',
        );
    });

    it('asks nothing of a late one either: no Pay now while it is held', async () => {
        const late = blocked({
            status: 'unpaid',
            payment_status: 'late',
            next_charge_at: null,
            next_retry_at: '2099-10-05T00:00:00.000Z',
        });
        setup({ held: [late] });

        const card = await row();

        expect(card.querySelector('[data-mesub-subscription-note]')!.textContent).toMatch(HOLD);
        expect(within(card).queryByRole('button', { name: 'Pay now' })).toBeNull();
    });

    it.each([
        ['an older server that omits both fields', {}],
        ['a server that sends them null', { blocked_since: null, blocked_reason: null }],
    ])('says nothing of it on %s', (_, over) => {
        expect(noteOf(held(over))).toBeNull();
    });

    it('keeps the words of a subscription that is no longer charged', () => {
        // Mesub clears the block there; a stale one must not promise access.
        expect(noteOf(held(blocked({ status: 'stopped' })))).toMatch(/^Stopped after missed/);
        expect(noteOf(held(blocked({ paused: true })))).toMatch(/^Parked/);
    });
});

describe('what a card says under its dates', () => {
    const held = (
        over: Partial<MesubSubscription>,
        action: 'cancel' | 'resume' | 'close' | null,
    ) => ({
        ...subscription(over),
        action,
        payable: false,
    });

    it('says nothing on a healthy one', () => {
        expect(noteOf(held({}, 'cancel'))).toBeNull();
    });

    it.each([
        [
            { status: 'unpaid', next_retry_at: '2026-10-05T00:00:00.000Z' },
            /then pay now, with nothing to sign; otherwise Mesub tries again at the next try\.$/,
        ],
        [{ status: 'unpaid', next_retry_at: null }, /Add funds to the wallet, then pay now\.$/],
        // Free (Mesub-io/backend#343): no try of Mesub's, a date to pay by.
        [
            { status: 'unpaid', next_retry_at: null, retry_deadline: '2026-10-05T00:00:00.000Z' },
            /this subscription gives no access\. Add funds to the wallet, then pay now, with nothing to sign, before the date to pay by\.$/,
        ],
        [{ status: 'unpaid', late_reason: 'insufficient_balance' }, /Add funds to the wallet/],
        // One this version does not know: read as no reason.
        [{ status: 'unpaid', late_reason: 'account_frozen' }, /Add funds to the wallet/],
        [
            {
                status: 'unpaid',
                late_reason: 'approval_revoked',
                next_retry_at: '2026-10-05T00:00:00.000Z',
            },
            /no longer lets Mesub charge it: adding funds will not fix it\.$/,
        ],
        [{ status: 'unpaid', late_reason: 'authority_closed' }, /can no longer be charged\.$/],
        // Only a late one has a reason to tell.
        [{ status: 'stopped', late_reason: 'approval_revoked' }, /^Stopped after missed payments/],
        [{ status: 'cancelled' }, /Resume before the end/],
        [{ status: 'stopped' }, /Stopped after missed payments/],
        // Why it stopped, from `stop_reason` (Mesub-io/backend#402).
        [
            { status: 'stopped', stop_reason: 'out_of_retries' },
            /^Stopped: every retry of the missed payment failed.*cancel it if you are not coming back\.$/,
        ],
        [
            { status: 'stopped', stop_reason: 'retry_deadline_passed' },
            /^Stopped: the missed payment was not paid by the date to pay by/,
        ],
        [
            { status: 'stopped', stop_reason: 'authority_closed' },
            /^Stopped: your wallet's approval for this token was closed for good.*this subscription no longer gives access\.$/,
        ],
        // One this version does not know: read as no reason.
        [{ status: 'stopped', stop_reason: 'something_new' }, /^Stopped after missed payments/],
        [{ paused: true }, /Parked/],
    ] as const)('explains %j', (over, text) => {
        expect(noteOf(held(over as Partial<MesubSubscription>, null))).toMatch(text);
    });

    // Mesub-io/backend#742: the deposit is promised back only when the server says it goes to the wallet.
    const wallets = { deposit: { paid_by: 'wallet', comes_back_to: 'wallet' } };
    const mesubs = { deposit: { paid_by: 'mesub', comes_back_to: 'mesub' } };

    it('offers the deposit back on one stopped for good, and on a cancellation, once it can be closed', () => {
        expect(
            noteOf(
                held({ status: 'stopped', stop_reason: 'authority_closed', ...wallets }, 'close'),
            ),
        ).toMatch(/Close it to get its deposit back\.$/);
        expect(noteOf(held({ status: 'cancelled', ...wallets }, 'close'))).toBe(
            'Cancelled, and over. Close it to get its deposit back.',
        );
    });

    it('offers the deposit back on an ended one only when it can be closed', () => {
        expect(noteOf(held({ status: 'ended', ...wallets }, 'close'))).toMatch(/deposit back/);
        expect(noteOf(held({ status: 'ended' }, null))).toBe('Ended. Nothing more is charged.');
    });

    it('promises the deposit back when the server says nothing of it, as an older one', () => {
        expect(noteOf(held({ status: 'cancelled' }, 'close'))).toBe(
            'Cancelled, and over. Close it to get its deposit back.',
        );
    });

    it.each([
        ['Mesub paid it', mesubs],
        [
            'a holder this version does not name',
            { deposit: { paid_by: 'team', comes_back_to: 'team' } },
        ],
        ['it is not confirmed yet', { deposit: null }],
    ])('promises no deposit back when %s', (_label, over) => {
        expect(noteOf(held({ status: 'cancelled', ...over }, 'close'))).toBe(
            'Cancelled, and over. You can close it.',
        );
        expect(noteOf(held({ status: 'ended', ...over }, 'close'))).toBe(
            'Ended. You can close it.',
        );
    });
});
